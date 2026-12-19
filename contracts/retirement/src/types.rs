use soroban_sdk::{contracttype, Address, BytesN, String, Vec};

/// Minimum TTL in ledgers (~1 year at 5s/ledger).
pub const MIN_TTL: u32 = 6_307_200;
/// Threshold below which TTL is extended (half of MIN_TTL).
pub const TTL_THRESHOLD: u32 = MIN_TTL / 2;

/// Cross-contract type stubs for the credit registry's types.
/// These must match `carbonchain_credit_registry::types` exactly so that
/// `env.invoke_contract` can deserialize the return value.
#[derive(Clone, Copy, Debug, PartialEq)]
#[contracttype]
pub enum CreditStatus {
    Pending = 0,
    Active = 1,
    Retired = 2,
    Flagged = 3,
    Disputed = 4,
    Expired = 5,
}

#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct CreditMetadata {
    pub project_id: String,
    pub issuer: Address,
    pub owner: Address,
    pub vintage_year: u32,
    pub methodology: String,
    pub geography: String,
    pub tonnes: i128,
    pub ipfs_hash: String,
    pub status: CreditStatus,
    pub issued_at: u64,
    pub developer_address: Option<Address>,
    pub developer_royalty_bps: u32,
}

#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct RetirementRecord {
    pub credit_id: BytesN<32>,
    pub buyer: Address,
    /// Carbon volume retired in scaled units. 1 tonne = 1_000_000 units.
    pub tonnes_retired: i128,
    pub reason: String,
    /// Optional legal beneficiary, up to 128 Unicode characters.
    pub beneficiary: Option<String>,
    pub retired_at: u64,
    /// Issue #544 — IPFS hash of the off-chain retirement certificate PDF.
    /// Empty string for legacy retirements that pre-date this field.
    /// Set after retirement via `set_certificate_hash`.
    pub certificate_ipfs_hash: String,
    /// Issue #589 — vintage year of the credit (e.g. 2024). Populated from
    /// credit metadata at retirement time to enable complete provenance on
    /// the certificate without a secondary registry lookup.
    pub vintage_year: u32,
    /// Issue #1277 — SHA256 fingerprint of retirement data for on-chain verification
    pub certificate_fingerprint: Option<BytesN<32>>,
}

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Retirement(BytesN<32>),
    AccountRetirements(Address),
    Admin,
    Paused,
    Nonce(Address),
    /// Per-address sliding-window nonce bitmap for replay protection (#899).
    NonceBitmap(Address),
    PendingAdmin,
    Registry,
    Version,
    /// IPFS hash of the off-chain retirement certificate PDF.
    /// Set after retirement via `set_certificate_hash`.
    CertificateHash(BytesN<32>),
    /// Issue #1288: Soulbound Token (SBT) badges - non-transferable proof of retirement
    /// Maps Address -> Vec<BytesN<32>> (retirement IDs for which badges were minted)
    SBTBadges(Address),
    /// Legacy unbounded global index retained for one-time migration of data
    /// written before pagination. New writes use `AllRetirementsPage` and
    /// `TotalRetirements` instead.
    AllRetirements,
    /// Persistent page of global retirement IDs (50 entries per page).
    AllRetirementsPage(u32),
    /// Total number of entries in the paged global retirement index.
    TotalRetirements,
}

/// A single failed retirement entry within a partial-success batch.
#[derive(Clone, Debug)]
#[contracttype]
pub struct BatchRetireFailure {
    /// The credit ID that could not be retired.
    pub credit_id: BytesN<32>,
    /// The error code that caused the failure.
    pub error_code: u32,
}

/// Result returned by `batch_retire` in partial-success mode.
///
/// Successful credits are retired and their retirement IDs are in `succeeded`.
/// Invalid credits are skipped and their IDs (plus error codes) are in `failed`.
/// An empty `succeeded` list is never returned — the call fails with `InvalidInput`
/// if no credits in the batch are valid.
#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct BatchRetireResult {
    /// Retirement IDs for credits that were successfully retired.
    pub succeeded: Vec<BytesN<32>>,
    /// Credits that could not be retired, with the reason code.
    pub failed: Vec<BatchRetireFailure>,
}
