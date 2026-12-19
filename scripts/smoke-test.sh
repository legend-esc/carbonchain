#!/bin/bash
# CarbonChain Post-Deploy Smoke Tests
# Verifies that all four contracts are live and respond correctly after deployment.
# Exits non-zero on any failure so the deployment pipeline fails fast.
#
# Issue #978: replaced fragile `sleep 6` calls with deterministic ledger-finality
# waits (wait_for_account, wait_for_tx) so the script no longer races the network.

set -euo pipefail

SMOKE_START=$(date +%s)

CONTRACTS_FILE="${1:-$(dirname "$0")/contract-ids.testnet.json}"

# Network endpoints (override via environment)
HORIZON_URL="${HORIZON_URL:-https://horizon-testnet.stellar.org}"
SOROBAN_RPC_URL="${SOROBAN_RPC_URL:-https://soroban-testnet.stellar.org}"

# ── Helpers ──────────────────────────────────────────────────────────────────

log()  { echo "  [smoke] $*"; }
pass() { echo "  ✅ $*"; }
fail() { echo "  ❌ $*" >&2; exit 1; }

# wait_for_account <address> [timeout_seconds]
# Polls the Horizon API every 2 seconds until the account appears on-chain.
# Logs the actual time taken. Fails if the account does not appear within timeout.
wait_for_account() {
  local address="$1"
  local timeout="${2:-60}"
  local start elapsed

  start=$(date +%s)
  log "Waiting for account ${address} to appear on-chain (timeout: ${timeout}s)…"

  while true; do
    elapsed=$(( $(date +%s) - start ))
    if curl -sf "${HORIZON_URL}/accounts/${address}" > /dev/null 2>&1; then
      log "  Account ${address} confirmed on-chain in ${elapsed}s"
      return 0
    fi
    if [[ $elapsed -ge $timeout ]]; then
      fail "Account ${address} did not appear on Horizon within ${timeout}s"
    fi
    sleep 2
  done
}

# wait_for_tx <tx_hash> [timeout_seconds]
# Polls `stellar tx status` every 2 seconds until the transaction reaches
# SUCCESS or FAILED status (not PENDING / NOT_FOUND).
# Returns 0 on SUCCESS, exits non-zero on FAILED or timeout.
# Logs the actual close latency.
wait_for_tx() {
  local tx_hash="$1"
  local timeout="${2:-60}"
  local start elapsed status

  start=$(date +%s)
  log "Waiting for tx ${tx_hash} to finalise (timeout: ${timeout}s)…"

  while true; do
    elapsed=$(( $(date +%s) - start ))

    # `stellar tx status` prints a JSON blob; extract the status field.
    # Fall back gracefully if the command or jq is unavailable.
    status=$(stellar tx status \
      --network testnet \
      --id "$tx_hash" 2>/dev/null \
      | sed -nE 's/.*"status"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' \
      | head -1 \
      || echo "NOT_FOUND")

    case "$status" in
      SUCCESS)
        log "  tx ${tx_hash} SUCCESS in ${elapsed}s"
        return 0
        ;;
      FAILED)
        fail "tx ${tx_hash} reached FAILED status after ${elapsed}s"
        ;;
      *)
        # PENDING, NOT_FOUND, or any transient state — keep polling
        if [[ $elapsed -ge $timeout ]]; then
          fail "tx ${tx_hash} did not finalise within ${timeout}s (last status: ${status})"
        fi
        sleep 2
        ;;
    esac
  done
}

# Retry a command up to 3 times with short back-off (2s, 4s).
# Delays are intentionally short now that we use proper finality waits upstream.
retry_invoke() {
  local label="$1"; shift
  local attempt delay
  for attempt in 1 2 3; do
    if "$@"; then
      return 0
    fi
    if [[ $attempt -lt 3 ]]; then
      delay=$(( 2 * (1 << (attempt - 1)) ))   # 2s, 4s
      log "  ⚠️  $label failed (attempt $attempt/3), retrying in ${delay}s…"
      sleep "$delay"
    fi
  done
  fail "$label failed after 3 attempts"
}

require_env() {
  [[ -n "${!1:-}" ]] || fail "Required env var $1 is not set"
}

invoke() {
  # invoke <contract_id> <function> [args...]
  local contract_id="$1"; shift
  stellar contract invoke \
    --id "$contract_id" \
    --source "$ADMIN_SECRET_KEY" \
    --network testnet \
    -- "$@"
}

invoke_as() {
  # invoke_as <secret_key> <contract_id> <function> [args...]
  local secret="$1"; shift
  local contract_id="$1"; shift
  stellar contract invoke \
    --id "$contract_id" \
    --source "$secret" \
    --network testnet \
    -- "$@"
}

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [[ "$got" == "$want" ]]; then
    pass "$label: got '$got'"
  else
    fail "$label: expected '$want', got '$got'"
  fi
}

# ── Pre-flight ────────────────────────────────────────────────────────────────

require_env ADMIN_SECRET_KEY

[[ -f "$CONTRACTS_FILE" ]] || fail "Contract IDs file not found: $CONTRACTS_FILE"

CREDIT_REGISTRY_ID=$(jq -r '.credit_registry' "$CONTRACTS_FILE")
RETIREMENT_ID=$(jq -r '.retirement'       "$CONTRACTS_FILE")
MARKETPLACE_ID=$(jq -r '.marketplace'     "$CONTRACTS_FILE")
MRV_ORACLE_ID=$(jq -r '.mrv_oracle'       "$CONTRACTS_FILE")

for var in CREDIT_REGISTRY_ID RETIREMENT_ID MARKETPLACE_ID MRV_ORACLE_ID; do
  [[ "${!var}" != "null" && -n "${!var}" ]] || fail "$var is missing from $CONTRACTS_FILE"
done

log "Contract IDs loaded from $CONTRACTS_FILE"
log "  credit_registry : $CREDIT_REGISTRY_ID"
log "  retirement      : $RETIREMENT_ID"
log "  marketplace     : $MARKETPLACE_ID"
log "  mrv_oracle      : $MRV_ORACLE_ID"
log "Horizon URL : $HORIZON_URL"

# Derive the admin public key from the secret key
ADMIN_ADDRESS=$(stellar keys address "$ADMIN_SECRET_KEY" 2>/dev/null || \
  stellar keys show --secret-key "$ADMIN_SECRET_KEY" 2>/dev/null | grep -oE 'G[A-Z0-9]{55}' | head -1)
[[ -n "$ADMIN_ADDRESS" ]] || fail "Could not derive admin address from ADMIN_SECRET_KEY"
log "Admin address: $ADMIN_ADDRESS"

echo ""
echo "🔬 Running smoke tests…"
echo ""

# ── 1. credit_registry ────────────────────────────────────────────────────────

echo "── credit_registry ──────────────────────────────────────────────────────"

log "Checking paused() == false"
PAUSED=$(invoke "$CREDIT_REGISTRY_ID" paused)
assert_eq "credit_registry.paused()" "$PAUSED" "false"

log "Checking get_nonce(admin) returns a number"
NONCE=$(invoke "$CREDIT_REGISTRY_ID" get_nonce --address "$ADMIN_ADDRESS")
[[ "$NONCE" =~ ^[0-9]+$ ]] || fail "credit_registry.get_nonce() returned non-numeric: $NONCE"
pass "credit_registry.get_nonce() = $NONCE"

log "Registering a test verifier"
stellar keys generate smoke-verifier --overwrite
VERIFIER_SECRET=$(stellar keys show smoke-verifier 2>/dev/null)
VERIFIER_ADDRESS=$(stellar keys address smoke-verifier 2>/dev/null)
[[ -n "$VERIFIER_ADDRESS" ]] || fail "Could not generate smoke-verifier keypair"
stellar keys fund "$VERIFIER_ADDRESS" --network testnet 2>/dev/null || true
# Wait for the funded account to be visible on Horizon before transacting.
wait_for_account "$VERIFIER_ADDRESS"

# Issue #565: register_verifier now requires the verifier to have locked at
# least get_min_stake() via deposit_stake. This pipeline does not deploy a
# stake token, so lower the minimum to zero for the smoke run (mirrors
# test_helpers.rs initialize()).
NONCE=$(invoke "$CREDIT_REGISTRY_ID" get_nonce --address "$ADMIN_ADDRESS")
retry_invoke "set_min_stake" invoke "$CREDIT_REGISTRY_ID" set_min_stake \
  --admin "$ADMIN_ADDRESS" \
  --amount 0 \
  --nonce "$NONCE" > /dev/null
pass "credit_registry.set_min_stake(0) succeeded"

NONCE=$(invoke "$CREDIT_REGISTRY_ID" get_nonce --address "$ADMIN_ADDRESS")
retry_invoke "register_verifier" invoke "$CREDIT_REGISTRY_ID" register_verifier \
  --admin "$ADMIN_ADDRESS" \
  --verifier "$VERIFIER_ADDRESS" \
  --nonce "$NONCE" > /dev/null
pass "credit_registry.register_verifier() succeeded"

log "Verifying is_verifier() == true"
IS_VERIFIER=$(invoke "$CREDIT_REGISTRY_ID" is_verifier --address "$VERIFIER_ADDRESS")
assert_eq "credit_registry.is_verifier()" "$IS_VERIFIER" "true"

log "Registering a test issuer"
stellar keys generate smoke-issuer --overwrite
ISSUER_SECRET=$(stellar keys show smoke-issuer 2>/dev/null)
ISSUER_ADDRESS=$(stellar keys address smoke-issuer 2>/dev/null)
[[ -n "$ISSUER_ADDRESS" ]] || fail "Could not generate smoke-issuer keypair"
stellar keys fund "$ISSUER_ADDRESS" --network testnet 2>/dev/null || true
# Wait for the funded account to be visible on Horizon before transacting.
wait_for_account "$ISSUER_ADDRESS"

NONCE=$(invoke "$CREDIT_REGISTRY_ID" get_nonce --address "$ADMIN_ADDRESS")
retry_invoke "register_issuer" invoke "$CREDIT_REGISTRY_ID" register_issuer \
  --admin "$ADMIN_ADDRESS" \
  --issuer "$ISSUER_ADDRESS" \
  --nonce "$NONCE" > /dev/null
pass "credit_registry.register_issuer() succeeded"

log "Registering VCS methodology"
NONCE=$(invoke "$CREDIT_REGISTRY_ID" get_nonce --address "$ADMIN_ADDRESS")
# This call is intentionally idempotent — if VCS already exists from a prior
# smoke run the contract returns an error, which we suppress with || true.
# We wrap retry_invoke in a subshell so that its internal `exit 1` (after 3
# failed attempts) is contained and the outer || true can catch it.
( retry_invoke "register_methodology" invoke "$CREDIT_REGISTRY_ID" register_methodology \
  --admin "$ADMIN_ADDRESS" \
  --code '"VCS"' \
  --name '"Verified Carbon Standard"' \
  --nonce "$NONCE" ) > /dev/null 2>&1 || true
pass "credit_registry.register_methodology() succeeded (or already registered)"

# Use a run-specific suffix to avoid collisions with prior smoke-test runs on
# the shared testnet state.  $RANDOM alone is 0–32767; combine two values for
# a larger space and format to a fixed width so the project-id length stays
# within contract limits.
RUN_ID=$(printf '%05d%05d' "$RANDOM" "$RANDOM")
SMOKE_PROJECT_ID="SMOKE-${RUN_ID}"
SMOKE_IPFS_HASH="bafybeismoke$(printf '%050d' "$RANDOM")"

log "Registering test project (run-id: $RUN_ID)"
retry_invoke "register_project" invoke_as "$ISSUER_SECRET" "$CREDIT_REGISTRY_ID" register_project \
  --owner "$ISSUER_ADDRESS" \
  --project-id "\"${SMOKE_PROJECT_ID}\"" \
  --name '"Smoke Test Project"' \
  --description '"Automated smoke test project"' \
  --location '"NG"'
pass "credit_registry.register_project() succeeded"

log "Submitting a test credit"
ISSUER_NONCE=$(invoke "$CREDIT_REGISTRY_ID" get_nonce --address "$ISSUER_ADDRESS")
CREDIT_ID=$(retry_invoke "submit_credit" invoke_as "$ISSUER_SECRET" "$CREDIT_REGISTRY_ID" submit_credit \
  --issuer "$ISSUER_ADDRESS" \
  --project-id "\"${SMOKE_PROJECT_ID}\"" \
  --vintage-year 2024 \
  --methodology '"VCS"' \
  --geography '"NG"' \
  --tonnes 1000000 \
  --ipfs-hash "\"${SMOKE_IPFS_HASH}\"" \
  --nonce "$ISSUER_NONCE")
[[ -n "$CREDIT_ID" ]] || fail "credit_registry.submit_credit() returned empty credit ID"
pass "credit_registry.submit_credit() returned credit ID: $CREDIT_ID"

log "Fetching the submitted credit"
CREDIT_STATUS=$(invoke "$CREDIT_REGISTRY_ID" get_credit --credit-id "$CREDIT_ID" | \
  python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('status','unknown'))" 2>/dev/null || \
  invoke "$CREDIT_REGISTRY_ID" get_credit --credit-id "$CREDIT_ID" | sed -nE 's/.*"status"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' | head -1)
[[ -n "$CREDIT_STATUS" ]] || fail "credit_registry.get_credit() returned no status"
pass "credit_registry.get_credit() status = $CREDIT_STATUS"

log "Approving and minting the credit"
VERIFIER_NONCE=$(invoke "$CREDIT_REGISTRY_ID" get_nonce --address "$VERIFIER_ADDRESS")
retry_invoke "approve_and_mint" invoke_as "$VERIFIER_SECRET" "$CREDIT_REGISTRY_ID" approve_and_mint \
  --verifier "$VERIFIER_ADDRESS" \
  --credit-id "$CREDIT_ID" \
  --nonce "$VERIFIER_NONCE" > /dev/null
pass "credit_registry.approve_and_mint() succeeded"

echo ""

# ── 2. retirement ─────────────────────────────────────────────────────────────

echo "── retirement ───────────────────────────────────────────────────────────"

log "Checking paused() == false"
PAUSED=$(invoke "$RETIREMENT_ID" paused)
assert_eq "retirement.paused()" "$PAUSED" "false"

log "Checking get_nonce(admin) returns a number"
NONCE=$(invoke "$RETIREMENT_ID" get_nonce --address "$ADMIN_ADDRESS")
[[ "$NONCE" =~ ^[0-9]+$ ]] || fail "retirement.get_nonce() returned non-numeric: $NONCE"
pass "retirement.get_nonce() = $NONCE"

echo ""

# ── 3. marketplace ────────────────────────────────────────────────────────────

echo "── marketplace ──────────────────────────────────────────────────────────"

log "Checking paused() == false"
PAUSED=$(invoke "$MARKETPLACE_ID" paused)
assert_eq "marketplace.paused()" "$PAUSED" "false"

log "Checking offer_count() returns a number"
OFFER_COUNT=$(invoke "$MARKETPLACE_ID" offer_count)
[[ "$OFFER_COUNT" =~ ^[0-9]+$ ]] || fail "marketplace.offer_count() returned non-numeric: $OFFER_COUNT"
pass "marketplace.offer_count() = $OFFER_COUNT"

echo ""

# ── 4. mrv_oracle ─────────────────────────────────────────────────────────────

echo "── mrv_oracle ───────────────────────────────────────────────────────────"

log "Checking paused() == false"
PAUSED=$(invoke "$MRV_ORACLE_ID" paused)
assert_eq "mrv_oracle.paused()" "$PAUSED" "false"

echo ""

# ── Done ──────────────────────────────────────────────────────────────────────

SMOKE_END=$(date +%s)
SMOKE_ELAPSED=$(( SMOKE_END - SMOKE_START ))

echo "🌿 All smoke tests passed in ${SMOKE_ELAPSED}s."
