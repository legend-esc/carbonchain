use soroban_sdk::contracterror;

/// Stable error codes for the CarbonChain credit registry contract.
///
/// All error codes (100–136) are defined here in the credit registry.
/// The retirement contract (errors 200–210) and marketplace contract
/// (errors 300–322) define their own separate error enums.
///
/// Codes are intentionally stable — do not renumber existing variants.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum CarbonChainError {
    NotInitialized = 100,
    AlreadyInitialized = 101,
    Unauthorized = 102,
    InvalidMetadata = 103,
    CreditNotFound = 104,
    InvalidStatusTransition = 105,
    VerifierAlreadyExists = 106,
    VerifierNotFound = 107,
    /// Returned when account has insufficient token balance.
    InsufficientBalance = 108,
    Overflow = 109,
    InvalidTonnes = 110,
    /// Returned when the supplied admin address is not the stored admin.
    InvalidAdmin = 111,
    ContractPaused = 112,
    IssuerNotAllowed = 113,
    /// Returned when registering a methodology that already exists or is malformed.
    InvalidMethodology = 114,
    InvalidNonce = 115,
    NoPendingAdmin = 116,
    InvalidSplit = 117,
    InvalidDisputeStatus = 118,
    /// Returned when trying to remove a verifier who still has Pending credits.
    VerifierHasPendingCredits = 119,
    ProjectNotFound = 120,
    DuplicateCredit = 121,
    ProjectAlreadyExists = 122,
    SessionNotFound = 123,
    /// Returned when `required_approvals` is set to zero or exceeds the verifier count.
    InvalidApprovalThreshold = 124,
    /// Returned when a verifier tries to approve a credit they already approved.
    AlreadyApproved = 125,
    /// Returned when no retirement contract has been registered.
    NoRetirementContract = 126,
    /// Returned when a verifier's locked stake is below the required minimum.
    InsufficientStake = 127,
    /// Returned when a stake deposit/slash amount is zero or negative.
    InvalidStakeAmount = 128,
    /// Returned when there is no pending unbonding request for a verifier.
    NoUnbondingRequest = 129,
    /// Returned when withdrawing stake before the 30-day unbonding period has elapsed.
    UnbondingNotReady = 130,
    /// Returned when the supplied token_id does not match the admin-configured
    /// approved stake token or the token previously deposited by this verifier.
    InvalidStakeToken = 131,
    /// Returned when the token transfer (transfer or transfer_from) fails during
    /// deposit_stake or withdraw_stake (try_invoke_contract returned an error).
    StakeTransferFailed = 132,
    /// Query input exceeds the supported batch size.
    InvalidInput = 133,
    /// Returned when a credit's vintage year exceeds the configured maximum calendar-year age.
    VintageExpired = 134,
    /// Returned when a migration would move storage back to an older schema version.
    DowngradeNotAllowed = 135,
    /// Returned when no migration step exists for the requested target version.
    UnknownMigrationVersion = 136,
}
