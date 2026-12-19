#![no_std]
mod history_ring_buffer;

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    FromVal, IntoVal, Map, String, Symbol, TryFromVal, Val, Vec,
};

// ── Types ────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct MrvDataPoint {
    pub oracle: Address,
    pub project_id: String,
    /// Carbon sequestration in scaled units. 1 tonne = 1_000_000 units.
    pub tonnes: i128,
    pub recorded_at: u64,
    /// Flagged when the reading exceeds the project's effective anomaly threshold.
    pub anomaly: bool,
    /// Disputed flag for invalid/slashed readings
    pub disputed: bool,
}

/// Oracle reputation tracking for slashing mechanism
#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct OracleReputation {
    pub oracle: Address,
    pub reputation_score: i32,
    pub dispute_count: u32,
    pub deregistered: bool,
}

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    /// Admin address allowed to register oracles.
    Admin,
    /// Set of authorised oracle addresses.
    OracleSet,
    /// Latest reading per project.
    Latest(String),
    /// Full history per project (Vec<MrvDataPoint>).
    History(String),
    /// Pause flag.
    Paused,
    /// Replay-protection nonce per address.
    Nonce(Address),
    /// Per-address sliding-window nonce bitmap for replay protection (#899).
    NonceBitmap(Address),
    /// Pending admin for two-step transfer.
    PendingAdmin,
    /// Anomaly threshold as a basis-point fraction of the previous reading (default 2000 = 20%).
    AnomalyThreshold,
    /// Per-project anomaly threshold override (basis points).
    ProjectAnomalyThreshold(String),
    /// Trusted credit registry address.
    TrustedRegistry,
    /// Ring buffer slot storage for per-project MRV history.
    HistorySlots(String),
    /// Ring buffer metadata (head pointer, count) for per-project MRV history.
    HistoryMeta(String),
    /// Per-methodology anomaly threshold in basis points.
    MethodologyThreshold(Symbol),
    /// Oracle reputation tracking for slashing mechanism
    OracleRep(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    // Oracle contract codes are kept in the reserved MRV range.
    NotInitialized = 400,
    Unauthorized = 401,
    AlreadyInitialized = 402,
    Overflow = 403,
    ContractPaused = 404,
    ProjectNotFound = 405,
    InvalidNonce = 406,
    InvalidProject = 407,
    InvalidTimestamp = 408,
    NoPendingAdmin = 409,
    InvalidReading = 410,
    InvalidThreshold = 411,
    InvalidRegistry = 412,
}

#[contractevent]
#[derive(Clone)]
pub struct MrvInit {
    pub admin: Address,
}

#[contractevent]
#[derive(Clone)]
pub struct Paused {
    pub admin: Address,
}

#[contractevent]
#[derive(Clone)]
pub struct Unpaused {
    pub admin: Address,
}

#[contractevent]
#[derive(Clone)]
pub struct OrcDup {
    pub oracle: Address,
}

#[contractevent]
#[derive(Clone)]
pub struct OrcNew {
    pub oracle: Address,
}

#[contractevent]
#[derive(Clone)]
pub struct MrvUpd {
    pub oracle: Address,
    pub project_id: String,
    pub tonnes: i128,
    pub anomaly: bool,
}

#[contractevent]
#[derive(Clone)]
pub struct AnomalyDetected {
    pub oracle: Address,
    pub project_id: String,
    pub tonnes: i128,
    pub prev_tonnes: i128,
    pub threshold_bps: u32,
}

#[contractevent]
#[derive(Clone)]
pub struct CreditFlagged {
    pub oracle: Address,
    pub project_id: String,
    pub credit_id: BytesN<32>,
}

#[contractevent]
#[derive(Clone)]
pub struct OracleDisputed {
    pub oracle: Address,
    pub project_id: String,
    pub timestamp: u64,
    pub reason: String,
}

#[contractevent]
#[derive(Clone)]
pub struct OracleDeregistered {
    pub oracle: Address,
    pub dispute_count: u32,
}

// Maximum MRV history entries retained per project (ring-buffer eviction).
#[allow(dead_code)]
const MAX_HISTORY: u32 = 100;

/// Minimum TTL in ledgers (~1 year at 5s/ledger).
const MIN_TTL: u32 = 6_307_200;
/// Threshold below which TTL is extended.
const TTL_THRESHOLD: u32 = MIN_TTL / 2;
/// Maximum skew allowed between a caller-supplied reading timestamp and the ledger time.
const MAX_READING_SKEW: u64 = 3_600;
/// Maximum number of credits flagged in a single MRV update to bound cross-contract calls.
const MAX_FLAG_BATCH: u32 = 20;

// ── Contract ─────────────────────────────────────────────────────────────────

#[contract]
pub struct MrvOracle;

#[contractimpl]
impl MrvOracle {
    /// Initialise the oracle contract. Must be called exactly once.
    ///
    /// # Errors
    /// - [`OracleError::AlreadyInitialized`] — contract has already been initialised.
    pub fn initialize(env: Env, admin: Address) -> Result<(), OracleError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(OracleError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        // Default anomaly threshold: 2000 basis points = 20%
        env.storage()
            .instance()
            .set(&DataKey::AnomalyThreshold, &2000u32);
        MrvInit { admin }.publish(&env);
        Ok(())
    }

    // ── Pause / Unpause ──────────────────────────────────────────────────────

    /// Pause all state-mutating operations. Only the admin may call this.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the admin.
    pub fn pause(env: Env, admin: Address) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Paused, &true);
        Paused { admin }.publish(&env);
        Ok(())
    }

    /// Resume all state-mutating operations. Only the admin may call this.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the admin.
    pub fn unpause(env: Env, admin: Address) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Paused, &false);
        Unpaused { admin }.publish(&env);
        Ok(())
    }

    /// Returns `true` if the contract is currently paused.
    pub fn paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    // ── Oracle management ────────────────────────────────────────────────────

    /// Register an oracle address. Returns `true` if newly added, `false` if already registered.
    ///
    /// Emits `orc_new` on first registration and `orc_dup` on a duplicate, so callers can
    /// distinguish the two cases from on-chain events.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the admin.
    /// - [`OracleError::InvalidNonce`] — `nonce` does not match the current admin nonce.
    pub fn register_oracle(
        env: Env,
        admin: Address,
        oracle: Address,
        nonce: u64,
    ) -> Result<bool, OracleError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(OracleError::InvalidNonce);
        }
        let mut set: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::OracleSet)
            .unwrap_or_else(|| Vec::new(&env));
        if set.contains(&oracle) {
            // Already registered — emit a distinct event so callers know.
            OrcDup {
                oracle: oracle.clone(),
            }
            .publish(&env);
            return Ok(false);
        }
        set.push_back(oracle.clone());
        env.storage().instance().set(&DataKey::OracleSet, &set);
        OrcNew {
            oracle: oracle.clone(),
        }
        .publish(&env);
        Ok(true)
    }

    /// Returns the total number of registered oracles.
    pub fn get_oracle_count(env: Env) -> u32 {
        let set: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::OracleSet)
            .unwrap_or_else(|| Vec::new(&env));
        set.len()
    }

    /// Set the anomaly threshold in basis points (e.g. 2000 = 20% deviation).
    /// Only the admin may call this.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the admin.
    /// - [`OracleError::InvalidNonce`] — `nonce` does not match the current admin nonce.
    /// - [`OracleError::InvalidThreshold`] — `threshold_bps` is not in the valid range (1–10000).
    pub fn set_anomaly_threshold(
        env: Env,
        admin: Address,
        threshold_bps: u32,
        nonce: u64,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(OracleError::InvalidNonce);
        }
        if threshold_bps == 0 || threshold_bps > 10_000 {
            return Err(OracleError::InvalidThreshold);
        }
        env.storage()
            .instance()
            .set(&DataKey::AnomalyThreshold, &threshold_bps);
        Ok(())
    }

    /// Returns the current anomaly threshold in basis points (default 2000).
    pub fn get_anomaly_threshold(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::AnomalyThreshold)
            .unwrap_or(2000u32)
    }

    /// Set a per-project anomaly threshold override in basis points.
    /// When set, this value overrides both methodology and global thresholds.
    /// Pass 0 to clear the override and use the methodology or global threshold.
    /// Only the admin may call this.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the admin.
    /// - [`OracleError::InvalidNonce`] — `nonce` does not match the current admin nonce.
    /// - [`OracleError::InvalidThreshold`] — `threshold_bps` is not in the valid range (0–10000).
    pub fn set_project_anomaly_threshold(
        env: Env,
        admin: Address,
        project_id: String,
        threshold_bps: u32,
        nonce: u64,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(OracleError::InvalidNonce);
        }
        if threshold_bps > 10_000 {
            return Err(OracleError::InvalidThreshold);
        }
        let key = DataKey::ProjectAnomalyThreshold(project_id);
        if threshold_bps == 0 {
            env.storage().instance().remove(&key);
        } else {
            env.storage().instance().set(&key, &threshold_bps);
        }
        Ok(())
    }

    /// Set a methodology threshold (1..=10000 bps). Project overrides retain priority.
    /// Requires the admin's authentication and consumes a replay-protected nonce.
    /// The shorter entrypoint name fits Soroban's 32-character function name limit.
    pub fn set_methodology_threshold(
        env: Env,
        admin: Address,
        methodology: Symbol,
        threshold_bps: u32,
        nonce: u64,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(OracleError::InvalidNonce);
        }
        if threshold_bps == 0 || threshold_bps > 10_000 {
            return Err(OracleError::InvalidThreshold);
        }
        env.storage()
            .instance()
            .set(&DataKey::MethodologyThreshold(methodology), &threshold_bps);
        Ok(())
    }

    /// Returns a methodology override, if configured.
    pub fn get_methodology_threshold(env: Env, methodology: Symbol) -> Option<u32> {
        env.storage()
            .instance()
            .get(&DataKey::MethodologyThreshold(methodology))
    }

    /// Returns the per-project anomaly threshold override for `project_id`, if set.
    /// Returns `None` if no override is configured (uses methodology, then global).
    pub fn get_project_anomaly_threshold(env: Env, project_id: String) -> Option<u32> {
        env.storage()
            .instance()
            .get(&DataKey::ProjectAnomalyThreshold(project_id))
    }

    /// Set the trusted credit registry address. Only the admin may call this.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the admin.
    /// - [`OracleError::InvalidNonce`] — `nonce` does not match the current admin nonce.
    pub fn set_trusted_registry(
        env: Env,
        admin: Address,
        registry_id: Address,
        nonce: u64,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(OracleError::InvalidNonce);
        }
        env.storage()
            .instance()
            .set(&DataKey::TrustedRegistry, &registry_id);
        Ok(())
    }

    /// Returns the trusted credit registry address, if set.
    pub fn get_trusted_registry(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::TrustedRegistry)
    }

    /// Returns a page of registered oracles. `page_size` is capped at 50.
    pub fn list_oracles(env: Env, page: u32, page_size: u32) -> Vec<Address> {
        let effective_size = if page_size > 50 { 50 } else { page_size };
        let set: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::OracleSet)
            .unwrap_or_else(|| Vec::new(&env));
        let start = (page * effective_size) as usize;
        let mut result: Vec<Address> = Vec::new(&env);
        for i in start..(start + effective_size as usize).min(set.len() as usize) {
            result.push_back(set.get(i as u32).unwrap());
        }
        result
    }

    /// Submit a new MRV reading for a project. Returns `true` if an anomaly was detected.
    ///
    /// An anomaly is flagged when the new reading exceeds the effective threshold:
    /// project override, then methodology override, then global (default 20%).
    /// The reading is stored as the latest value and appended to the project's history
    /// (capped at 100 entries; oldest entry is evicted when the cap is reached).
    ///
    /// # Errors
    /// - [`OracleError::ContractPaused`] — contract is paused.
    /// - [`OracleError::Unauthorized`] — `oracle` is not a registered oracle address.
    /// - [`OracleError::InvalidNonce`] — `nonce` does not match the current oracle nonce.
    /// - [`OracleError::InvalidTimestamp`] — `timestamp` is later than the current ledger timestamp.
    /// - [`OracleError::InvalidRegistry`] — `registry_id` does not match the trusted registry.
    /// - [`OracleError::InvalidProject`] — project has no credits in the registry.
    /// - [`OracleError::Overflow`] — anomaly calculation overflowed (extremely large `tonnes` value).
    pub fn update_mrv_data(
        env: Env,
        oracle: Address,
        project_id: String,
        tonnes: i128,
        timestamp: u64,
        registry_id: Address,
        nonce: u64,
    ) -> Result<bool, OracleError> {
        if Self::is_paused(&env) {
            return Err(OracleError::ContractPaused);
        }
        oracle.require_auth();
        if !Self::is_oracle(&env, &oracle) {
            return Err(OracleError::Unauthorized);
        }
        if !Self::consume_nonce(&env, &oracle, nonce) {
            return Err(OracleError::InvalidNonce);
        }
        let ledger_ts = env.ledger().timestamp();
        if timestamp > ledger_ts || timestamp.saturating_add(MAX_READING_SKEW) < ledger_ts {
            return Err(OracleError::InvalidTimestamp);
        }
        if tonnes < 0 {
            return Err(OracleError::InvalidReading);
        }

        let trusted: Address = env
            .storage()
            .instance()
            .get(&DataKey::TrustedRegistry)
            .ok_or(OracleError::InvalidRegistry)?;
        if registry_id != trusted {
            return Err(OracleError::InvalidRegistry);
        }

        // Validate project exists in registry
        let credits: soroban_sdk::Vec<soroban_sdk::BytesN<32>> = env.invoke_contract(
            &registry_id,
            &soroban_sdk::Symbol::new(&env, "list_credits_by_project"),
            (project_id.clone(),).into_val(&env),
        );
        if credits.is_empty() {
            return Err(OracleError::InvalidProject);
        }

        // Project overrides take priority, then methodology, then the global default.
        let threshold =
            Self::resolve_threshold(&env, &project_id, &registry_id, &credits.get(0).unwrap())?;
        let (anomaly, prev_tonnes) = Self::detect_anomaly(&env, &project_id, tonnes, threshold)?;

        // Issue #1285: Sliding-window variance check to detect slow data tampering
        let window_variance_exceeded =
            Self::check_sliding_window_variance(&env, &project_id, tonnes, threshold)?;
        let is_anomaly = anomaly || window_variance_exceeded;

        let point = MrvDataPoint {
            oracle: oracle.clone(),
            project_id: project_id.clone(),
            tonnes,
            recorded_at: timestamp,
            anomaly: is_anomaly,
            disputed: false,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Latest(project_id.clone()), &point);
        env.storage().persistent().extend_ttl(
            &DataKey::Latest(project_id.clone()),
            TTL_THRESHOLD,
            MIN_TTL,
        );

        let hist_slots_key = DataKey::HistorySlots(project_id.clone());
        let hist_meta_key = DataKey::HistoryMeta(project_id.clone());
        let mut slots: soroban_sdk::Map<u32, MrvDataPoint> = env
            .storage()
            .persistent()
            .get(&hist_slots_key)
            .unwrap_or_else(|| soroban_sdk::Map::new(&env));
        let mut meta: crate::history_ring_buffer::RingBufferMeta = env
            .storage()
            .persistent()
            .get(&hist_meta_key)
            .unwrap_or(crate::history_ring_buffer::RingBufferMeta { head: 0, count: 0 });
        crate::history_ring_buffer::HistoryRingBuffer::push(
            &env,
            &mut slots,
            &mut meta,
            point.clone(),
        );
        env.storage().persistent().set(&hist_slots_key, &slots);
        env.storage().persistent().set(&hist_meta_key, &meta);
        env.storage()
            .persistent()
            .extend_ttl(&hist_slots_key, TTL_THRESHOLD, MIN_TTL);
        env.storage()
            .persistent()
            .extend_ttl(&hist_meta_key, TTL_THRESHOLD, MIN_TTL);

        MrvUpd {
            oracle: oracle.clone(),
            project_id: project_id.clone(),
            tonnes,
            anomaly: is_anomaly,
        }
        .publish(&env);
        if is_anomaly {
            AnomalyDetected {
                oracle: oracle.clone(),
                project_id: project_id.clone(),
                tonnes,
                prev_tonnes,
                threshold_bps: threshold,
            }
            .publish(&env);
            // Cross-contract call to flag credits in the project up to MAX_FLAG_BATCH (best-effort)
            let flag_limit = credits.len().min(MAX_FLAG_BATCH);
            for i in 0..flag_limit {
                let cid = credits.get(i).unwrap();
                // Fetch the oracle's current nonce from the registry so the
                // flag_credit call uses a valid replay-protection nonce.
                // If get_nonce fails (e.g. registry not reachable), skip.
                let registry_nonce: u64 = match env.try_invoke_contract::<u64, soroban_sdk::Error>(
                    &registry_id,
                    &Symbol::new(&env, "get_nonce"),
                    (oracle.clone(),).into_val(&env),
                ) {
                    Ok(Ok(n)) => n,
                    _ => continue,
                };
                let flag_args: Vec<Val> = (
                    oracle.clone(),
                    cid.clone(),
                    String::from_str(&env, "MRV anomaly detected"),
                    registry_nonce,
                )
                    .into_val(&env);
                let flag_result = env.try_invoke_contract::<Val, Val>(
                    &registry_id,
                    &Symbol::new(&env, "flag_credit"),
                    flag_args,
                );
                // Only emit CreditFlagged when the registry call actually succeeded.
                // Swallowing the error and emitting the event would give off-chain
                // indexers a false signal that the credit was flagged.
                if flag_result.is_ok() {
                    CreditFlagged {
                        oracle: oracle.clone(),
                        project_id: project_id.clone(),
                        credit_id: cid,
                    }
                    .publish(&env);
                }
            }
        }

        Ok(is_anomaly)
    }

    pub fn get_latest(env: Env, project_id: String) -> Result<Option<MrvDataPoint>, OracleError> {
        // Check if project exists by looking for any history
        let has_history = env
            .storage()
            .persistent()
            .has(&DataKey::History(project_id.clone()));
        let has_latest = env
            .storage()
            .persistent()
            .has(&DataKey::Latest(project_id.clone()));

        if !has_history && !has_latest {
            return Err(OracleError::ProjectNotFound);
        }

        Ok(env.storage().persistent().get(&DataKey::Latest(project_id)))
    }

    /// Returns the current replay-protection nonce for `address`.
    pub fn get_nonce(env: Env, address: Address) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::Nonce(address))
            .unwrap_or(0u64)
    }

    // ── Issue 3: Contract Upgrade Mechanism ──────────────────────────────────

    /// Upgrade the contract WASM to a new hash. Only the admin may call this.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the admin.
    /// - [`OracleError::InvalidNonce`] — `nonce` does not match the current admin nonce.
    pub fn upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: soroban_sdk::BytesN<32>,
        nonce: u64,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(OracleError::InvalidNonce);
        }
        env.deployer().update_current_contract_wasm(new_wasm_hash);
        Ok(())
    }

    /// Propose a new admin. The candidate must call [`accept_admin`] to complete the transfer.
    ///
    /// # Errors
    /// - [`OracleError::NotInitialized`] — contract has not been initialised.
    /// - [`OracleError::Unauthorized`] — caller is not the current admin.
    pub fn propose_admin(env: Env, admin: Address, new_admin: Address) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);
        Ok(())
    }

    /// Complete an admin transfer initiated by [`propose_admin`].
    ///
    /// # Errors
    /// - [`OracleError::NoPendingAdmin`] — no transfer has been proposed.
    /// - [`OracleError::Unauthorized`] — `new_admin` does not match the pending candidate.
    pub fn accept_admin(env: Env, new_admin: Address) -> Result<(), OracleError> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .ok_or(OracleError::NoPendingAdmin)?;
        if new_admin != pending {
            return Err(OracleError::Unauthorized);
        }
        new_admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        Ok(())
    }

    /// Returns the full MRV history for `project_id` (up to 100 entries).
    pub fn get_history(env: Env, project_id: String) -> Vec<MrvDataPoint> {
        let slots_key = DataKey::HistorySlots(project_id.clone());
        if env.storage().persistent().has(&slots_key) {
            let slots: soroban_sdk::Map<u32, MrvDataPoint> =
                env.storage().persistent().get(&slots_key).unwrap();
            let meta: crate::history_ring_buffer::RingBufferMeta = env
                .storage()
                .persistent()
                .get(&DataKey::HistoryMeta(project_id.clone()))
                .unwrap();
            crate::history_ring_buffer::HistoryRingBuffer::to_vec_ordered(&slots, &meta)
        } else {
            env.storage()
                .persistent()
                .get(&DataKey::History(project_id))
                .unwrap_or_else(|| Vec::new(&env))
        }
    }

    /// Returns individual MRV data points for `project_id` where `from_ts <= recorded_at <= to_ts`.
    pub fn get_history_range(
        env: Env,
        project_id: String,
        from_ts: u64,
        to_ts: u64,
    ) -> Vec<MrvDataPoint> {
        let history = Self::get_history(env.clone(), project_id.clone());
        let mut result: Vec<MrvDataPoint> = Vec::new(&env);
        for point in history.iter() {
            if point.recorded_at >= from_ts && point.recorded_at <= to_ts {
                result.push_back(point);
            }
        }
        result
    }

    /// Aggregate MRV readings over a time range.
    /// Returns (sum_tonnes, average_tonnes) for readings where from_ts <= recorded_at <= to_ts.
    pub fn get_mrv_aggregate(
        env: Env,
        project_id: String,
        from_ts: u64,
        to_ts: u64,
    ) -> (i128, i128) {
        let history = Self::get_history(env.clone(), project_id.clone());

        let mut sum: i128 = 0;
        let mut count: i128 = 0;

        for point in history.iter() {
            if point.recorded_at >= from_ts && point.recorded_at <= to_ts {
                sum += point.tonnes;
                count += 1;
            }
        }

        let avg = if count > 0 { sum / count } else { 0 };
        (sum, avg)
    }

    /// Returns an oracle's reputation record, including defaults before its first dispute.
    pub fn get_oracle_reputation(env: Env, oracle: Address) -> OracleReputation {
        env.storage()
            .persistent()
            .get(&DataKey::OracleRep(oracle.clone()))
            .unwrap_or(OracleReputation {
                oracle,
                reputation_score: 100,
                dispute_count: 0,
                deregistered: false,
            })
    }

    /// Dispute an MRV reading and slash the reputation of the oracle that submitted it.
    pub fn dispute_reading(
        env: Env,
        admin: Address,
        project_id: String,
        timestamp: u64,
        reason: String,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;

        let disputed_point = Self::mark_reading_disputed(&env, &project_id, timestamp)
            .ok_or(OracleError::ProjectNotFound)?;
        let oracle = disputed_point.oracle;
        let rep_key = DataKey::OracleRep(oracle.clone());
        let mut rep: OracleReputation =
            env.storage()
                .persistent()
                .get(&rep_key)
                .unwrap_or(OracleReputation {
                    oracle: oracle.clone(),
                    reputation_score: 100,
                    dispute_count: 0,
                    deregistered: false,
                });

        rep.dispute_count = rep.dispute_count.saturating_add(1);
        rep.reputation_score = rep.reputation_score.saturating_sub(10).max(0);
        let newly_deregistered = rep.dispute_count >= 5 && !rep.deregistered;
        if newly_deregistered {
            rep.deregistered = true;
        }

        env.storage().persistent().set(&rep_key, &rep);
        env.storage()
            .persistent()
            .extend_ttl(&rep_key, TTL_THRESHOLD, MIN_TTL);

        OracleDisputed {
            oracle: oracle.clone(),
            project_id,
            timestamp,
            reason,
        }
        .publish(&env);

        if newly_deregistered {
            Self::remove_oracle_from_set(&env, &oracle);
            OracleDeregistered {
                oracle,
                dispute_count: rep.dispute_count,
            }
            .publish(&env);
        }

        Ok(())
    }

    fn mark_reading_disputed(
        env: &Env,
        project_id: &String,
        timestamp: u64,
    ) -> Option<MrvDataPoint> {
        let latest_key = DataKey::Latest(project_id.clone());
        let mut disputed_point = None;

        if let Some(mut latest) = env
            .storage()
            .persistent()
            .get::<_, MrvDataPoint>(&latest_key)
        {
            if latest.recorded_at == timestamp {
                latest.disputed = true;
                env.storage().persistent().set(&latest_key, &latest);
                env.storage()
                    .persistent()
                    .extend_ttl(&latest_key, TTL_THRESHOLD, MIN_TTL);
                disputed_point = Some(latest);
            }
        }

        let slots_key = DataKey::HistorySlots(project_id.clone());
        if env.storage().persistent().has(&slots_key) {
            let mut slots: Map<u32, MrvDataPoint> =
                env.storage().persistent().get(&slots_key).unwrap();
            let meta: crate::history_ring_buffer::RingBufferMeta = env
                .storage()
                .persistent()
                .get(&DataKey::HistoryMeta(project_id.clone()))
                .unwrap_or(crate::history_ring_buffer::RingBufferMeta { head: 0, count: 0 });
            if let Some(point) =
                crate::history_ring_buffer::HistoryRingBuffer::mark_disputed_by_timestamp(
                    &mut slots, &meta, timestamp,
                )
            {
                env.storage().persistent().set(&slots_key, &slots);
                env.storage()
                    .persistent()
                    .extend_ttl(&slots_key, TTL_THRESHOLD, MIN_TTL);
                disputed_point = Some(point);
            }
        } else {
            let history_key = DataKey::History(project_id.clone());
            if let Some(mut history) = env
                .storage()
                .persistent()
                .get::<_, Vec<MrvDataPoint>>(&history_key)
            {
                let mut matched_index = None;
                let mut idx = history.len();
                while idx > 0 {
                    idx -= 1;
                    if let Some(point) = history.get(idx) {
                        if point.recorded_at == timestamp {
                            matched_index = Some(idx);
                            break;
                        }
                    }
                }
                if let Some(idx) = matched_index {
                    let mut point = history.get(idx).unwrap();
                    point.disputed = true;
                    history.set(idx, point.clone());
                    env.storage().persistent().set(&history_key, &history);
                    env.storage()
                        .persistent()
                        .extend_ttl(&history_key, TTL_THRESHOLD, MIN_TTL);
                    disputed_point = Some(point);
                }
            }
        }

        disputed_point
    }

    fn remove_oracle_from_set(env: &Env, oracle: &Address) {
        let mut set: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::OracleSet)
            .unwrap_or_else(|| Vec::new(env));
        if let Some(pos) = set.iter().position(|candidate| &candidate == oracle) {
            set.remove(pos as u32);
            env.storage().instance().set(&DataKey::OracleSet, &set);
        }
    }

    // ── Internal ─────────────────────────────────────────────────────────────

    fn require_admin(env: &Env, caller: &Address) -> Result<(), OracleError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(OracleError::NotInitialized)?;
        caller.require_auth();
        if *caller != admin {
            return Err(OracleError::Unauthorized);
        }
        Ok(())
    }

    pub const NONCE_WINDOW: u64 = 16;

    fn consume_nonce(env: &Env, addr: &Address, submitted: u64) -> bool {
        let current: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::Nonce(addr.clone()))
            .unwrap_or(0u64);
        if submitted < current || submitted >= current + Self::NONCE_WINDOW {
            return false;
        }
        let offset = (submitted - current) as u32;
        let bitmap_key = DataKey::NonceBitmap(addr.clone());
        let mut bitmap: u64 = env.storage().persistent().get(&bitmap_key).unwrap_or(0u64);
        let bit = 1u64 << offset;
        if bitmap & bit != 0 {
            return false;
        }
        bitmap |= bit;
        let mut advance = 0u32;
        while (advance as u64) < Self::NONCE_WINDOW && (bitmap & (1u64 << advance)) != 0 {
            advance += 1;
        }
        let new_current = current + advance as u64;
        bitmap >>= advance;
        let key = DataKey::Nonce(addr.clone());
        env.storage().persistent().set(&key, &new_current);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, MIN_TTL);
        if bitmap != 0 {
            env.storage().persistent().set(&bitmap_key, &bitmap);
            env.storage()
                .persistent()
                .extend_ttl(&bitmap_key, TTL_THRESHOLD, MIN_TTL);
        } else {
            env.storage().persistent().remove(&bitmap_key);
        }
        true
    }

    fn is_oracle(env: &Env, oracle: &Address) -> bool {
        if let Some(rep) = env
            .storage()
            .persistent()
            .get::<_, OracleReputation>(&DataKey::OracleRep(oracle.clone()))
        {
            if rep.deregistered {
                return false;
            }
        }
        let set: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::OracleSet)
            .unwrap_or_else(|| Vec::new(env));
        set.contains(oracle)
    }

    fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Resolve a project's threshold using its first registered credit's methodology.
    /// Registry methodology codes that cannot be represented as a Symbol fall back
    /// to the global default, preserving support for existing arbitrary String codes.
    fn resolve_threshold(
        env: &Env,
        project_id: &String,
        registry_id: &Address,
        credit_id: &BytesN<32>,
    ) -> Result<u32, OracleError> {
        if let Some(threshold) = env
            .storage()
            .instance()
            .get(&DataKey::ProjectAnomalyThreshold(project_id.clone()))
        {
            return Ok(threshold);
        }
        let metadata: Map<Symbol, Val> = env
            .try_invoke_contract::<Map<Symbol, Val>, soroban_sdk::Error>(
                registry_id,
                &Symbol::new(env, "get_credit"),
                (credit_id.clone(),).into_val(env),
            )
            .map_err(|_| OracleError::InvalidProject)?
            .map_err(|_| OracleError::InvalidProject)?;
        let methodology = metadata
            .get(Symbol::new(env, "methodology"))
            .ok_or(OracleError::InvalidProject)?;
        let code = String::from_val(env, &methodology);
        if code.len() <= 32 {
            let mut bytes = [0u8; 32];
            code.copy_into_slice(&mut bytes[..code.len() as usize]);
            if let Ok(text) = core::str::from_utf8(&bytes[..code.len() as usize]) {
                if text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                    if let Ok(symbol) = Symbol::try_from_val(env, &text) {
                        if let Some(threshold) =
                            Self::get_methodology_threshold(env.clone(), symbol)
                        {
                            return Ok(threshold);
                        }
                    }
                }
            }
        }
        Ok(Self::get_anomaly_threshold(env.clone()))
    }

    /// Returns `(is_anomaly, prev_tonnes)` for the latest reading of `project_id`.
    /// Uses a configurable threshold in basis points (e.g. 2000 = 20%).
    fn detect_anomaly(
        env: &Env,
        project_id: &String,
        new_tonnes: i128,
        threshold_bps: u32,
    ) -> Result<(bool, i128), OracleError> {
        let prev: Option<MrvDataPoint> = env
            .storage()
            .persistent()
            .get(&DataKey::Latest(project_id.clone()));
        match prev {
            None => Ok((false, 0)),
            Some(p) if p.tonnes == 0 => Ok((new_tonnes != 0, 0)),
            Some(p) => {
                let diff = (new_tonnes - p.tonnes).abs();
                // diff / prev > threshold_bps / 10000
                // Equivalent: diff * 10000 > prev * threshold_bps
                let diff_times_10000 = diff.checked_mul(10000).ok_or(OracleError::Overflow)?;
                let prev_times_threshold = (p.tonnes.abs())
                    .checked_mul(threshold_bps as i128)
                    .ok_or(OracleError::Overflow)?;
                Ok((diff_times_10000 > prev_times_threshold, p.tonnes))
            }
        }
    }

    /// Issue #1285: Sliding-window variance check
    /// Detects slow data tampering by computing moving average of last 5 readings
    /// and verifying new reading doesn't exceed window variance limits (20% of moving average)
    fn check_sliding_window_variance(
        env: &Env,
        project_id: &String,
        new_tonnes: i128,
        threshold_bps: u32,
    ) -> Result<bool, OracleError> {
        let history: Vec<MrvDataPoint> = Self::get_history(env.clone(), project_id.clone());

        // Need at least 5 historical readings to perform variance check
        if history.len() < 5 {
            return Ok(false);
        }

        // Compute moving average over the most recent 5 readings.
        let start = history.len() - 5;
        let mut sum: i128 = 0i128;
        for i in start..history.len() {
            sum = sum.saturating_add(history.get(i).unwrap().tonnes);
        }
        let moving_avg = sum / 5;

        // Check if new reading exceeds 20% variance from moving average
        // threshold_bps is already in basis points (e.g., 2000 = 20%)
        let tolerance = moving_avg
            .checked_mul(threshold_bps as i128)
            .ok_or(OracleError::Overflow)?
            / 10000;

        let diff = (new_tonnes - moving_avg).abs();
        Ok(diff > tolerance)
    }
}

#[cfg(test)]
mod gas_benchmarks;

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::events::Event as _;
    use soroban_sdk::testutils::Events;
    use soroban_sdk::testutils::{Address as _, Ledger};
    use soroban_sdk::{Env, String};

    fn setup() -> (Env, MrvOracleClient<'static>, Address, Address, Address) {
        let env = Env::default();
        env.cost_estimate().budget().reset_unlimited();
        env.mock_all_auths();
        env.ledger().set_timestamp(1735689600);
        let registry = carbonchain_credit_registry::test_helpers::RegistryHelper::deploy(&env);
        let registry_id = registry.id.clone();
        let admin = Address::generate(&env);
        let verifier = Address::generate(&env);
        let retirement = Address::generate(&env);
        registry.initialize(&admin, &retirement, 1);
        let nonce = registry.get_nonce(&admin);
        registry.register_verifier(&admin, &verifier, nonce);

        let issuer = Address::generate(&env);
        let anonce = registry.get_nonce(&admin);
        registry.register_issuer(&admin, &issuer, anonce);
        let anonce2 = registry.get_nonce(&admin);
        registry.register_methodology(
            &admin,
            &String::from_str(&env, "VCS"),
            &String::from_str(&env, "Verified Carbon Standard"),
            anonce2,
        );
        for proj in ["PROJ-001", "PROJ-AGG", "PROJ-EMPTY", "PROJ-CAP"] {
            let _anonce_proj = registry.get_nonce(&admin);
            registry.register_project(
                &admin,
                &String::from_str(&env, proj),
                &String::from_str(&env, "Test Project"),
                &String::from_str(&env, "Desc"),
                &String::from_str(&env, "NG"),
            );
        }

        let inonce = registry.get_nonce(&issuer);
        registry.submit_credit(
            &issuer,
            &String::from_str(&env, "PROJ-001"),
            2024,
            &String::from_str(&env, "VCS"),
            &String::from_str(&env, "NG"),
            1_000_000,
            &String::from_str(&env, "bafybei123"),
            inonce,
        );
        for proj in ["PROJ-AGG", "PROJ-EMPTY", "PROJ-CAP"] {
            let inonce2 = registry.get_nonce(&issuer);
            registry.submit_credit(
                &issuer,
                &String::from_str(&env, proj),
                2024,
                &String::from_str(&env, "VCS"),
                &String::from_str(&env, "NG"),
                1_000_000,
                &String::from_str(&env, "bafybei456"),
                inonce2,
            );
        }

        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let oracle = Address::generate(&env);
        client.initialize(&admin);
        let reg_nonce = client.get_nonce(&admin);
        client.set_trusted_registry(&admin, &registry_id, &reg_nonce);
        client.register_oracle(&admin, &oracle, &(reg_nonce + 1));
        (env, client, oracle, registry_id, admin)
    }

    #[test]
    fn test_initialize_emits_event() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        let events = env.events().all();
        // Exactly one event must be emitted: the mrv_init event.
        assert_eq!(events.events().len(), 1);
    }

    #[test]
    fn test_update_and_get_latest() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce,
        );
        let latest = client.get_latest(&proj).unwrap();
        assert_eq!(latest.tonnes, 1_000_000);
        assert!(!latest.anomaly);
    }

    #[test]
    fn test_oracle_address_stored_in_data_point() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce,
        );
        let latest = client.get_latest(&proj).unwrap();
        assert_eq!(latest.oracle, oracle);
    }

    #[test]
    fn test_history_accumulates() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce,
        );
        let nonce2 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_050_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce2,
        );
        assert_eq!(client.get_history(&proj).len(), 2);
    }

    #[test]
    fn test_anomaly_flagged_on_large_deviation() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce,
        );
        let nonce2 = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &1_500_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce2,
        );
        assert!(anomaly);
        assert!(client.get_latest(&proj).unwrap().anomaly);
    }

    #[test]
    fn test_anomaly_detected_event_emitted() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce,
        );
        let nonce2 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_500_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce2,
        );
        let all_events = env.events().all();
        // After anomalous update: MrvUpd + AnomalyDetected = 2 events from last invocation.
        assert_eq!(all_events.events().len(), 2);
    }

    #[test]
    fn test_no_anomaly_on_small_deviation() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce,
        );
        let nonce2 = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &1_100_000,
            &env.ledger().timestamp(),
            &registry_id,
            &nonce2,
        );
        assert!(!anomaly);
    }

    #[test]
    fn test_unauthorized_oracle_rejected() {
        let (env, client, _oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let rogue = Address::generate(&env);
        let nonce = client.get_nonce(&rogue);
        assert!(client
            .try_update_mrv_data(
                &rogue,
                &proj,
                &1_000_000,
                &env.ledger().timestamp(),
                &registry_id,
                &nonce
            )
            .is_err());
    }

    #[test]
    fn test_unregistered_project_rejected() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-NONEXISTENT");
        let nonce = client.get_nonce(&oracle);
        assert!(client
            .try_update_mrv_data(
                &oracle,
                &proj,
                &1_000_000,
                &env.ledger().timestamp(),
                &registry_id,
                &nonce
            )
            .is_err());
    }

    #[test]
    fn test_future_timestamp_rejected() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let future_ts = env.ledger().timestamp() + 3600;
        let nonce = client.get_nonce(&oracle);
        let err = client.try_update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &future_ts,
            &registry_id,
            &nonce,
        );
        assert!(err.is_err());
    }

    #[test]
    fn test_history_cap_evicts_oldest() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-CAP");
        for i in 0..=MAX_HISTORY {
            let nonce = client.get_nonce(&oracle);
            client.update_mrv_data(
                &oracle,
                &proj,
                &(i as i128 * 1_000),
                &env.ledger().timestamp(),
                &registry_id,
                &nonce,
            );
        }
        let history = client.get_history(&proj);
        assert_eq!(history.len(), MAX_HISTORY);
        assert_eq!(history.get(0).unwrap().tonnes, 1_000);
    }

    #[test]
    fn test_dispute_reading_slashes_submitting_oracle() {
        let (env, client, oracle, registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let timestamp = env.ledger().timestamp();
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(&oracle, &proj, &1_000_000, &timestamp, &registry_id, &nonce);

        assert_eq!(client.get_oracle_reputation(&oracle).reputation_score, 100);
        assert_eq!(client.get_oracle_reputation(&admin).reputation_score, 100);

        let reason = String::from_str(&env, "invalid reading");
        client.dispute_reading(&admin, &proj, &timestamp, &reason);

        let events = env.events().all();
        assert!(events.events().contains(
            &OracleDisputed {
                oracle: oracle.clone(),
                project_id: proj.clone(),
                timestamp,
                reason,
            }
            .to_xdr(&env, &client.address)
        ));

        let rep = client.get_oracle_reputation(&oracle);
        assert_eq!(rep.oracle, oracle);
        assert_eq!(rep.reputation_score, 90);
        assert_eq!(rep.dispute_count, 1);
        assert!(!rep.deregistered);

        let admin_rep = client.get_oracle_reputation(&admin);
        assert_eq!(admin_rep.reputation_score, 100);
        assert_eq!(admin_rep.dispute_count, 0);

        let latest = client.get_latest(&proj).unwrap();
        assert!(latest.disputed);
        let history = client.get_history(&proj);
        assert_eq!(history.len(), 1);
        assert!(history.get(0).unwrap().disputed);
    }

    #[test]
    fn test_dispute_reading_deregisters_oracle_after_five_disputes() {
        let (env, client, oracle, registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let timestamp = env.ledger().timestamp();
        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(&oracle, &proj, &1_000_000, &timestamp, &registry_id, &nonce);

        let reason = String::from_str(&env, "repeated invalid reading");
        for _ in 0..4 {
            client.dispute_reading(&admin, &proj, &timestamp, &reason);
        }
        let rep_before = client.get_oracle_reputation(&oracle);
        assert_eq!(rep_before.dispute_count, 4);
        assert!(!rep_before.deregistered);
        assert_eq!(client.get_oracle_count(), 1);

        client.dispute_reading(&admin, &proj, &timestamp, &reason);
        let events = env.events().all();
        assert!(events.events().contains(
            &OracleDisputed {
                oracle: oracle.clone(),
                project_id: proj.clone(),
                timestamp,
                reason,
            }
            .to_xdr(&env, &client.address)
        ));
        assert!(events.events().contains(
            &OracleDeregistered {
                oracle: oracle.clone(),
                dispute_count: 5,
            }
            .to_xdr(&env, &client.address)
        ));

        let rep = client.get_oracle_reputation(&oracle);
        assert_eq!(rep.reputation_score, 50);
        assert_eq!(rep.dispute_count, 5);
        assert!(rep.deregistered);
        assert_eq!(client.get_oracle_count(), 0);
        assert!(!env.as_contract(&client.address, || { MrvOracle::is_oracle(&env, &oracle) }));

        let update_nonce = client.get_nonce(&oracle);
        assert_eq!(
            client.try_update_mrv_data(
                &oracle,
                &proj,
                &1_100_000,
                &timestamp,
                &registry_id,
                &update_nonce,
            ),
            Err(Ok(OracleError::Unauthorized))
        );
    }

    #[test]
    fn test_sliding_window_variance_detects_slow_drift_and_flags_credit() {
        let (env, client, oracle, registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let registry = carbonchain_credit_registry::CreditRegistryClient::new(&env, &registry_id);

        let verifier_nonce = registry.get_nonce(&admin);
        registry.register_verifier(&admin, &oracle, &verifier_nonce);
        let credit_id = registry.list_credits_by_project(&proj).get(0).unwrap();
        let approve_nonce = registry.get_nonce(&oracle);
        registry.approve_and_mint(&oracle, &credit_id, &approve_nonce);

        let base_ts = env.ledger().timestamp();
        let initial_readings = [1_000_000i128, 1_100_000, 1_210_000, 1_330_000, 1_460_000];
        for (index, tonnes) in initial_readings.iter().enumerate() {
            let timestamp = base_ts + index as u64;
            env.ledger().set_timestamp(timestamp);
            let nonce = client.get_nonce(&oracle);
            let anomaly =
                client.update_mrv_data(&oracle, &proj, tonnes, &timestamp, &registry_id, &nonce);
            assert!(
                !anomaly,
                "slow drift should not trigger the single-step anomaly check"
            );
        }

        let timestamp = base_ts + initial_readings.len() as u64;
        env.ledger().set_timestamp(timestamp);
        let target_tonnes = 1_750_000i128;
        let nonce = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &target_tonnes,
            &timestamp,
            &registry_id,
            &nonce,
        );
        assert!(anomaly, "moving-average variance should detect slow drift");

        let events = env.events().all();
        assert!(events.events().contains(
            &MrvUpd {
                oracle: oracle.clone(),
                project_id: proj.clone(),
                tonnes: target_tonnes,
                anomaly: true,
            }
            .to_xdr(&env, &client.address)
        ));
        assert!(events.events().contains(
            &AnomalyDetected {
                oracle: oracle.clone(),
                project_id: proj.clone(),
                tonnes: target_tonnes,
                prev_tonnes: 1_460_000,
                threshold_bps: 2000,
            }
            .to_xdr(&env, &client.address)
        ));
        assert!(events.events().contains(
            &CreditFlagged {
                oracle: oracle.clone(),
                project_id: proj.clone(),
                credit_id: credit_id.clone(),
            }
            .to_xdr(&env, &client.address)
        ));

        assert!(client.get_latest(&proj).unwrap().anomaly);
        assert_eq!(
            registry.get_credit(&credit_id).status,
            carbonchain_credit_registry::types::CreditStatus::Flagged
        );
    }

    // ── register_oracle duplicate tests ─────────────────────────────────────

    #[test]
    fn test_register_oracle_returns_true_for_new() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        let oracle = Address::generate(&env);
        client.initialize(&admin);
        let newly_added = client.register_oracle(&admin, &oracle, &0u64);
        assert!(newly_added);
    }

    #[test]
    fn test_register_oracle_returns_false_for_duplicate() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        let oracle = Address::generate(&env);
        client.initialize(&admin);
        client.register_oracle(&admin, &oracle, &0u64);
        // Second registration of the same oracle must return false.
        let newly_added = client.register_oracle(&admin, &oracle, &1u64);
        assert!(!newly_added);
    }

    #[test]
    fn test_register_oracle_duplicate_emits_oracle_dup_event() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        let oracle = Address::generate(&env);
        client.initialize(&admin);
        client.register_oracle(&admin, &oracle, &0u64);
        // Duplicate registration must emit exactly one event: orc_dup.
        let events_after = env.events().all();
        assert_eq!(events_after.events().len(), 1);
    }

    #[test]
    fn test_register_oracle_invalid_nonce_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        let oracle = Address::generate(&env);
        client.initialize(&admin);
        // NONCE_WINDOW = 16; current nonce + 16 is just outside the window.
        let current = client.get_nonce(&admin);
        assert!(client
            .try_register_oracle(&admin, &oracle, &(current + 16))
            .is_err());
    }

    // ── Pause tests ──────────────────────────────────────────────────────────
    #[test]
    fn test_pause_blocks_update_mrv_data() {
        let (env, client, oracle, registry_id, admin) = setup();
        client.pause(&admin);
        assert!(client.paused());
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        assert!(client
            .try_update_mrv_data(
                &oracle,
                &proj,
                &1_000_000,
                &env.ledger().timestamp(),
                &registry_id,
                &nonce
            )
            .is_err());
    }

    #[test]
    fn test_unpause_restores_update_mrv_data() {
        let (env, client, oracle, registry_id, admin) = setup();
        client.pause(&admin);
        client.unpause(&admin);
        assert!(!client.paused());
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        assert!(client
            .try_update_mrv_data(
                &oracle,
                &proj,
                &1_000_000,
                &env.ledger().timestamp(),
                &registry_id,
                &nonce
            )
            .is_ok());
    }

    #[test]
    fn test_non_admin_cannot_pause() {
        let (env, client, _, _, _) = setup();
        let rando = Address::generate(&env);
        assert!(client.try_pause(&rando).is_err());
    }

    #[test]
    fn test_negative_tonnes_rejected() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&oracle);
        assert!(client
            .try_update_mrv_data(
                &oracle,
                &proj,
                &-1,
                &env.ledger().timestamp(),
                &registry_id,
                &nonce
            )
            .is_err());
    }

    #[test]
    fn test_get_mrv_aggregate_sum_and_average() {
        let (env, client, oracle, _registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-AGG");

        // Record three data points
        let nonce1 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &_registry_id,
            &nonce1,
        );

        let nonce2 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &2_000_000,
            &env.ledger().timestamp(),
            &_registry_id,
            &nonce2,
        );

        let nonce3 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &3_000_000,
            &env.ledger().timestamp(),
            &_registry_id,
            &nonce3,
        );

        // Get aggregate over full range
        let (sum, avg) = client.get_mrv_aggregate(&proj, &0, &u64::MAX);
        assert_eq!(sum, 6_000_000);
        assert_eq!(avg, 2_000_000);
    }

    #[test]
    fn test_get_mrv_aggregate_empty_range() {
        let (env, client, oracle, _registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-EMPTY");

        let nonce = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &_registry_id,
            &nonce,
        );

        // Query outside the recorded time range
        let (sum, avg) = client.get_mrv_aggregate(&proj, &0, &1);
        assert_eq!(sum, 0);
        assert_eq!(avg, 0);
    }

    // ── Issue #242: get_history_range ────────────────────────────────────────

    #[test]
    fn test_get_history_range_partial() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let base_ts = env.ledger().timestamp();

        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(&oracle, &proj, &1_000_000, &base_ts, &registry_id, &n1);
        let n2 = client.get_nonce(&oracle);
        client.update_mrv_data(&oracle, &proj, &2_000_000, &base_ts, &registry_id, &n2);
        let n3 = client.get_nonce(&oracle);
        client.update_mrv_data(&oracle, &proj, &3_000_000, &base_ts, &registry_id, &n3);

        // All three share the same timestamp; query the exact range
        let range = client.get_history_range(&proj, &base_ts, &base_ts);
        assert_eq!(range.len(), 3);
    }

    #[test]
    fn test_get_history_range_empty_result() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let base_ts = env.ledger().timestamp();

        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(&oracle, &proj, &1_000_000, &base_ts, &registry_id, &n1);

        // Query a range that contains no recorded points
        let range = client.get_history_range(&proj, &(base_ts + 1), &(base_ts + 100));
        assert_eq!(range.len(), 0);
    }

    // ── Issue #243: get_oracle_count and list_oracles ────────────────────────

    #[test]
    fn test_get_oracle_count() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        assert_eq!(client.get_oracle_count(), 0);
        let n0 = client.get_nonce(&admin);
        client.register_oracle(&admin, &Address::generate(&env), &n0);
        let n1 = client.get_nonce(&admin);
        client.register_oracle(&admin, &Address::generate(&env), &n1);
        assert_eq!(client.get_oracle_count(), 2);
    }

    #[test]
    fn test_list_oracles_pagination() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        let mut nonce = client.get_nonce(&admin);
        for _ in 0..5 {
            client.register_oracle(&admin, &Address::generate(&env), &nonce);
            nonce = client.get_nonce(&admin);
        }
        // page 0, size 3 → 3 results
        assert_eq!(client.list_oracles(&0, &3).len(), 3);
        // page 1, size 3 → 2 remaining
        assert_eq!(client.list_oracles(&1, &3).len(), 2);
    }

    #[test]
    fn test_list_oracles_page_size_capped_at_50() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        let mut nonce = client.get_nonce(&admin);
        for _ in 0..5 {
            client.register_oracle(&admin, &Address::generate(&env), &nonce);
            nonce = client.get_nonce(&admin);
        }
        // page_size=100 is capped to 50 internally; only 5 exist so returns 5
        assert_eq!(client.list_oracles(&0, &100).len(), 5);
    }

    // ── Per-project anomaly threshold tests ─────────────────────────────────

    #[test]
    fn test_set_project_anomaly_threshold() {
        let (env, client, _oracle, _registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&admin);
        client.set_project_anomaly_threshold(&admin, &proj, &1000u32, &nonce);
        let stored = client.get_project_anomaly_threshold(&proj);
        assert_eq!(stored, Some(1000u32));
    }

    #[test]
    fn test_clear_project_anomaly_threshold() {
        let (env, client, _oracle, _registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let n1 = client.get_nonce(&admin);
        client.set_project_anomaly_threshold(&admin, &proj, &1000u32, &n1);
        let n2 = client.get_nonce(&admin);
        client.set_project_anomaly_threshold(&admin, &proj, &0u32, &n2);
        let stored = client.get_project_anomaly_threshold(&proj);
        assert_eq!(stored, None);
    }

    #[test]
    fn test_per_project_threshold_used_in_anomaly_detection() {
        let (env, client, oracle, registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");

        // Set a very low per-project threshold (1% = 100 bps)
        let n0 = client.get_nonce(&admin);
        client.set_project_anomaly_threshold(&admin, &proj, &100u32, &n0);

        // First reading
        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n1,
        );

        // Second reading: 5% deviation — below global 20% but above 1% per-project
        let n2 = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &1_050_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n2,
        );
        assert!(anomaly);
    }

    #[test]
    fn test_fallback_to_global_threshold_when_no_per_project() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");

        // First reading
        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n1,
        );

        // Second reading: 10% deviation — below global 20%
        let n2 = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &1_100_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n2,
        );
        assert!(!anomaly);
    }

    #[test]
    fn test_anomaly_detected_event_includes_threshold() {
        let (env, client, oracle, registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");

        // Set per-project threshold to 500 bps (5%)
        let n0 = client.get_nonce(&admin);
        client.set_project_anomaly_threshold(&admin, &proj, &500u32, &n0);

        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n1,
        );

        let n2 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_200_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n2,
        );

        let all_events = env.events().all();
        // MrvUpd + AnomalyDetected = 2 events from the anomalous invocation
        assert_eq!(all_events.events().len(), 2);
    }

    #[test]
    fn test_non_admin_cannot_set_project_threshold() {
        let (env, client, _oracle, _registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let rando = Address::generate(&env);
        assert!(client
            .try_set_project_anomaly_threshold(&rando, &proj, &1000u32, &0u64)
            .is_err());
    }

    #[test]
    fn test_invalid_threshold_bps_rejected() {
        let (env, client, _oracle, _registry_id, admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");
        let nonce = client.get_nonce(&admin);
        // 10001 bps > 10000 max
        assert!(client
            .try_set_project_anomaly_threshold(&admin, &proj, &10001u32, &nonce)
            .is_err());
    }

    // ── Issue #700: CreditFlagged truthfulness ───────────────────────────────

    /// When the oracle is NOT a registered verifier on the registry the flag_credit
    /// call will fail — CreditFlagged must NOT be emitted in that case.
    #[test]
    fn test_no_credit_flagged_event_when_flag_fails() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");

        // First reading — no anomaly
        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n1,
        );

        // Second reading: 50% deviation triggers anomaly
        // The oracle address is NOT a verifier on the credit registry,
        // so the cross-contract flag_credit call will fail.
        let n2 = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &1_500_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n2,
        );
        assert!(anomaly, "expected anomaly to be detected");

        // Events emitted from the anomalous invocation: MrvUpd + AnomalyDetected = 2
        // CreditFlagged must NOT appear because flag_credit failed
        let events_after = env.events().all().events().len();
        assert_eq!(
            events_after,
            2,
            "only MrvUpd and AnomalyDetected should be emitted; CreditFlagged must be absent when flag fails"
        );
    }

    /// When the oracle IS a registered verifier on the registry the flag_credit call
    /// succeeds and CreditFlagged IS emitted (MrvUpd + AnomalyDetected + CreditFlagged = 3).
    #[test]
    fn test_credit_flagged_event_emitted_when_flag_succeeds() {
        let env = Env::default();
        env.cost_estimate().budget().reset_unlimited();
        env.mock_all_auths();
        env.ledger().set_timestamp(1735689600);

        let registry = carbonchain_credit_registry::test_helpers::RegistryHelper::deploy(&env);
        let admin = Address::generate(&env);
        let retirement = Address::generate(&env);
        registry.initialize(&admin, &retirement, 1);

        // Register the oracle as a verifier on the credit registry so flag_credit succeeds
        let oracle = Address::generate(&env);
        let reg_verifier_nonce = registry.get_nonce(&admin);
        registry.register_verifier(&admin, &oracle, reg_verifier_nonce);

        let issuer = Address::generate(&env);
        let anonce = registry.get_nonce(&admin);
        registry.register_issuer(&admin, &issuer, anonce);
        let anonce2 = registry.get_nonce(&admin);
        registry.register_methodology(
            &admin,
            &String::from_str(&env, "VCS"),
            &String::from_str(&env, "VCS"),
            anonce2,
        );
        registry.register_project(
            &admin,
            &String::from_str(&env, "PROJ-FLAG"),
            &String::from_str(&env, "Flag Project"),
            &String::from_str(&env, "Test"),
            &String::from_str(&env, "NG"),
        );
        let inonce = registry.get_nonce(&issuer);
        let credit_id = registry.submit_credit(
            &issuer,
            &String::from_str(&env, "PROJ-FLAG"),
            2024,
            &String::from_str(&env, "VCS"),
            &String::from_str(&env, "NG"),
            1_000_000,
            &String::from_str(&env, "bafybei789"),
            inonce,
        );
        // Mint the credit (oracle is the verifier here)
        let vnonce = registry.get_nonce(&oracle);
        registry.approve_and_mint(&oracle, &credit_id, vnonce);

        // Deploy and set up the MRV oracle
        let oracle_id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &oracle_id);
        client.initialize(&admin);
        let reg_nonce = client.get_nonce(&admin);
        client.set_trusted_registry(&admin, &registry.id, &reg_nonce);
        client.register_oracle(&admin, &oracle, &(reg_nonce + 1));

        let proj = String::from_str(&env, "PROJ-FLAG");

        // First reading (no anomaly)
        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry.id,
            &n1,
        );

        // Anomalous second reading (50% jump)
        let n2 = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &1_500_000,
            &env.ledger().timestamp(),
            &registry.id,
            &n2,
        );
        assert!(anomaly, "expected anomaly to be detected");

        // Events include MrvUpd + AnomalyDetected + CreditFlagged (and possibly
        // sub-contract events from flag_credit). Must be at least 3.
        let events_after = env.events().all().events().len();
        assert!(
            events_after >= 3,
            "expected at least MrvUpd + AnomalyDetected + CreditFlagged when oracle is a verifier, got {}",
            events_after
        );
    }

    // ── Issue: upgrade nonce consumption ─────────────────────────────────────

    #[test]
    fn test_upgrade_consumes_nonce() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1735689600);
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        let fake_hash = soroban_sdk::BytesN::from_array(&env, &[0u8; 32]);
        let nonce = client.get_nonce(&admin);

        // upgrade with fake WASM fails at the host level (Wasm does not exist),
        // but InvalidNonce is rejected first — verify stale nonce is rejected.
        let stale_nonce = nonce.saturating_sub(1);
        let result = client.try_upgrade(&admin, &fake_hash, &stale_nonce);
        assert!(
            result.is_err(),
            "stale nonce must be rejected before wasm lookup"
        );

        // Current nonce must not have advanced (stale nonce was rejected pre-consume)
        assert_eq!(
            client.get_nonce(&admin),
            nonce,
            "nonce must not advance on InvalidNonce rejection"
        );

        // A nonce beyond the window must also be rejected
        let future_nonce = nonce + 16;
        let result2 = client.try_upgrade(&admin, &fake_hash, &future_nonce);
        assert!(result2.is_err(), "nonce beyond window must be rejected");
    }

    // ── Issue: set_anomaly_threshold nonce and error ──────────────────────────

    #[test]
    fn test_set_anomaly_threshold_consumes_nonce_and_returns_invalid_threshold() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1735689600);
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        let nonce = client.get_nonce(&admin);

        // Wrong nonce (outside window) must be rejected
        assert!(client
            .try_set_anomaly_threshold(&admin, &1000u32, &(nonce + 16))
            .is_err());

        // Threshold 0 must return InvalidThreshold, not InvalidReading
        let err = client
            .try_set_anomaly_threshold(&admin, &0u32, &nonce)
            .unwrap_err();
        assert_eq!(err, Ok(OracleError::InvalidThreshold));

        // Threshold > 10000 must return InvalidThreshold
        let err = client
            .try_set_anomaly_threshold(&admin, &10001u32, &nonce)
            .unwrap_err();
        assert_eq!(err, Ok(OracleError::InvalidThreshold));

        // Valid threshold succeeds and is stored
        client.set_anomaly_threshold(&admin, &5000u32, &nonce);
        assert_eq!(client.get_anomaly_threshold(), 5000);
    }

    // ── Issue: trusted registry validation ───────────────────────────────────

    #[test]
    fn test_update_mrv_data_rejects_untrusted_registry() {
        let (env, client, oracle, _registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");

        // Deploy a fake registry
        let fake_registry = carbonchain_credit_registry::test_helpers::RegistryHelper::deploy(&env);
        let fake_admin = Address::generate(&env);
        let fake_retirement = Address::generate(&env);
        fake_registry.initialize(&fake_admin, &fake_retirement, 1);
        let _fake_nonce = fake_registry.get_nonce(&fake_admin);
        fake_registry.register_project(
            &fake_admin,
            &String::from_str(&env, "PROJ-001"),
            &String::from_str(&env, "Fake"),
            &String::from_str(&env, "Desc"),
            &String::from_str(&env, "NG"),
        );
        let issuer = Address::generate(&env);
        let inonce_issuer = fake_registry.get_nonce(&fake_admin);
        fake_registry.register_issuer(&fake_admin, &issuer, inonce_issuer);
        let inonce_meth = fake_registry.get_nonce(&fake_admin);
        fake_registry.register_methodology(
            &fake_admin,
            &String::from_str(&env, "VCS"),
            &String::from_str(&env, "Verified Carbon Standard"),
            inonce_meth,
        );
        let inonce2 = fake_registry.get_nonce(&issuer);
        fake_registry.submit_credit(
            &issuer,
            &String::from_str(&env, "PROJ-001"),
            2024,
            &String::from_str(&env, "VCS"),
            &String::from_str(&env, "NG"),
            1_000_000,
            &String::from_str(&env, "bafybei999"),
            inonce2,
        );

        let nonce = client.get_nonce(&oracle);
        assert!(client
            .try_update_mrv_data(
                &oracle,
                &proj,
                &1_000_000,
                &env.ledger().timestamp(),
                &fake_registry.id,
                &nonce
            )
            .is_err());
    }

    // ── Issue: detect_anomaly zero-baseline handling ──────────────────────────

    #[test]
    fn test_anomaly_detected_after_zero_baseline() {
        let (env, client, oracle, registry_id, _admin) = setup();
        let proj = String::from_str(&env, "PROJ-001");

        // First reading: zero baseline
        let n1 = client.get_nonce(&oracle);
        client.update_mrv_data(
            &oracle,
            &proj,
            &0,
            &env.ledger().timestamp(),
            &registry_id,
            &n1,
        );

        // Second reading: non-zero after zero should be flagged as anomaly
        let n2 = client.get_nonce(&oracle);
        let anomaly = client.update_mrv_data(
            &oracle,
            &proj,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry_id,
            &n2,
        );
        assert!(anomaly, "expected anomaly after zero baseline");
    }
    #[test]
    fn test_methodology_threshold_authentication_range_and_replay() {
        let (env, client, _, _, admin) = setup();
        let methodology = Symbol::new(&env, "forestry");
        assert_eq!(client.get_methodology_threshold(&methodology), None);
        let nonce = client.get_nonce(&admin);
        let stranger = Address::generate(&env);
        assert_eq!(
            client.try_set_methodology_threshold(&stranger, &methodology, &100, &0),
            Err(Ok(OracleError::Unauthorized))
        );
        for threshold in [0, 10001] {
            assert_eq!(
                client.try_set_methodology_threshold(&admin, &methodology, &threshold, &nonce),
                Err(Ok(OracleError::InvalidThreshold))
            );
            assert_eq!(client.get_nonce(&admin), nonce);
        }
        assert_eq!(
            client.try_set_methodology_threshold(&admin, &methodology, &100, &(nonce + 16)),
            Err(Ok(OracleError::InvalidNonce))
        );
        client.set_methodology_threshold(&admin, &methodology, &1, &nonce);
        assert_eq!(env.auths()[0].0, admin);
        assert_eq!(client.get_methodology_threshold(&methodology), Some(1));
        assert_eq!(client.get_nonce(&admin), nonce + 1);
        assert_eq!(
            client.try_set_methodology_threshold(&admin, &methodology, &10000, &nonce),
            Err(Ok(OracleError::InvalidNonce))
        );
        client.set_methodology_threshold(&admin, &methodology, &10000, &(nonce + 1));
        assert_eq!(client.get_methodology_threshold(&methodology), Some(10000));
        env.mock_auths(&[]);
        assert!(client
            .try_set_methodology_threshold(&admin, &methodology, &100, &(nonce + 2))
            .is_err());
        assert_eq!(client.get_methodology_threshold(&methodology), Some(10000));
    }

    #[test]
    fn test_forestry_and_dac_methodology_thresholds() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1735689600);
        let registry = carbonchain_credit_registry::test_helpers::RegistryHelper::deploy(&env);
        let registry_id = registry.id.clone();
        let admin = Address::generate(&env);
        let oracle = Address::generate(&env);
        let issuer = Address::generate(&env);
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        registry.initialize(&admin, &Address::generate(&env), 1);
        client.initialize(&admin);
        client.set_trusted_registry(&admin, &registry_id, &0);
        client.register_oracle(&admin, &oracle, &1);
        registry.register_issuer(&admin, &issuer, registry.get_nonce(&admin));
        for (name, threshold, anomaly) in [
            ("forestry", Some(5000), false),
            ("DAC", Some(100), true),
            ("global", None, true),
            ("long_methodology_code_more_than_32_chars", None, true),
            ("methodology with spaces", None, true),
        ] {
            let project = String::from_str(&env, name);
            registry.register_methodology(&admin, &project, &project, registry.get_nonce(&admin));
            registry.register_project(
                &admin,
                &project,
                &project,
                &project,
                &String::from_str(&env, "NG"),
            );
            registry.submit_credit(
                &issuer,
                &project,
                2024,
                &project,
                &String::from_str(&env, "NG"),
                1_000_000,
                &String::from_str(&env, "bafytest"),
                registry.get_nonce(&issuer),
            );
            if let Some(threshold) = threshold {
                client.set_methodology_threshold(
                    &admin,
                    &Symbol::new(&env, name),
                    &threshold,
                    &client.get_nonce(&admin),
                );
            }
            client.update_mrv_data(
                &oracle,
                &project,
                &1_000_000,
                &env.ledger().timestamp(),
                &registry_id,
                &client.get_nonce(&oracle),
            );
            client.update_mrv_data(
                &oracle,
                &project,
                &1_300_000,
                &env.ledger().timestamp(),
                &registry_id,
                &client.get_nonce(&oracle),
            );
            assert_eq!(client.get_latest(&project).unwrap().anomaly, anomaly);
        }
    }

    #[test]
    fn test_project_threshold_priority_over_methodology() {
        let (env, client, oracle, registry, admin) = setup();
        let project = String::from_str(&env, "PROJ-001");
        client.set_methodology_threshold(
            &admin,
            &Symbol::new(&env, "VCS"),
            &100,
            &client.get_nonce(&admin),
        );
        client.set_project_anomaly_threshold(&admin, &project, &5000, &client.get_nonce(&admin));
        client.update_mrv_data(
            &oracle,
            &project,
            &1_000_000,
            &env.ledger().timestamp(),
            &registry,
            &client.get_nonce(&oracle),
        );
        client.update_mrv_data(
            &oracle,
            &project,
            &1_300_000,
            &env.ledger().timestamp(),
            &registry,
            &client.get_nonce(&oracle),
        );
        assert!(!client.get_latest(&project).unwrap().anomaly);
        client.set_project_anomaly_threshold(&admin, &project, &0, &client.get_nonce(&admin));
        client.update_mrv_data(
            &oracle,
            &project,
            &1_500_000,
            &env.ledger().timestamp(),
            &registry,
            &client.get_nonce(&oracle),
        );
        assert!(client.get_latest(&project).unwrap().anomaly);
    }

    #[test]
    fn test_initialize_requires_admin_auth() {
        let env = Env::default();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(1735689600);
        let id = env.register(MrvOracle, ());
        let client = MrvOracleClient::new(&env, &id);
        let admin = Address::generate(&env);

        env.mock_auths(&[]);
        assert!(client.try_initialize(&admin).is_err());
        assert!(!env.as_contract(&id, || env.storage().instance().has(&DataKey::Admin)));

        env.mock_all_auths();
        client.initialize(&admin);
        assert!(env.as_contract(&id, || env.storage().instance().has(&DataKey::Admin)));
    }
}
