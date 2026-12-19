# CarbonChain Quick Start

End-to-end flow: **wallet connect → register project → submit credit → verifier approve → retire**

---

## Prerequisites

Install the Stellar CLI:

```bash
cargo install --locked stellar-cli@26.1.0 --features opt
```

Set up a testnet identity:

```bash
stellar keys generate carbonchain-admin --network testnet
export ADMIN_SECRET_KEY=$(stellar keys show carbonchain-admin)
```

The snippets below also use `jq` to read contract IDs from the deployment output.

---

## Step 1: Deploy contracts

Run from the repository root:

```bash
./scripts/deploy-testnet.sh
```

This funds the admin account, compiles all Soroban contracts, deploys and initializes them, and writes contract IDs to `scripts/contract-ids.testnet.json`.

---

## Step 2: Register a methodology and a project

```bash
# From the repository root
CONTRACTS_FILE=scripts/contract-ids.testnet.json
REGISTRY=$(jq -r '.credit_registry' "$CONTRACTS_FILE")
RETIREMENT=$(jq -r '.retirement' "$CONTRACTS_FILE")
ADMIN=$(stellar keys address carbonchain-admin)

# Next unused nonce for an address on a contract. Nonces are tracked per
# address and per contract, and every state-mutating call consumes one.
nonce() {
  stellar contract invoke \
    --id "$1" \
    --source carbonchain-admin \
    --network testnet \
    -- \
    get_nonce \
    --address "$2"
}

# Register a methodology
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  register_methodology \
  --admin "$ADMIN" \
  --code VCS \
  --name "Verified Carbon Standard" \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")"

# Register a project
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  register_project \
  --owner "$ADMIN" \
  --project-id "PROJ-001" \
  --name "Amazon REDD+" \
  --description "Amazon basin REDD+ conservation project" \
  --location "BR"
```

---

## Step 3: Register an issuer and submit a credit

```bash
# Register an issuer
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  register_issuer \
  --admin "$ADMIN" \
  --issuer "$ADMIN" \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")"

# Submit a credit (1 tonne = 1_000_000 units, minimum unit = 100_000).
# The returned credit ID is captured in CREDIT_ID for the next steps.
CREDIT_ID=$(stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  submit_credit \
  --issuer "$ADMIN" \
  --project-id "PROJ-001" \
  --vintage-year 2024 \
  --methodology VCS \
  --geography BR \
  --tonnes 1000000 \
  --ipfs-hash "bafybei123" \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")")
```

`CREDIT_ID` now holds the returned credit ID (a 32-byte hex value).

---

## Step 4: Register a verifier and approve the credit

```bash
# Testnet only: allow verifier registration without a stake token.
# Remove this when you are testing the staking flow.
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  set_min_stake \
  --admin "$ADMIN" \
  --amount 0 \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")"

# Register a verifier
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  register_verifier \
  --admin "$ADMIN" \
  --verifier "$ADMIN" \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")"

# Approve and mint (use the credit ID from step 3)
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  approve_and_mint \
  --verifier "$ADMIN" \
  --credit-id "$CREDIT_ID" \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")"

# Verify the credit is now Active
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  get_credit \
  --credit-id "$CREDIT_ID"
```

Check the status field — it should be `Active` (1).

---

## Step 5: Retire the credit

```bash
stellar contract invoke \
  --id "$RETIREMENT" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  retire \
  --buyer "$ADMIN" \
  --credit-id "$CREDIT_ID" \
  --tonnes 1000000 \
  --reason "2024 Scope 3 offset" \
  --registry-id "$REGISTRY" \
  --nonce "$(nonce "$RETIREMENT" "$ADMIN")"
```

---

## Verifier multi-sig (if `--required-approvals` > 1)

`deploy-testnet.sh` initializes the registry with `--required-approvals 1`. To try multi-sig, raise that value before deploying (or initialize a fresh deployment manually with a higher value), then register the verifiers below.

```bash
stellar keys generate verifier1 --network testnet
stellar keys generate verifier2 --network testnet
VERIFIER1=$(stellar keys address verifier1)
VERIFIER2=$(stellar keys address verifier2)
stellar keys fund "$VERIFIER1" --network testnet
stellar keys fund "$VERIFIER2" --network testnet

# Register both verifiers (set_min_stake 0 above still applies)
stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  register_verifier \
  --admin "$ADMIN" \
  --verifier "$VERIFIER1" \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")"

stellar contract invoke \
  --id "$REGISTRY" \
  --source carbonchain-admin \
  --network testnet \
  -- \
  register_verifier \
  --admin "$ADMIN" \
  --verifier "$VERIFIER2" \
  --nonce "$(nonce "$REGISTRY" "$ADMIN")"

# Verifier 1 approves
stellar contract invoke \
  --id "$REGISTRY" \
  --source verifier1 \
  --network testnet \
  -- \
  approve_and_mint \
  --verifier "$VERIFIER1" \
  --credit-id "$CREDIT_ID" \
  --nonce 0

# Verifier 2 approves — credit becomes Active
stellar contract invoke \
  --id "$REGISTRY" \
  --source verifier2 \
  --network testnet \
  -- \
  approve_and_mint \
  --verifier "$VERIFIER2" \
  --credit-id "$CREDIT_ID" \
  --nonce 0
```

---

## Unit convention

| Unit | Scaled value |
|------|-------------|
| 1 tonne | `1_000_000` |
| 0.1 tonne (minimum) | `100_000` |
| Max supply | `1_000_000_000_000_000` |

All `tonnes` values must be a positive multiple of `100_000`.

---

## Troubleshooting

| Symptom | Likely cause |
|---------|-------------|
| `AlreadyInitialized (101)` | Contract already initialized |
| `InvalidTonnes (110)` | Tonnes is not a positive multiple of 100_000 |
| `InvalidNonce (115)` | Stale nonce — call `get_nonce` first |
| `InvalidStatusTransition (105)` | Credit is not in Pending state |
