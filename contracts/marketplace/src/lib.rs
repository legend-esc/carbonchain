#![no_std]
#![allow(clippy::too_many_arguments)]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    Error as SorobanError, IntoVal, Map, String, Symbol, TryFromVal, Val, Vec,
};

// ── TTL constants ─────────────────────────────────────────────────────────────
/// Minimum TTL in ledgers (~1 year at 5s/ledger).
const MIN_TTL: u32 = 6_307_200;
/// Threshold below which TTL is extended.
const TTL_THRESHOLD: u32 = MIN_TTL / 2;
/// Maximum platform fee: 10 percent.
pub const MAX_FEE_BPS: u32 = 1_000;
/// Maximum offer cancellation lockup, expressed in ledgers (~1 year at 5s/ledger).
pub const MAX_LOCKUP_LEDGERS: u64 = MIN_TTL as u64;

/// Cross-contract type stubs for the credit registry's types.
/// Must match `carbonchain_credit_registry::types` for invoke_contract deserialization.
#[derive(Clone, Copy, Debug, PartialEq)]
#[contracttype]
enum CreditStatus {
    Pending = 0,
    Active = 1,
    Retired = 2,
    Flagged = 3,
    Disputed = 4,
    Expired = 5,
}

#[derive(Clone, Debug, PartialEq)]
#[contracttype]
struct CreditMetadata {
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

// ── Types ────────────────────────────────────────────────────────────────────

/// Represents the payment asset for a marketplace offer.
///
/// - `Native` — XLM (Stellar's native asset). No contract address needed.
/// - `Asset(Address)` — Any Stellar Asset Contract (SAC) token, e.g. USDC, EURC,
///   or a custom token. The `Address` is the deployed SAC contract address.
///
/// Backward compatibility: existing offers that were created before this change
/// use the `price_xlm` field and are treated as `AssetType::Native` by the
/// `accept_offer` function. New offers set `price_asset` to declare their asset.
#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub enum AssetType {
    /// XLM native asset — no SAC contract required.
    Native,
    /// Any Stellar Asset Contract token (USDC, EURC, custom).
    Asset(Address),
}

#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct Offer {
    pub seller: Address,
    pub credit_id: BytesN<32>,
    /// Price in stroops (XLM) — kept for backward compatibility with existing
    /// on-chain offers. New offers should use `price_amount` + `price_asset`.
    ///
    /// When `price_asset` is `AssetType::Native` this field is the authoritative
    /// price. When `price_asset` is `AssetType::Asset(_)` this field is `0` and
    /// `price_amount` holds the token amount.
    pub price_xlm: i128,
    /// Price in the asset's base unit (stroops for XLM, or token decimals for SAC).
    /// This is the canonical price field for new multi-asset offers.
    pub price_amount: i128,
    /// The payment asset. Defaults to `AssetType::Native` (XLM) for offers that
    /// only set `price_xlm` (backward compatibility).
    pub price_asset: AssetType,
    /// Carbon volume available in scaled units. 1 tonne = 1_000_000 units.
    pub tonnes: i128,
    pub active: bool,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    /// Minimum order volume in scaled units. None permits any valid quantity.
    pub min_purchase_tonnes: Option<i128>,
    /// Issue #1286: Lockup timestamp (in ledgers) during which cancellation is blocked
    /// Prevents front-running cancellations during grace period
    pub lockup_until: Option<u64>,
}

/// Dutch auction with decreasing price over time
#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct DutchAuction {
    pub listing_id: u64,
    pub seller: Address,
    pub credit_id: BytesN<32>,
    pub start_price: i128,
    pub reserve_price: i128,
    pub start_time: u64,
    pub duration_seconds: u64,
    pub is_exponential: bool,
}

/// Aggregate marketplace statistics returned by `get_marketplace_stats`.
#[derive(Clone, Debug, PartialEq)]
#[contracttype]
pub struct MarketplaceStats {
    /// Total number of offers ever created (including closed/cancelled).
    pub total_offers: u64,
    /// Number of currently active (open, non-expired) offers.
    pub active_offers: u64,
    /// Cumulative XLM volume (in stroops) across all completed buy_offer calls.
    pub total_volume_xlm: i128,
    /// Cumulative token volume per token address for SAC-token-based offers.
    pub total_volume_tokens: Map<Address, i128>,
}

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Offer(u64),
    OfferCount,
    SellerOffers(Address),
    Admin,
    Paused,
    EscrowedAmount(u64),
    Nonce(Address),
    /// Per-address sliding-window nonce bitmap for replay protection (#899).
    NonceBitmap(Address),
    MinPrice,
    ActiveOffers,
    /// Trusted credit-registry contract address stored at initialisation (#692).
    TrustedRegistry,
    /// Allowed payment-token contract address stored at initialisation (#691).
    AllowedToken,
    /// Reverse index: credit_id → offer_id for O(1) lookup by credit (#1089).
    CreditOffer(BytesN<32>),
    /// Contract schema version (#1095).
    Version,
    /// Admin-approved SAC token addresses (#1096).
    AllowedTokens,
    /// Cumulative XLM volume across all bought offers (#1091).
    TotalVolumeXLM,
    /// Per-token cumulative volume (#1091).
    TotalVolumeTokens,
    /// Count of currently active offers (#1091).
    ActiveOffersCount,
    /// Platform fee in basis points, defaulting to zero.
    FeeBps,
    /// Treasury receiving fees in the offer payment asset.
    FeeRecipient,
    /// Cursor position for sweep_expired_offers pagination.
    SweepCursor,
    /// Marks an expired offer whose escrow return failed; seller can reclaim later.
    ReclaimableEscrow(u64),
    /// Dedicated storage for Dutch auction listings.
    Auction(u64),
    /// Candidate waiting to accept the admin role.
    PendingAdmin,
}

/// Stable error codes for the CarbonChain marketplace contract.
///
/// All codes are in the 300–324 range — reserved exclusively for the
/// marketplace. Codes 100–130 belong to `credit_registry`; 200–209 to
/// `retirement`; 400–409 to `mrv_oracle`.
///
/// Codes are intentionally stable — do not renumber existing variants.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum MarketplaceError {
    /// No offer exists for the given offer ID.
    OfferNotFound = 300,
    /// Caller is not authorised to perform the operation.
    Unauthorized = 301,
    /// Price is zero, negative, or below the configured minimum.
    InvalidPrice = 302,
    /// Tonnes is zero, negative, or not a multiple of 100_000.
    InvalidTonnes = 303,
    /// Offer has already been cancelled or filled.
    AlreadyClosed = 304,
    /// The listed credit is not in Active status.
    CreditNotActive = 305,
    /// Contract has not been initialised.
    NotInitialized = 306,
    /// All state-mutating operations are paused.
    ContractPaused = 307,
    /// Nonce does not match the caller's current nonce.
    InvalidNonce = 308,
    /// Offer has passed its expiry timestamp.
    OfferExpired = 309,
    /// Integer overflow detected.
    Overflow = 310,
    /// Contract has already been initialised.
    AlreadyInitialized = 311,
    /// Buyer does not hold enough of the payment asset to cover the offer price.
    InsufficientFunds = 312,
    /// Escrow transfer succeeded but the offer record failed to persist;
    /// the credit was returned to the seller to avoid a stuck escrow.
    EscrowFailed = 313,
    /// No credit exists for the given credit ID in the registry.
    CreditNotFound = 314,
    /// The registry_id does not match the trusted credit registry.
    InvalidRegistry = 315,
    /// The token_id does not match the allowed payment token.
    InvalidToken = 316,
    /// The offer's `expires_at` is not strictly in the future.
    InvalidExpiry = 317,
    /// Fee exceeds the 1000 basis point cap or its recipient is missing.
    InvalidFee = 318,
    /// Issue #1286: Offer is locked during grace period - cancellation blocked
    OfferLocked = 319,
    /// Requested quantity is below the offer's minimum purchase quantity.
    BelowMinimumQuantity = 320,
    /// The offer ID does not correspond to any known offer.
    InvalidOfferId = 321,
    /// Cancellation lockup exceeds the maximum permitted duration.
    InvalidLockup = 322,
    /// No admin transfer has been proposed.
    NoPendingAdmin = 323,
    /// The supplied upgrade WASM hash is all-zero bytes.
    InvalidWasmHash = 324,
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
pub struct OfferNew {
    pub seller: Address,
    pub offer_id: u64,
}

#[contractevent]
#[derive(Clone)]
pub struct OfferCxl {
    pub seller: Address,
    pub offer_id: u64,
    pub escrowed: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct OfferExpired {
    pub caller: Address,
    pub offer_id: u64,
    pub seller: Address,
    pub reclaimable: bool,
}

#[contractevent]
#[derive(Clone)]
pub struct OfferUpdated {
    pub seller: Address,
    pub offer_id: u64,
    pub new_price_xlm: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct OfferFilled {
    pub buyer: Address,
    pub seller: Address,
    pub offer_id: u64,
    pub price_xlm: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct ContractUpgraded {
    pub admin: Address,
    pub new_version: u32,
}

#[contractevent]
#[derive(Clone)]
pub struct AuctionCreated {
    pub seller: Address,
    pub listing_id: u64,
    pub start_price: i128,
    pub reserve_price: i128,
    pub start_time: u64,
    pub duration_seconds: u64,
}

#[contractevent]
#[derive(Clone)]
pub struct AuctionFilled {
    pub buyer: Address,
    pub seller: Address,
    pub listing_id: u64,
    pub price: i128,
    pub fee: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct AdminTransferProposed {
    pub admin: Address,
    pub new_admin: Address,
}

#[contractevent]
#[derive(Clone)]
pub struct AdminTransferAccepted {
    pub old_admin: Address,
    pub new_admin: Address,
}

#[contractevent]
#[derive(Clone)]
pub struct AdminTransferCancelled {
    pub admin: Address,
}

// ── Contract ─────────────────────────────────────────────────────────────────

#[contract]
pub struct Marketplace;

fn get_nonce(env: &Env, addr: &Address) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::Nonce(addr.clone()))
        .unwrap_or(0u64)
}

/// #1095 — no-op migration stub. Called by `upgrade` before swapping WASM.
/// Future schema migrations go here as the contract evolves.
fn run_migrations(_env: &Env) {
    // No-op for v1 → v2 transition.
    // Add field back-fills or index rebuilds here in future versions.
}

fn extend_instance_ttl(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, MIN_TTL);
}

/// Nonce window size for replay-protection. Exposed at module level for tests.
pub const NONCE_WINDOW: u64 = 16;

#[allow(clippy::too_many_arguments)]
#[contractimpl]
impl Marketplace {
    // ── Admin / Pause ────────────────────────────────────────────────────────

    /// Initialise the marketplace. Must be called exactly once.
    ///
    /// `registry_id` — the trusted credit-registry contract address (#692).
    /// `token_id`    — the allowed payment-token contract address (#691).
    ///
    /// # Errors
    /// - [`MarketplaceError::AlreadyInitialized`] — contract has already been initialised.
    pub fn initialize(
        env: Env,
        admin: Address,
        min_price_per_tonne: i128,
        registry_id: Address,
        token_id: Address,
    ) -> Result<(), MarketplaceError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(MarketplaceError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::MinPrice, &min_price_per_tonne);
        // #692: persist trusted registry so callers cannot substitute a fake one
        env.storage()
            .instance()
            .set(&DataKey::TrustedRegistry, &registry_id);
        // #691: persist allowed payment token so buyers cannot substitute a fake one
        env.storage()
            .instance()
            .set(&DataKey::AllowedToken, &token_id);
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Pause all state-mutating operations. Only the admin may call this.
    ///
    /// # Errors
    /// - [`MarketplaceError::NotInitialized`] — contract has not been initialised.
    /// - [`MarketplaceError::Unauthorized`] — caller is not the admin.
    pub fn pause(env: Env, admin: Address) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Paused, &true);
        extend_instance_ttl(&env);
        Paused { admin }.publish(&env);
        Ok(())
    }

    /// Resume all state-mutating operations. Only the admin may call this.
    ///
    /// # Errors
    /// - [`MarketplaceError::NotInitialized`] — contract has not been initialised.
    /// - [`MarketplaceError::Unauthorized`] — caller is not the admin.
    pub fn unpause(env: Env, admin: Address) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Paused, &false);
        extend_instance_ttl(&env);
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

    /// Propose a new admin. The candidate must accept before admin rights move.
    pub fn propose_admin(
        env: Env,
        admin: Address,
        new_admin: Address,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);
        extend_instance_ttl(&env);
        AdminTransferProposed { admin, new_admin }.publish(&env);
        Ok(())
    }

    /// Complete an admin transfer proposed by the current admin.
    pub fn accept_admin(env: Env, new_admin: Address) -> Result<(), MarketplaceError> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .ok_or(MarketplaceError::NoPendingAdmin)?;
        if new_admin != pending {
            return Err(MarketplaceError::Unauthorized);
        }
        new_admin.require_auth();
        let old_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(MarketplaceError::NotInitialized)?;
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        extend_instance_ttl(&env);
        AdminTransferAccepted {
            old_admin,
            new_admin,
        }
        .publish(&env);
        Ok(())
    }

    /// Cancel a pending admin transfer. Only the current admin may call this.
    pub fn cancel_admin_transfer(env: Env, admin: Address) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        if !env.storage().instance().has(&DataKey::PendingAdmin) {
            return Err(MarketplaceError::NoPendingAdmin);
        }
        env.storage().instance().remove(&DataKey::PendingAdmin);
        extend_instance_ttl(&env);
        AdminTransferCancelled { admin }.publish(&env);
        Ok(())
    }

    /// Issue #1283: Batch add/remove allowed tokens for multi-asset escrow
    /// Admin can enable multiple Stellar stablecoins (USDC, EURC, etc.) in one call.
    pub fn batch_set_allowed_tokens(
        env: Env,
        admin: Address,
        tokens: Vec<Address>,
        status: bool,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }

        let mut allowed: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env));

        for token in tokens.iter() {
            if status {
                // Add token if not already present
                if !allowed.iter().any(|t| t == token) {
                    allowed.push_back(token.clone());
                }
            } else {
                // Remove token
                let mut filtered = Vec::new(&env);
                for t in allowed.iter() {
                    if t != token {
                        filtered.push_back(t);
                    }
                }
                allowed = filtered;
            }
        }

        env.storage()
            .instance()
            .set(&DataKey::AllowedTokens, &allowed);
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Issue #1283: Query whether a token is allowed for marketplace escrow
    pub fn is_token_allowed_query(env: Env, token: Address) -> bool {
        Self::is_token_allowed(&env, &token)
    }

    // ── #1095 — Version / Migration ─────────────────────────────────────────

    /// Returns the current schema version of the contract.
    pub fn get_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Version)
            .unwrap_or(1u32)
    }

    // ── #1096 — Allowed token management ────────────────────────────────────

    /// Returns the list of admin-approved SAC token addresses.
    pub fn get_allowed_tokens(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Add a token address to the admin-approved allowed list.
    ///
    /// # Errors
    /// - [`MarketplaceError::NotInitialized`] / [`MarketplaceError::Unauthorized`]
    pub fn add_allowed_token(
        env: Env,
        admin: Address,
        token: Address,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        let mut tokens: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env));
        // Only add if not already present
        if !tokens.iter().any(|t| t == token) {
            tokens.push_back(token);
            env.storage()
                .instance()
                .set(&DataKey::AllowedTokens, &tokens);
        }
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Remove a token address from the admin-approved allowed list.
    ///
    /// # Errors
    /// - [`MarketplaceError::NotInitialized`] / [`MarketplaceError::Unauthorized`]
    pub fn remove_allowed_token(
        env: Env,
        admin: Address,
        token: Address,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        let mut tokens: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env));
        if let Some(pos) = tokens.iter().position(|t| t == token) {
            tokens.remove(pos as u32);
            env.storage()
                .instance()
                .set(&DataKey::AllowedTokens, &tokens);
        }
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Configure the platform fee and treasury. Only the authenticated admin may update it.
    /// Returns `InvalidFee` above 1000 bps and `InvalidNonce` for a replayed nonce.
    pub fn update_fee(
        env: Env,
        admin: Address,
        fee_bps: u32,
        fee_recipient: Address,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        if fee_bps > MAX_FEE_BPS {
            return Err(MarketplaceError::InvalidFee);
        }
        env.storage().instance().set(&DataKey::FeeBps, &fee_bps);
        env.storage()
            .instance()
            .set(&DataKey::FeeRecipient, &fee_recipient);
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Returns the fee rate in basis points; unconfigured contracts charge no fee.
    pub fn get_fee_bps(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::FeeBps).unwrap_or(0)
    }

    /// Returns the configured treasury, if any.
    pub fn get_fee_recipient(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::FeeRecipient)
    }

    // ── Offers ───────────────────────────────────────────────────────────────

    /// List a credit for sale with XLM pricing. Returns the new offer ID.
    ///
    /// This is the original XLM-only entry point, kept for backward compatibility.
    /// For multi-asset pricing (USDC, custom SAC tokens) use [`create_offer_with_asset`].
    ///
    /// Verifies that the credit exists and is [`CreditStatus::Active`] in the registry.
    ///
    /// # Errors
    /// - [`MarketplaceError::ContractPaused`] — contract is paused.
    /// - [`MarketplaceError::InvalidNonce`] — `nonce` does not match the current seller nonce.
    /// - [`MarketplaceError::InvalidPrice`] — `price_xlm` is zero or negative. (#696)
    /// - [`MarketplaceError::InvalidTonnes`] — `tonnes` is zero, negative, or not a multiple of 100_000.
    /// - [`MarketplaceError::InvalidRegistry`] — `registry_id` does not match the trusted registry (#692).
    /// - [`MarketplaceError::CreditNotFound`] — credit does not exist in the registry (#690).
    /// - [`MarketplaceError::CreditNotActive`] — credit is not in `Active` status.
    /// - [`MarketplaceError::EscrowFailed`] — escrow transfer did not complete (contract does not own credit). (#693)
    pub fn create_offer(
        env: Env,
        seller: Address,
        credit_id: BytesN<32>,
        price_xlm: i128,
        tonnes: i128,
        registry_id: Address,
        expires_at: Option<u64>,
        nonce: u64,
    ) -> Result<u64, MarketplaceError> {
        Self::create_offer_internal(
            env,
            seller,
            credit_id,
            price_xlm,
            AssetType::Native,
            tonnes,
            registry_id,
            expires_at,
            None,
            None,
            nonce,
        )
    }

    /// List a credit for sale with any Stellar asset (XLM, USDC, custom SAC tokens).
    ///
    /// `price_amount` is denominated in the base unit of `price_asset`:
    /// - `AssetType::Native` — stroops (same as `create_offer`).
    /// - `AssetType::Asset(address)` — token's smallest unit (e.g. 1 USDC = 10_000_000
    ///   if the token uses 7 decimal places).
    ///
    /// The buyer must hold enough of the specified asset before calling [`buy_offer`].
    ///
    /// # Errors
    /// Same as [`create_offer`], plus:
    /// - [`MarketplaceError::InvalidToken`] — `price_asset` is not in the allowed list.
    pub fn create_offer_with_asset(
        env: Env,
        seller: Address,
        credit_id: BytesN<32>,
        price_amount: i128,
        price_asset: AssetType,
        tonnes: i128,
        registry_id: Address,
        expires_at: Option<u64>,
        nonce: u64,
    ) -> Result<u64, MarketplaceError> {
        // #1096 — validate SAC token is in allowed list
        if let AssetType::Asset(ref sac) = price_asset {
            if !Self::is_token_allowed(&env, sac) {
                return Err(MarketplaceError::InvalidToken);
            }
        }
        Self::create_offer_internal(
            env,
            seller,
            credit_id,
            price_amount,
            price_asset,
            tonnes,
            registry_id,
            expires_at,
            None,
            None,
            nonce,
        )
    }

    /// Create an XLM or SAC offer with an optional minimum order size.
    /// The minimum must be positive, a multiple of 100_000 and no greater than
    /// `tonnes`. Existing creation entry points default to no minimum.
    pub fn create_offer_with_minimum(
        env: Env,
        seller: Address,
        credit_id: BytesN<32>,
        price_amount: i128,
        price_asset: AssetType,
        tonnes: i128,
        registry_id: Address,
        expires_at: Option<u64>,
        min_purchase_tonnes: Option<i128>,
        nonce: u64,
    ) -> Result<u64, MarketplaceError> {
        if let AssetType::Asset(ref sac) = price_asset {
            if !Self::is_token_allowed(&env, sac) {
                return Err(MarketplaceError::InvalidToken);
            }
        }
        Self::create_offer_internal(
            env,
            seller,
            credit_id,
            price_amount,
            price_asset,
            tonnes,
            registry_id,
            expires_at,
            min_purchase_tonnes,
            None,
            nonce,
        )
    }

    /// Create an XLM or SAC offer with optional minimum order size and cancellation lockup.
    ///
    /// `lockup_ledgers` is a duration in ledgers from the current ledger sequence.
    /// Cancellation is rejected with [`MarketplaceError::OfferLocked`] until that
    /// ledger has been reached. Durations above [`MAX_LOCKUP_LEDGERS`] are rejected
    /// with [`MarketplaceError::InvalidLockup`].
    pub fn create_offer_with_lockup(
        env: Env,
        seller: Address,
        credit_id: BytesN<32>,
        price_amount: i128,
        price_asset: AssetType,
        tonnes: i128,
        registry_id: Address,
        expires_at: Option<u64>,
        min_purchase_tonnes: Option<i128>,
        lockup_ledgers: Option<u64>,
        nonce: u64,
    ) -> Result<u64, MarketplaceError> {
        if let AssetType::Asset(ref sac) = price_asset {
            if !Self::is_token_allowed(&env, sac) {
                return Err(MarketplaceError::InvalidToken);
            }
        }
        Self::create_offer_internal(
            env,
            seller,
            credit_id,
            price_amount,
            price_asset,
            tonnes,
            registry_id,
            expires_at,
            min_purchase_tonnes,
            lockup_ledgers,
            nonce,
        )
    }

    /// Internal shared implementation for both `create_offer` variants.
    #[allow(clippy::too_many_arguments)]
    fn create_offer_internal(
        env: Env,
        seller: Address,
        credit_id: BytesN<32>,
        price_amount: i128,
        price_asset: AssetType,
        tonnes: i128,
        registry_id: Address,
        expires_at: Option<u64>,
        min_purchase_tonnes: Option<i128>,
        lockup_ledgers: Option<u64>,
        nonce: u64,
    ) -> Result<u64, MarketplaceError> {
        if Self::is_paused(&env) {
            return Err(MarketplaceError::ContractPaused);
        }
        seller.require_auth();
        if !Self::consume_nonce(&env, &seller, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        if price_amount <= 0 {
            return Err(MarketplaceError::InvalidPrice);
        }
        if tonnes <= 0 || tonnes % 100_000 != 0 {
            return Err(MarketplaceError::InvalidTonnes);
        }
        if let Some(minimum) = min_purchase_tonnes {
            if minimum <= 0 || minimum % 100_000 != 0 || minimum > tonnes {
                return Err(MarketplaceError::InvalidTonnes);
            }
        }
        let lockup_until = match lockup_ledgers {
            Some(ledgers) if ledgers > MAX_LOCKUP_LEDGERS => {
                return Err(MarketplaceError::InvalidLockup)
            }
            Some(ledgers) => Some(
                u64::from(env.ledger().sequence())
                    .checked_add(ledgers)
                    .ok_or(MarketplaceError::Overflow)?,
            ),
            None => None,
        };

        let min_price: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MinPrice)
            .unwrap_or(0);
        if price_amount < min_price {
            return Err(MarketplaceError::InvalidPrice);
        }

        // #692: reject any registry_id that does not match the one stored at init
        Self::validate_registry(&env, &registry_id)?;

        // #690: use try_invoke_contract so a missing credit returns a clean error
        let credit: CreditMetadata = env
            .try_invoke_contract::<CreditMetadata, SorobanError>(
                &registry_id,
                &Symbol::new(&env, "get_credit"),
                (credit_id.clone(),).into_val(&env),
            )
            .map_err(|_| MarketplaceError::CreditNotFound)?
            .map_err(|_| MarketplaceError::CreditNotFound)?;
        if credit.status != CreditStatus::Active {
            return Err(MarketplaceError::CreditNotActive);
        }
        if credit.owner != seller {
            return Err(MarketplaceError::Unauthorized);
        }
        if tonnes > credit.tonnes {
            return Err(MarketplaceError::InvalidTonnes);
        }

        // #1092: validate expires_at is strictly in the future
        if let Some(exp) = expires_at {
            if exp <= env.ledger().timestamp() {
                return Err(MarketplaceError::InvalidExpiry);
            }
        }

        let registry_nonce: u64 = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "get_nonce"),
            (seller.clone(),).into_val(&env),
        );
        let escrow_account: Address = env.current_contract_address();
        let _: () = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "transfer_credit"),
            (
                seller.clone(),
                escrow_account.clone(),
                credit_id.clone(),
                registry_nonce,
            )
                .into_val(&env),
        );

        // Derive price_xlm for backward compatibility: set only for Native asset
        let price_xlm = match price_asset {
            AssetType::Native => price_amount,
            AssetType::Asset(_) => 0,
        };

        let offer_id = Self::next_id(&env)?;
        let offer = Offer {
            seller: seller.clone(),
            credit_id: credit_id.clone(),
            price_xlm,
            price_amount,
            price_asset,
            tonnes,
            active: true,
            created_at: env.ledger().timestamp(),
            expires_at,
            min_purchase_tonnes,
            lockup_until,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Offer(offer_id), &offer);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Offer(offer_id), TTL_THRESHOLD, MIN_TTL);

        // #1089: reverse index — credit_id → offer_id for O(1) lookup
        env.storage()
            .persistent()
            .set(&DataKey::CreditOffer(credit_id.clone()), &offer_id);
        env.storage().persistent().extend_ttl(
            &DataKey::CreditOffer(credit_id.clone()),
            TTL_THRESHOLD,
            MIN_TTL,
        );

        // #1091: increment active offers counter
        Self::increment_active_count(&env);

        // Store escrowed amount for refund on cancellation
        env.storage()
            .persistent()
            .set(&DataKey::EscrowedAmount(offer_id), &price_amount);
        env.storage().persistent().extend_ttl(
            &DataKey::EscrowedAmount(offer_id),
            TTL_THRESHOLD,
            MIN_TTL,
        );

        // Index under seller (#882: bound index growth)
        let key = DataKey::SellerOffers(seller.clone());
        let mut ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(&env));
        if ids.len() >= 50 {
            let mut pruned = Vec::new(&env);
            for id in ids.iter() {
                if let Some(o) = Self::load_offer(&env, id) {
                    if o.active {
                        pruned.push_back(id);
                    }
                }
            }
            ids = pruned;
        }
        ids.push_back(offer_id);
        env.storage().persistent().set(&key, &ids);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, MIN_TTL);

        // Add to global active index
        let mut active_ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::ActiveOffers)
            .unwrap_or_else(|| Vec::new(&env));
        active_ids.push_back(offer_id);
        env.storage()
            .persistent()
            .set(&DataKey::ActiveOffers, &active_ids);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::ActiveOffers, TTL_THRESHOLD, MIN_TTL);

        // Atomic-escrow guard
        let stored: Option<Offer> = Self::load_offer(&env, offer_id);
        if stored.is_none() {
            let seller_nonce: u64 = env.invoke_contract(
                &registry_id,
                &Symbol::new(&env, "get_nonce"),
                (escrow_account.clone(),).into_val(&env),
            );
            let _: () = env.invoke_contract(
                &registry_id,
                &Symbol::new(&env, "transfer_credit"),
                (
                    escrow_account.clone(),
                    seller.clone(),
                    offer.credit_id.clone(),
                    seller_nonce,
                )
                    .into_val(&env),
            );
            return Err(MarketplaceError::EscrowFailed);
        }

        OfferNew { seller, offer_id }.publish(&env);
        Ok(offer_id)
    }

    /// Cancel an open offer. Only the original seller may cancel.
    /// Refunds escrowed seller tokens on successful cancellation.
    ///
    /// # Errors
    /// - [`MarketplaceError::ContractPaused`] — contract is paused.
    /// - [`MarketplaceError::InvalidNonce`] — `nonce` does not match the current seller nonce.
    /// - [`MarketplaceError::OfferNotFound`] — no offer exists for `offer_id`.
    /// - [`MarketplaceError::Unauthorized`] — `seller` is not the offer creator.
    /// - [`MarketplaceError::AlreadyClosed`] — offer has already been cancelled.
    /// - [`MarketplaceError::InvalidRegistry`] — `registry_id` does not match the trusted registry (#692).
    pub fn cancel_offer(
        env: Env,
        seller: Address,
        offer_id: u64,
        registry_id: Address,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        if Self::is_paused(&env) {
            return Err(MarketplaceError::ContractPaused);
        }
        seller.require_auth();
        if !Self::consume_nonce(&env, &seller, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }

        // #692: reject any registry_id that does not match the one stored at init
        Self::validate_registry(&env, &registry_id)?;

        let mut offer: Offer =
            Self::load_offer(&env, offer_id).ok_or(MarketplaceError::OfferNotFound)?;

        if offer.seller != seller {
            return Err(MarketplaceError::Unauthorized);
        }

        // Issue #1286: Check lockup period - prevent front-running cancellations
        if let Some(lockup_until) = offer.lockup_until {
            let current_ledger = env.ledger().sequence();
            if u64::from(current_ledger) < lockup_until {
                return Err(MarketplaceError::OfferLocked);
            }
        }

        if !offer.active {
            return Err(MarketplaceError::AlreadyClosed);
        }

        let escrow_account: Address = env.current_contract_address();

        // #240: verify escrow still owns the credit before attempting transfer
        // #690: use try_invoke_contract so a missing credit returns a clean error
        let credit: CreditMetadata = env
            .try_invoke_contract::<CreditMetadata, SorobanError>(
                &registry_id,
                &Symbol::new(&env, "get_credit"),
                (offer.credit_id.clone(),).into_val(&env),
            )
            .map_err(|_| MarketplaceError::CreditNotFound)?
            .map_err(|_| MarketplaceError::CreditNotFound)?;
        if credit.owner != escrow_account {
            return Err(MarketplaceError::Unauthorized);
        }

        let registry_nonce: u64 = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "get_nonce"),
            (escrow_account.clone(),).into_val(&env),
        );
        let _: () = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "transfer_credit"),
            (
                escrow_account.clone(),
                seller.clone(),
                offer.credit_id.clone(),
                registry_nonce,
            )
                .into_val(&env),
        );

        // Retrieve and clear escrowed amount
        let escrowed: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::EscrowedAmount(offer_id))
            .unwrap_or(0);

        offer.active = false;
        env.storage()
            .persistent()
            .set(&DataKey::Offer(offer_id), &offer);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Offer(offer_id), TTL_THRESHOLD, MIN_TTL);

        // Remove escrowed amount record
        env.storage()
            .persistent()
            .remove(&DataKey::EscrowedAmount(offer_id));

        // #1089: remove credit_id reverse index now that the offer is closed
        env.storage()
            .persistent()
            .remove(&DataKey::CreditOffer(offer.credit_id.clone()));

        // Remove from global active index
        let mut active_ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::ActiveOffers)
            .unwrap_or_else(|| Vec::new(&env));
        if let Some(pos) = active_ids.iter().position(|id| id == offer_id) {
            active_ids.remove(pos as u32);
            env.storage()
                .persistent()
                .set(&DataKey::ActiveOffers, &active_ids);
            env.storage()
                .persistent()
                .extend_ttl(&DataKey::ActiveOffers, TTL_THRESHOLD, MIN_TTL);
        }

        // #1091: decrement active offers counter
        Self::decrement_active_count(&env);

        OfferCxl {
            seller: seller.clone(),
            offer_id,
            escrowed,
        }
        .publish(&env);
        Ok(())
    }

    /// Fetch an offer by its ID.
    ///
    /// # Errors
    /// - [`MarketplaceError::OfferNotFound`] — no offer exists for `offer_id`.
    /// - [`MarketplaceError::OfferExpired`] — offer has expired; sweep to close it and return escrow.
    pub fn get_offer(env: Env, offer_id: u64) -> Result<Offer, MarketplaceError> {
        let offer: Offer =
            Self::load_offer(&env, offer_id).ok_or(MarketplaceError::OfferNotFound)?;

        if let Some(expires_at) = offer.expires_at {
            if env.ledger().timestamp() > expires_at && offer.active {
                // Note: do NOT mutate state here — Soroban rolls back writes when
                // returning Err; expiry filtering is done in read paths instead.
                return Err(MarketplaceError::OfferExpired);
            }
        }

        Ok(offer)
    }

    /// Returns all offer IDs for a seller (including cancelled ones).
    pub fn get_offers_by_seller(env: Env, seller: Address) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::SellerOffers(seller))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Returns only the active (non-cancelled) offer IDs for a seller.
    /// Avoids callers having to fetch each offer individually to filter.
    pub fn get_active_offers_by_seller(env: Env, seller: Address) -> Vec<u64> {
        let all_ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::SellerOffers(seller))
            .unwrap_or_else(|| Vec::new(&env));

        let mut active: Vec<u64> = Vec::new(&env);
        let now = env.ledger().timestamp();
        for id in all_ids.iter() {
            let offer: Option<Offer> = Self::load_offer(&env, id);
            if let Some(o) = offer {
                if o.active {
                    let expired = o.expires_at.is_some_and(|e| now > e);
                    if !expired {
                        active.push_back(id);
                    }
                }
            }
        }
        active
    }

    /// Returns the total number of offers ever created (including cancelled ones).
    pub fn offer_count(env: Env) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::OfferCount)
            .unwrap_or(0u64)
    }

    /// Return aggregate marketplace statistics.
    pub fn get_marketplace_stats(env: Env) -> MarketplaceStats {
        let total_offers: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::OfferCount)
            .unwrap_or(0u64);
        let active_ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::ActiveOffers)
            .unwrap_or_else(|| Vec::new(&env));
        let now = env.ledger().timestamp();
        let mut active_offers: u64 = 0;
        for offer_id in active_ids.iter() {
            if let Some(offer) = Self::load_offer(&env, offer_id) {
                if offer.active && offer.expires_at.is_none_or(|expires_at| now <= expires_at) {
                    active_offers = active_offers.saturating_add(1);
                }
            }
        }
        let total_volume_xlm: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::TotalVolumeXLM)
            .unwrap_or(0i128);
        let total_volume_tokens: Map<Address, i128> = env
            .storage()
            .persistent()
            .get(&DataKey::TotalVolumeTokens)
            .unwrap_or_else(|| Map::new(&env));
        MarketplaceStats {
            total_offers,
            active_offers,
            total_volume_xlm,
            total_volume_tokens,
        }
    }

    /// Sweep and cleanup inactive or expired offers from the seller index (`SellerOffers`),
    /// returning the number of pruned offer IDs. Only inactive, unescrowed offers
    /// are removed; active offers must be closed through the normal lifecycle.
    pub fn cleanup_seller_offers(env: Env, seller: Address) -> u32 {
        seller.require_auth();
        let key = DataKey::SellerOffers(seller.clone());
        let ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(&env));

        let mut cleaned: Vec<u64> = Vec::new(&env);
        let mut pruned: u32 = 0;

        for id in ids.iter() {
            let offer: Option<Offer> = Self::load_offer(&env, id);
            match offer {
                Some(o)
                    if o.active
                        || env.storage().persistent().has(&DataKey::EscrowedAmount(id))
                        || env
                            .storage()
                            .persistent()
                            .has(&DataKey::ReclaimableEscrow(id)) =>
                {
                    cleaned.push_back(id);
                }
                _ => {
                    pruned += 1;
                }
            }
        }

        if cleaned.is_empty() {
            env.storage().persistent().remove(&key);
        } else {
            env.storage().persistent().set(&key, &cleaned);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, MIN_TTL);
        }

        pruned
    }

    /// Purge expired offers from the active index and return the number closed.
    /// Anyone may sweep. At most `min(max_count, 25)` entries are inspected,
    /// including live entries, so repeated calls use a cursor to reach the entire
    /// index without an unbounded scan. Expiry is strictly `now > expires_at`.
    /// A rejected escrow return is recorded for a later seller reclamation.
    pub fn sweep_expired_offers(env: Env, caller: Address, max_count: u32) -> u32 {
        caller.require_auth();
        let limit = max_count.min(25);
        if limit == 0 {
            return 0;
        }
        let registry: Address = env
            .storage()
            .instance()
            .get(&DataKey::TrustedRegistry)
            .unwrap_or_else(|| {
                soroban_sdk::panic_with_error!(&env, MarketplaceError::NotInitialized)
            });
        let mut ids: Vec<u64> = Self::get_active_offers(env.clone());
        let mut cursor: u32 = env
            .storage()
            .instance()
            .get(&DataKey::SweepCursor)
            .unwrap_or(0);
        let inspections = limit.min(ids.len());
        let mut swept = 0;
        for _ in 0..inspections {
            if cursor >= ids.len() {
                cursor = 0;
            }
            let id = ids.get(cursor).unwrap();
            let offer: Option<Offer> = Self::load_offer(&env, id);
            if let Some(mut offer) = offer {
                if offer.active
                    && offer
                        .expires_at
                        .is_some_and(|e| env.ledger().timestamp() > e)
                {
                    Self::close_expired_offer(&env, id, &mut offer, &registry, &caller);
                    ids.remove(cursor);
                    swept += 1;
                    continue;
                }
            }
            cursor += 1;
        }
        if swept > 0 {
            env.storage().persistent().set(&DataKey::ActiveOffers, &ids);
            env.storage()
                .persistent()
                .extend_ttl(&DataKey::ActiveOffers, TTL_THRESHOLD, MIN_TTL);
        }
        env.storage().instance().set(
            &DataKey::SweepCursor,
            &if cursor < ids.len() { cursor } else { 0 },
        );
        extend_instance_ttl(&env);
        swept
    }

    /// Whether a swept offer still holds escrow on behalf of its seller.
    pub fn is_escrow_reclaimable(env: Env, offer_id: u64) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::ReclaimableEscrow(offer_id))
            .unwrap_or(false)
    }

    /// Retry a swept offer's escrow return after registry restrictions are lifted.
    /// Requires the original seller's authorization and a fresh marketplace nonce.
    /// A failed retry preserves the reclaimable marker and escrow record.
    pub fn reclaim_expired_offer(
        env: Env,
        seller: Address,
        offer_id: u64,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        seller.require_auth();
        if !Self::consume_nonce(&env, &seller, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        let offer: Offer =
            Self::load_offer(&env, offer_id).ok_or(MarketplaceError::OfferNotFound)?;
        if offer.seller != seller {
            return Err(MarketplaceError::Unauthorized);
        }
        if !Self::is_escrow_reclaimable(env.clone(), offer_id) {
            return Err(MarketplaceError::AlreadyClosed);
        }
        let registry = env
            .storage()
            .instance()
            .get(&DataKey::TrustedRegistry)
            .ok_or(MarketplaceError::NotInitialized)?;
        if !Self::return_escrow(&env, &registry, &offer) {
            return Err(MarketplaceError::EscrowFailed);
        }
        env.storage()
            .persistent()
            .remove(&DataKey::ReclaimableEscrow(offer_id));
        env.storage()
            .persistent()
            .remove(&DataKey::EscrowedAmount(offer_id));
        Ok(())
    }

    fn close_expired_offer(
        env: &Env,
        offer_id: u64,
        offer: &mut Offer,
        registry: &Address,
        caller: &Address,
    ) {
        let returned = Self::return_escrow(env, registry, offer);
        if returned {
            env.storage()
                .persistent()
                .remove(&DataKey::EscrowedAmount(offer_id));
        } else {
            env.storage()
                .persistent()
                .set(&DataKey::ReclaimableEscrow(offer_id), &true);
            env.storage().persistent().extend_ttl(
                &DataKey::ReclaimableEscrow(offer_id),
                TTL_THRESHOLD,
                MIN_TTL,
            );
            // Keep the escrow metadata alive for the same reclamation period.
            if env
                .storage()
                .persistent()
                .has(&DataKey::EscrowedAmount(offer_id))
            {
                env.storage().persistent().extend_ttl(
                    &DataKey::EscrowedAmount(offer_id),
                    TTL_THRESHOLD,
                    MIN_TTL,
                );
            }
        }
        offer.active = false;
        env.storage()
            .persistent()
            .set(&DataKey::Offer(offer_id), offer);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Offer(offer_id), TTL_THRESHOLD, MIN_TTL);
        env.storage()
            .persistent()
            .remove(&DataKey::CreditOffer(offer.credit_id.clone()));
        Self::decrement_active_count(env);
        OfferExpired {
            caller: caller.clone(),
            offer_id,
            seller: offer.seller.clone(),
            reclaimable: !returned,
        }
        .publish(env);
    }

    fn return_escrow(env: &Env, registry: &Address, offer: &Offer) -> bool {
        let escrow = env.current_contract_address();
        let nonce = match env.try_invoke_contract::<u64, SorobanError>(
            registry,
            &Symbol::new(env, "get_nonce"),
            (escrow.clone(),).into_val(env),
        ) {
            Ok(Ok(nonce)) => nonce,
            _ => return false,
        };
        matches!(
            env.try_invoke_contract::<(), SorobanError>(
                registry,
                &Symbol::new(env, "transfer_credit"),
                (escrow, offer.seller.clone(), offer.credit_id.clone(), nonce).into_val(env),
            ),
            Ok(Ok(()))
        )
    }

    /// Clean up expired offers starting from `start_id`, processing at most `limit` offers (capped at 100).
    ///
    /// Marks expired offers inactive **and** removes them from the `ActiveOffers` index
    /// so that `list_active_offers` remains sub-linear in the total offer count. (#695)
    ///
    /// # Errors
    /// - [`MarketplaceError::NotInitialized`] / [`MarketplaceError::Unauthorized`] — caller is not admin.
    pub fn cleanup_expired_offers(
        env: Env,
        admin: Address,
        start_id: u64,
        limit: u32,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        let registry: Address = env
            .storage()
            .instance()
            .get(&DataKey::TrustedRegistry)
            .ok_or(MarketplaceError::NotInitialized)?;
        let count = Self::offer_count(env.clone());
        let now = env.ledger().timestamp();
        let effective_limit = if limit > 100 { 100 } else { limit };
        let end = (start_id + effective_limit as u64).min(count);

        // Load the active index once; mutate in-place then write back. (#695)
        let mut active_ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::ActiveOffers)
            .unwrap_or_else(|| Vec::new(&env));
        let mut index_changed = false;

        for i in start_id..end {
            if let Some(mut offer) = Self::load_offer(&env, i) {
                if let Some(expires_at) = offer.expires_at {
                    if now > expires_at && offer.active {
                        Self::close_expired_offer(&env, i, &mut offer, &registry, &admin);

                        // #695: Compact ActiveOffers — remove the expired ID from the index
                        if let Some(pos) = active_ids.iter().position(|id| id == i) {
                            active_ids.remove(pos as u32);
                            index_changed = true;
                        }

                        // #882: Compact SellerOffers — remove the expired ID from the seller index
                        let seller_key = DataKey::SellerOffers(offer.seller.clone());
                        let mut seller_ids: Vec<u64> = env
                            .storage()
                            .persistent()
                            .get(&seller_key)
                            .unwrap_or_else(|| Vec::new(&env));
                        if let Some(pos) = seller_ids.iter().position(|id| id == i) {
                            seller_ids.remove(pos as u32);
                            if seller_ids.is_empty() {
                                env.storage().persistent().remove(&seller_key);
                            } else {
                                env.storage().persistent().set(&seller_key, &seller_ids);
                                env.storage().persistent().extend_ttl(
                                    &seller_key,
                                    TTL_THRESHOLD,
                                    MIN_TTL,
                                );
                            }
                        }
                    }
                }
            }
        }

        // Persist the compacted index only if it changed
        if index_changed {
            env.storage()
                .persistent()
                .set(&DataKey::ActiveOffers, &active_ids);
            env.storage()
                .persistent()
                .extend_ttl(&DataKey::ActiveOffers, TTL_THRESHOLD, MIN_TTL);
        }

        Ok(())
    }

    pub fn update_min_price(
        env: Env,
        admin: Address,
        new_min: i128,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        if new_min < 0 {
            return Err(MarketplaceError::InvalidPrice);
        }
        env.storage().instance().set(&DataKey::MinPrice, &new_min);
        extend_instance_ttl(&env);
        Ok(())
    }

    pub fn get_min_price(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::MinPrice)
            .unwrap_or(0)
    }

    /// Update the price of an existing active offer. Only the original seller may reprice.
    ///
    /// For XLM (Native) offers, `new_price_amount` is in stroops.
    /// For SAC-token offers, `new_price_amount` is in the token's base unit.
    ///
    /// # Errors
    /// - [`MarketplaceError::ContractPaused`] — contract is paused.
    /// - [`MarketplaceError::InvalidNonce`] — nonce mismatch.
    /// - [`MarketplaceError::OfferNotFound`] — offer does not exist.
    /// - [`MarketplaceError::Unauthorized`] — caller is not the original seller.
    /// - [`MarketplaceError::AlreadyClosed`] — offer is inactive.
    /// - [`MarketplaceError::OfferExpired`] — offer has expired.
    /// - [`MarketplaceError::InvalidPrice`] — new price is zero, negative, or below min_price. (#696)
    pub fn update_offer_price(
        env: Env,
        seller: Address,
        offer_id: u64,
        new_price_xlm: i128,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        if Self::is_paused(&env) {
            return Err(MarketplaceError::ContractPaused);
        }
        seller.require_auth();
        if !Self::consume_nonce(&env, &seller, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        let mut offer: Offer =
            Self::load_offer(&env, offer_id).ok_or(MarketplaceError::OfferNotFound)?;
        if offer.seller != seller {
            return Err(MarketplaceError::Unauthorized);
        }
        if !offer.active {
            return Err(MarketplaceError::AlreadyClosed);
        }
        if let Some(expires_at) = offer.expires_at {
            if env.ledger().timestamp() > expires_at {
                return Err(MarketplaceError::OfferExpired);
            }
        }
        // #696: InvalidPrice for zero/negative price in update path
        if new_price_xlm <= 0 {
            return Err(MarketplaceError::InvalidPrice);
        }
        let min_price: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MinPrice)
            .unwrap_or(0);
        if new_price_xlm < min_price {
            return Err(MarketplaceError::InvalidPrice);
        }
        // Update both price fields for consistency across old and new callers
        offer.price_amount = new_price_xlm;
        if matches!(offer.price_asset, AssetType::Native) {
            offer.price_xlm = new_price_xlm;
        }
        env.storage()
            .persistent()
            .set(&DataKey::Offer(offer_id), &offer);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Offer(offer_id), TTL_THRESHOLD, MIN_TTL);
        OfferUpdated {
            seller,
            offer_id,
            new_price_xlm,
        }
        .publish(&env);
        Ok(())
    }

    /// Purchase an active offer.
    ///
    /// Payment is transferred in the asset declared on the offer (`price_asset`):
    /// - `AssetType::Native` — XLM via the native token contract (`token_id`).
    /// - `AssetType::Asset(sac_address)` — the SAC token contract handles the transfer.
    ///
    /// The `token_id` parameter is used **only** for `AssetType::Native` offers (backward
    /// compatibility). For SAC-token offers the asset contract address is read directly from
    /// the offer's `price_asset` field, so the caller may pass any address for `token_id`.
    ///
    /// Execution order (all-or-nothing, Soroban atomicity):
    /// 1. Validate offer exists, is active, and not expired.
    /// 2. Determine payment asset and amount from offer fields.
    /// 3. Pre-check buyer balance ≥ `price_amount` (returns `InsufficientFunds` early).
    /// 4. **Token transfers first** — pay the treasury fee and the remaining price to seller.
    /// 5. **Credit transfer second** — transfer escrowed credit from marketplace → buyer.
    /// 6. Mark offer inactive, remove from active index.
    ///
    /// # Errors
    /// - [`MarketplaceError::ContractPaused`] — contract is paused.
    /// - [`MarketplaceError::InvalidNonce`] — `nonce` does not match the current buyer nonce.
    /// - [`MarketplaceError::InvalidRegistry`] — `registry_id` does not match the trusted registry (#692).
    /// - [`MarketplaceError::InvalidToken`] — `token_id` does not match the allowed payment token (#691).
    /// - [`MarketplaceError::OfferNotFound`] — no offer exists for `offer_id`.
    /// - [`MarketplaceError::AlreadyClosed`] — offer has already been cancelled/filled.
    /// - [`MarketplaceError::OfferExpired`] — offer has expired.
    /// - [`MarketplaceError::InsufficientFunds`] — buyer balance is less than `price_amount`.
    /// - [`MarketplaceError::InvalidToken`] — SAC token is not in the allowed list.
    /// - [`MarketplaceError::InvalidFee`] — fee configuration is invalid.
    /// - [`MarketplaceError::Overflow`] — price is zero or negative (corrupt state).
    pub fn buy_offer(
        env: Env,
        buyer: Address,
        offer_id: u64,
        registry_id: Address,
        token_id: Address,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::buy_offer_internal(env, buyer, offer_id, registry_id, token_id, None, nonce)
    }

    /// Buy a specified volume from an offer, enforcing its optional minimum.
    /// Partial orders must leave at least the minimum available for the next
    /// buyer. Payment is proportional to the remaining offer price, rounded up
    /// to the payment asset's smallest unit. A zero-price remainder is rejected.
    /// Registry splitting keeps unsold credits in escrow until filled or cancelled.
    pub fn buy_offer_quantity(
        env: Env,
        buyer: Address,
        offer_id: u64,
        registry_id: Address,
        token_id: Address,
        purchase_tonnes: i128,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::buy_offer_internal(
            env,
            buyer,
            offer_id,
            registry_id,
            token_id,
            Some(purchase_tonnes),
            nonce,
        )
    }

    fn buy_offer_internal(
        env: Env,
        buyer: Address,
        offer_id: u64,
        registry_id: Address,
        token_id: Address,
        purchase_tonnes: Option<i128>,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        if Self::is_paused(&env) {
            return Err(MarketplaceError::ContractPaused);
        }
        buyer.require_auth();
        if !Self::consume_nonce(&env, &buyer, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }

        // #692: reject any registry_id that does not match the one stored at init
        Self::validate_registry(&env, &registry_id)?;

        // Load and validate the offer — all checks before any state mutation.
        let mut offer: Offer =
            Self::load_offer(&env, offer_id).ok_or(MarketplaceError::OfferNotFound)?;

        if !offer.active {
            return Err(MarketplaceError::AlreadyClosed);
        }
        if let Some(expires_at) = offer.expires_at {
            if env.ledger().timestamp() > expires_at {
                return Err(MarketplaceError::OfferExpired);
            }
        }

        if let AssetType::Asset(ref sac) = offer.price_asset {
            if !Self::is_token_allowed(&env, sac) {
                return Err(MarketplaceError::InvalidToken);
            }
        }

        let quantity = purchase_tonnes.unwrap_or(offer.tonnes);
        if quantity <= 0 || quantity % 100_000 != 0 || quantity > offer.tonnes {
            return Err(MarketplaceError::InvalidTonnes);
        }
        let remaining = offer.tonnes - quantity;
        if let Some(minimum) = offer.min_purchase_tonnes {
            if quantity < minimum || (remaining > 0 && remaining < minimum) {
                return Err(MarketplaceError::BelowMinimumQuantity);
            }
        }

        // Resolve the payment asset contract address and amount.
        // For backward-compat Native offers, fall back to price_xlm if price_amount is 0.
        let offer_price: i128 = if offer.price_amount > 0 {
            offer.price_amount
        } else {
            offer.price_xlm
        };
        if offer_price <= 0 {
            return Err(MarketplaceError::Overflow);
        }

        let price = if remaining == 0 {
            offer_price
        } else {
            let numerator = offer_price
                .checked_mul(quantity)
                .ok_or(MarketplaceError::Overflow)?;
            let price = numerator / offer.tonnes + i128::from(numerator % offer.tonnes != 0);
            if price >= offer_price {
                return Err(MarketplaceError::InvalidPrice);
            }
            price
        };

        // Resolve which contract to call for balance/transfer.
        // For Native offers, validate that token_id matches the allowed payment token.
        // For Asset offers, the offer itself carries an explicit trusted SAC.
        let payment_contract: Address = match &offer.price_asset {
            AssetType::Native => {
                Self::validate_token(&env, &token_id)?;
                token_id.clone()
            }
            AssetType::Asset(sac) => sac.clone(),
        };

        // ── Pre-check: verify buyer holds enough of the payment asset ─────────────
        let buyer_balance: i128 = env.invoke_contract(
            &payment_contract,
            &Symbol::new(&env, "balance"),
            (buyer.clone(),).into_val(&env),
        );
        if buyer_balance < price {
            return Err(MarketplaceError::InsufficientFunds);
        }

        let escrow_account: Address = env.current_contract_address();

        let fee_bps = Self::get_fee_bps(env.clone());
        if fee_bps > MAX_FEE_BPS {
            return Err(MarketplaceError::InvalidFee);
        }
        // floor(price * bps / 10000), without overflowing on large i128 prices.
        let fee = Self::bps_amount(price, fee_bps).ok_or(MarketplaceError::Overflow)?;
        let fee_recipient = if fee > 0 {
            Some(Self::get_fee_recipient(env.clone()).ok_or(MarketplaceError::InvalidFee)?)
        } else {
            None
        };

        let credit: CreditMetadata = env
            .try_invoke_contract::<CreditMetadata, SorobanError>(
                &registry_id,
                &Symbol::new(&env, "get_credit"),
                (offer.credit_id.clone(),).into_val(&env),
            )
            .map_err(|_| MarketplaceError::CreditNotFound)?
            .map_err(|_| MarketplaceError::CreditNotFound)?;
        if credit.owner != escrow_account {
            return Err(MarketplaceError::Unauthorized);
        }
        if credit.status != CreditStatus::Active {
            return Err(MarketplaceError::CreditNotActive);
        }
        if credit.tonnes < offer.tonnes {
            return Err(MarketplaceError::InvalidTonnes);
        }

        let royalty = match (&credit.developer_address, credit.developer_royalty_bps) {
            (Some(_), bps) if bps > 0 => {
                Self::bps_amount(price, bps).ok_or(MarketplaceError::Overflow)?
            }
            _ => 0,
        };
        let total_deductions = fee.checked_add(royalty).ok_or(MarketplaceError::Overflow)?;
        if total_deductions > price {
            return Err(MarketplaceError::InvalidFee);
        }
        let seller_proceeds = price - total_deductions;

        if let Some(recipient) = fee_recipient {
            let _: () = env.invoke_contract(
                &payment_contract,
                &Symbol::new(&env, "transfer"),
                (buyer.clone(), recipient, fee).into_val(&env),
            );
        }
        if royalty > 0 {
            if let Some(developer) = credit.developer_address.clone() {
                let _: () = env.invoke_contract(
                    &payment_contract,
                    &Symbol::new(&env, "transfer"),
                    (buyer.clone(), developer, royalty).into_val(&env),
                );
            }
        }
        let _: () = env.invoke_contract(
            &payment_contract,
            &Symbol::new(&env, "transfer"),
            (buyer.clone(), offer.seller.clone(), seller_proceeds).into_val(&env),
        );

        // Split before the credit transfer; any transfer failure rolls back the purchase.
        let mut purchased_credit = offer.credit_id.clone();
        let mut unsold_credit: Option<BytesN<32>> = None;
        if quantity < credit.tonnes {
            let split_nonce: u64 = env.invoke_contract(
                &registry_id,
                &Symbol::new(&env, "get_nonce"),
                (escrow_account.clone(),).into_val(&env),
            );
            let (sold, unsold): (BytesN<32>, BytesN<32>) = env.invoke_contract(
                &registry_id,
                &Symbol::new(&env, "split_credit"),
                (
                    escrow_account.clone(),
                    offer.credit_id.clone(),
                    quantity,
                    split_nonce,
                )
                    .into_val(&env),
            );
            purchased_credit = sold;
            unsold_credit = Some(unsold);
        }

        // ── Step 2 (credit transfer SECOND) ──────────────────────────────────────
        let registry_nonce: u64 = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "get_nonce"),
            (escrow_account.clone(),).into_val(&env),
        );
        let _: () = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "transfer_credit"),
            (
                escrow_account.clone(),
                buyer.clone(),
                purchased_credit,
                registry_nonce,
            )
                .into_val(&env),
        );

        // Replace the reverse index when a partial fill splits the escrowed credit.
        env.storage()
            .persistent()
            .remove(&DataKey::CreditOffer(offer.credit_id.clone()));
        if remaining > 0 {
            offer.credit_id = unsold_credit.ok_or(MarketplaceError::EscrowFailed)?;
            offer.tonnes = remaining;
            offer.price_amount = offer_price - price;
            if offer.price_asset == AssetType::Native {
                offer.price_xlm = offer.price_amount;
            }
            env.storage()
                .persistent()
                .set(&DataKey::CreditOffer(offer.credit_id.clone()), &offer_id);
            env.storage().persistent().extend_ttl(
                &DataKey::CreditOffer(offer.credit_id.clone()),
                TTL_THRESHOLD,
                MIN_TTL,
            );
            env.storage()
                .persistent()
                .set(&DataKey::EscrowedAmount(offer_id), &offer.price_amount);
            env.storage().persistent().extend_ttl(
                &DataKey::EscrowedAmount(offer_id),
                TTL_THRESHOLD,
                MIN_TTL,
            );
        } else {
            // A full purchase of a listing smaller than its backing credit
            // returns the unlisted excess to the seller atomically.
            if let Some(unsold) = unsold_credit {
                let mut refund = offer.clone();
                refund.credit_id = unsold;
                if !Self::return_escrow(&env, &registry_id, &refund) {
                    return Err(MarketplaceError::EscrowFailed);
                }
            }
            offer.active = false;
            env.storage()
                .persistent()
                .remove(&DataKey::EscrowedAmount(offer_id));
            let mut active_ids = Self::get_active_offers(env.clone());
            if let Some(pos) = active_ids.iter().position(|id| id == offer_id) {
                active_ids.remove(pos as u32);
                env.storage()
                    .persistent()
                    .set(&DataKey::ActiveOffers, &active_ids);
                env.storage().persistent().extend_ttl(
                    &DataKey::ActiveOffers,
                    TTL_THRESHOLD,
                    MIN_TTL,
                );
            }
            Self::decrement_active_count(&env);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Offer(offer_id), &offer);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Offer(offer_id), TTL_THRESHOLD, MIN_TTL);

        // Native offers contribute to XLM volume; SAC-token volumes are tracked
        // separately under the validated payment contract address.
        if offer.price_asset == AssetType::Native {
            let prev_xlm_vol: i128 = env
                .storage()
                .persistent()
                .get(&DataKey::TotalVolumeXLM)
                .unwrap_or(0i128);
            let new_xlm_vol = prev_xlm_vol.saturating_add(price);
            env.storage()
                .persistent()
                .set(&DataKey::TotalVolumeXLM, &new_xlm_vol);
            env.storage()
                .persistent()
                .extend_ttl(&DataKey::TotalVolumeXLM, TTL_THRESHOLD, MIN_TTL);
        }
        let mut token_vol: Map<Address, i128> = env
            .storage()
            .persistent()
            .get(&DataKey::TotalVolumeTokens)
            .unwrap_or_else(|| Map::new(&env));
        let prev_tok_vol: i128 = token_vol.get(payment_contract.clone()).unwrap_or(0i128);
        token_vol.set(payment_contract, prev_tok_vol.saturating_add(price));
        env.storage()
            .persistent()
            .set(&DataKey::TotalVolumeTokens, &token_vol);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::TotalVolumeTokens, TTL_THRESHOLD, MIN_TTL);

        OfferFilled {
            buyer,
            seller: offer.seller.clone(),
            offer_id,
            price_xlm: price,
        }
        .publish(&env);

        Ok(())
    }

    /// Return a paginated list of all currently active offer IDs, capped at 50 per page.
    /// Filters out expired offers before returning.
    ///
    /// `page` is 0-indexed. `page_size` is clamped to 50.
    /// Because `ActiveOffers` is pruned on every cancel/buy/expiry/cleanup,
    /// this read is O(page_size) not O(total offers). (#694)
    pub fn list_active_offers(env: Env, page: u32, page_size: u32) -> Vec<u64> {
        let page_size = page_size.min(50);
        if page_size == 0 {
            return Vec::new(&env);
        }
        let Some(start) = page.checked_mul(page_size) else {
            return Vec::new(&env);
        };
        let all: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::ActiveOffers)
            .unwrap_or_else(|| Vec::new(&env));

        let now = env.ledger().timestamp();
        let mut skipped = 0u32;
        let mut result: Vec<u64> = Vec::new(&env);

        // Skip valid entries until the requested page and stop loading once full.
        for id in all.iter() {
            if result.len() >= page_size {
                break;
            }
            if let Some(offer) = Self::load_offer(&env, id) {
                if offer.active && offer.expires_at.is_none_or(|e| now <= e) {
                    if skipped < start {
                        skipped = skipped.saturating_add(1);
                    } else {
                        result.push_back(id);
                    }
                }
            }
        }
        result
    }

    /// Returns all active offer IDs from the global index (non-paginated).
    ///
    /// WARNING: This reads the entire `ActiveOffers` vector into memory.
    /// For large marketplaces, prefer `get_active_offers_paginated` which
    /// returns a bounded slice and filters out expired entries.
    pub fn get_active_offers(env: Env) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::ActiveOffers)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Paginated variant of `get_active_offers`.
    ///
    /// Reads the global `ActiveOffers` index, filters out expired offers,
    /// and returns a single page of results.  Page size is capped at 50.
    ///
    /// `page` is 0-indexed.  `page_size` is clamped to 50.
    pub fn get_active_offers_paginated(env: Env, page: u32, page_size: u32) -> Vec<u64> {
        Self::list_active_offers(env, page, page_size)
    }

    /// Look up the active offer ID for a given `credit_id` in O(1). (#1089)
    ///
    /// Returns `Some(offer_id)` if there is a current (non-cancelled, non-filled)
    /// offer for the credit, or `None` if no offer exists or the offer has been
    /// closed/filled.
    pub fn get_offer_by_credit_id(env: Env, credit_id: BytesN<32>) -> Option<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::CreditOffer(credit_id))
    }

    /// Paginated list of ALL offer IDs for a seller (including cancelled/filled). (#1090)
    ///
    /// `page` is 0-indexed.  `page_size` is clamped to 50.
    /// Returns an empty vector when `page` is past the end or the seller has no offers.
    pub fn list_offers_by_seller_paginated(
        env: Env,
        seller: Address,
        page: u32,
        page_size: u32,
    ) -> Vec<u64> {
        let page_size = page_size.min(50);
        if page_size == 0 {
            return Vec::new(&env);
        }
        let Some(start) = page.checked_mul(page_size) else {
            return Vec::new(&env);
        };
        let all_ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::SellerOffers(seller))
            .unwrap_or_else(|| Vec::new(&env));
        let len = all_ids.len();
        if start >= len {
            return Vec::new(&env);
        }
        let mut result = Vec::new(&env);
        let end = start.saturating_add(page_size).min(len);
        for i in start..end {
            result.push_back(all_ids.get(i).unwrap());
        }
        result
    }

    /// Paginated list of ACTIVE offer IDs for a seller (excludes cancelled/filled/expired). (#1090)
    ///
    /// `page` is 0-indexed.  `page_size` is clamped to 50.
    /// Returns an empty vector when `page` is past the end or the seller has no active offers.
    pub fn list_active_offers_by_seller(
        env: Env,
        seller: Address,
        page: u32,
        page_size: u32,
    ) -> Vec<u64> {
        let page_size = page_size.min(50);
        if page_size == 0 {
            return Vec::new(&env);
        }
        let Some(start) = page.checked_mul(page_size) else {
            return Vec::new(&env);
        };
        let all_active = Self::get_active_offers_by_seller(env.clone(), seller);
        let len = all_active.len();
        if start >= len {
            return Vec::new(&env);
        }
        let mut result = Vec::new(&env);
        let end = start.saturating_add(page_size).min(len);
        for i in start..end {
            result.push_back(all_active.get(i).unwrap());
        }
        result
    }

    // ── Internal ─────────────────────────────────────────────────────────────

    /// Decode pre-upgrade offer records with absent optional fields as None.
    /// Soroban's derived struct decoder otherwise requires every map key, even
    /// for Option fields. All offer reads go through this compatibility path.
    fn load_offer(env: &Env, offer_id: u64) -> Option<Offer> {
        let mut fields: Map<Symbol, Val> =
            env.storage().persistent().get(&DataKey::Offer(offer_id))?;
        let min_key = Symbol::new(env, "min_purchase_tonnes");
        if !fields.contains_key(min_key.clone()) {
            fields.set(min_key, Option::<i128>::None.into_val(env));
        }
        let lockup_key = Symbol::new(env, "lockup_until");
        if !fields.contains_key(lockup_key.clone()) {
            fields.set(lockup_key, Option::<u64>::None.into_val(env));
        }
        let val: Val = fields.into_val(env);
        Offer::try_from_val(env, &val).ok()
    }

    /// Floor(amount * bps / 10_000) without overflowing on large i128 amounts.
    fn bps_amount(amount: i128, bps: u32) -> Option<i128> {
        let bps = i128::from(bps);
        let whole = (amount / 10_000).checked_mul(bps)?;
        let fraction = (amount % 10_000).checked_mul(bps)? / 10_000;
        whole.checked_add(fraction)
    }

    /// Increment `ActiveOffersCount` by one. Called when a new active offer is created.
    fn increment_active_count(env: &Env) {
        let count: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::ActiveOffersCount)
            .unwrap_or(0u64);
        let new_count = count.saturating_add(1);
        env.storage()
            .persistent()
            .set(&DataKey::ActiveOffersCount, &new_count);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::ActiveOffersCount, TTL_THRESHOLD, MIN_TTL);
    }

    /// Decrement `ActiveOffersCount` by one (saturating at zero). Called on cancel or buy.
    fn decrement_active_count(env: &Env) {
        let count: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::ActiveOffersCount)
            .unwrap_or(0u64);
        let new_count = count.saturating_sub(1);
        env.storage()
            .persistent()
            .set(&DataKey::ActiveOffersCount, &new_count);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::ActiveOffersCount, TTL_THRESHOLD, MIN_TTL);
    }

    fn next_id(env: &Env) -> Result<u64, MarketplaceError> {
        let id: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::OfferCount)
            .unwrap_or(0u64);
        let next_id = id.checked_add(1).ok_or(MarketplaceError::Overflow)?;
        env.storage()
            .persistent()
            .set(&DataKey::OfferCount, &next_id);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::OfferCount, TTL_THRESHOLD, MIN_TTL);
        Ok(id)
    }

    fn require_admin(env: &Env, caller: &Address) -> Result<(), MarketplaceError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(MarketplaceError::NotInitialized)?;
        caller.require_auth();
        if *caller != admin {
            return Err(MarketplaceError::Unauthorized);
        }
        Ok(())
    }

    /// #692: Verify that `supplied` matches the trusted registry stored at init.
    fn validate_registry(env: &Env, supplied: &Address) -> Result<(), MarketplaceError> {
        let trusted: Address = env
            .storage()
            .instance()
            .get(&DataKey::TrustedRegistry)
            .ok_or(MarketplaceError::NotInitialized)?;
        if *supplied != trusted {
            return Err(MarketplaceError::InvalidRegistry);
        }
        Ok(())
    }

    /// #691: Verify that `supplied` matches the allowed payment token stored at init.
    fn validate_token(env: &Env, supplied: &Address) -> Result<(), MarketplaceError> {
        let allowed: Address = env
            .storage()
            .instance()
            .get(&DataKey::AllowedToken)
            .ok_or(MarketplaceError::NotInitialized)?;
        if *supplied != allowed {
            return Err(MarketplaceError::InvalidToken);
        }
        Ok(())
    }

    fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub const NONCE_WINDOW: u64 = 16;

    fn consume_nonce(env: &Env, addr: &Address, submitted: u64) -> bool {
        let current = get_nonce(env, addr);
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

    /// #1096 — returns true if the given token address is in the allowed list.
    fn is_token_allowed(env: &Env, token: &Address) -> bool {
        let tokens: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(env));
        tokens.iter().any(|t| &t == token)
    }

    fn load_auction(env: &Env, listing_id: u64) -> Result<DutchAuction, MarketplaceError> {
        let key = DataKey::Auction(listing_id);
        let auction: DutchAuction = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(MarketplaceError::InvalidOfferId)?;
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, MIN_TTL);
        Ok(auction)
    }

    fn auction_price_at(auction: &DutchAuction, now: u64) -> Result<i128, MarketplaceError> {
        if now <= auction.start_time || auction.start_price <= auction.reserve_price {
            return Ok(auction.start_price);
        }
        let elapsed = now - auction.start_time;
        if elapsed >= auction.duration_seconds {
            return Ok(auction.reserve_price);
        }
        let price_delta = auction
            .start_price
            .checked_sub(auction.reserve_price)
            .ok_or(MarketplaceError::Overflow)?;
        let numerator = price_delta
            .checked_mul(i128::from(elapsed))
            .ok_or(MarketplaceError::Overflow)?;
        let decline = numerator / i128::from(auction.duration_seconds);
        let price = auction
            .start_price
            .checked_sub(decline)
            .ok_or(MarketplaceError::Overflow)?;
        Ok(price.max(auction.reserve_price))
    }

    pub fn get_nonce(env: Env, address: Address) -> u64 {
        get_nonce(&env, &address)
    }

    // ── Dutch Auctions ───────────────────────────────────────────────────────

    /// Create a Dutch auction for a credit and escrow the full credit amount.
    ///
    /// The price decays linearly from `start_price` to `reserve_price` over
    /// `duration_seconds` and never falls below `reserve_price`.
    #[allow(clippy::too_many_arguments)]
    pub fn create_auction(
        env: Env,
        seller: Address,
        credit_id: BytesN<32>,
        start_price: i128,
        reserve_price: i128,
        duration_seconds: u64,
        registry_id: Address,
        nonce: u64,
    ) -> Result<u64, MarketplaceError> {
        if Self::is_paused(&env) {
            return Err(MarketplaceError::ContractPaused);
        }
        seller.require_auth();
        if !Self::consume_nonce(&env, &seller, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        if start_price <= 0 || reserve_price <= 0 || reserve_price > start_price {
            return Err(MarketplaceError::InvalidPrice);
        }
        if duration_seconds == 0 {
            return Err(MarketplaceError::InvalidExpiry);
        }

        Self::validate_registry(&env, &registry_id)?;
        let credit: CreditMetadata = env
            .try_invoke_contract::<CreditMetadata, SorobanError>(
                &registry_id,
                &Symbol::new(&env, "get_credit"),
                (credit_id.clone(),).into_val(&env),
            )
            .map_err(|_| MarketplaceError::CreditNotFound)?
            .map_err(|_| MarketplaceError::CreditNotFound)?;
        if credit.status != CreditStatus::Active {
            return Err(MarketplaceError::CreditNotActive);
        }
        if credit.owner != seller {
            return Err(MarketplaceError::Unauthorized);
        }
        if credit.tonnes <= 0 {
            return Err(MarketplaceError::InvalidTonnes);
        }

        let registry_nonce: u64 = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "get_nonce"),
            (seller.clone(),).into_val(&env),
        );
        let escrow_account = env.current_contract_address();
        let _: () = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "transfer_credit"),
            (
                seller.clone(),
                escrow_account,
                credit_id.clone(),
                registry_nonce,
            )
                .into_val(&env),
        );

        let listing_id = Self::next_id(&env)?;
        let start_time = env.ledger().timestamp();
        let auction = DutchAuction {
            listing_id,
            seller: seller.clone(),
            credit_id,
            start_price,
            reserve_price,
            start_time,
            duration_seconds,
            is_exponential: false,
        };
        let key = DataKey::Auction(listing_id);
        env.storage().persistent().set(&key, &auction);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, MIN_TTL);

        AuctionCreated {
            seller,
            listing_id,
            start_price,
            reserve_price,
            start_time,
            duration_seconds,
        }
        .publish(&env);
        Ok(listing_id)
    }

    /// Return the stored Dutch auction record for `listing_id`.
    pub fn get_auction(env: Env, listing_id: u64) -> Result<DutchAuction, MarketplaceError> {
        Self::load_auction(&env, listing_id)
    }

    /// Return the auction's current linearly decayed price.
    pub fn get_current_price(env: Env, listing_id: u64) -> Result<i128, MarketplaceError> {
        let auction = Self::load_auction(&env, listing_id)?;
        Self::auction_price_at(&auction, env.ledger().timestamp())
    }

    /// Buy an active Dutch auction at its current decayed price.
    ///
    /// Payment is taken in the marketplace's trusted payment token. The protocol
    /// fee is split out before paying the seller, and the auction record is
    /// closed before external payment and credit transfers run.
    pub fn buy_auction(
        env: Env,
        buyer: Address,
        listing_id: u64,
    ) -> Result<i128, MarketplaceError> {
        if Self::is_paused(&env) {
            return Err(MarketplaceError::ContractPaused);
        }
        buyer.require_auth();

        let registry_id: Address = env
            .storage()
            .instance()
            .get(&DataKey::TrustedRegistry)
            .ok_or(MarketplaceError::NotInitialized)?;
        let payment_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::AllowedToken)
            .ok_or(MarketplaceError::NotInitialized)?;
        let auction = Self::load_auction(&env, listing_id)?;
        let price = Self::auction_price_at(&auction, env.ledger().timestamp())?;
        if price <= 0 {
            return Err(MarketplaceError::Overflow);
        }

        let escrow_account = env.current_contract_address();
        let credit: CreditMetadata = env
            .try_invoke_contract::<CreditMetadata, SorobanError>(
                &registry_id,
                &Symbol::new(&env, "get_credit"),
                (auction.credit_id.clone(),).into_val(&env),
            )
            .map_err(|_| MarketplaceError::CreditNotFound)?
            .map_err(|_| MarketplaceError::CreditNotFound)?;
        if credit.owner != escrow_account {
            return Err(MarketplaceError::Unauthorized);
        }
        if credit.status != CreditStatus::Active {
            return Err(MarketplaceError::CreditNotActive);
        }

        let buyer_balance: i128 = env.invoke_contract(
            &payment_contract,
            &Symbol::new(&env, "balance"),
            (buyer.clone(),).into_val(&env),
        );
        if buyer_balance < price {
            return Err(MarketplaceError::InsufficientFunds);
        }

        let fee_bps = Self::get_fee_bps(env.clone());
        if fee_bps > MAX_FEE_BPS {
            return Err(MarketplaceError::InvalidFee);
        }
        let fee = (price / 10_000) * i128::from(fee_bps)
            + (price % 10_000) * i128::from(fee_bps) / 10_000;
        let fee_recipient = if fee > 0 {
            Some(Self::get_fee_recipient(env.clone()).ok_or(MarketplaceError::InvalidFee)?)
        } else {
            None
        };

        // Close the auction before any external token call to block reentrancy.
        env.storage()
            .persistent()
            .remove(&DataKey::Auction(listing_id));

        if let Some(recipient) = fee_recipient {
            let _: () = env.invoke_contract(
                &payment_contract,
                &Symbol::new(&env, "transfer"),
                (buyer.clone(), recipient, fee).into_val(&env),
            );
        }
        let _: () = env.invoke_contract(
            &payment_contract,
            &Symbol::new(&env, "transfer"),
            (buyer.clone(), auction.seller.clone(), price - fee).into_val(&env),
        );

        let registry_nonce: u64 = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "get_nonce"),
            (escrow_account.clone(),).into_val(&env),
        );
        let _: () = env.invoke_contract(
            &registry_id,
            &Symbol::new(&env, "transfer_credit"),
            (
                escrow_account,
                buyer.clone(),
                auction.credit_id.clone(),
                registry_nonce,
            )
                .into_val(&env),
        );

        let prev_volume: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::TotalVolumeXLM)
            .unwrap_or(0i128);
        env.storage()
            .persistent()
            .set(&DataKey::TotalVolumeXLM, &prev_volume.saturating_add(price));
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::TotalVolumeXLM, TTL_THRESHOLD, MIN_TTL);

        let mut token_volume: Map<Address, i128> = env
            .storage()
            .persistent()
            .get(&DataKey::TotalVolumeTokens)
            .unwrap_or_else(|| Map::new(&env));
        let prev_token_volume = token_volume.get(payment_contract.clone()).unwrap_or(0i128);
        token_volume.set(payment_contract, prev_token_volume.saturating_add(price));
        env.storage()
            .persistent()
            .set(&DataKey::TotalVolumeTokens, &token_volume);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::TotalVolumeTokens, TTL_THRESHOLD, MIN_TTL);

        AuctionFilled {
            buyer,
            seller: auction.seller,
            listing_id,
            price,
            fee,
        }
        .publish(&env);
        Ok(price)
    }

    // ── Contract Upgrade ─────────────────────────────────────────────────────

    /// Upgrade the contract WASM to a new hash. Only the admin may call this.
    ///
    /// Execution order:
    /// 1. Validate admin identity and nonce.
    /// 2. Run `run_migrations` (any schema changes for the new version).
    /// 3. Increment `DataKey::Version`.
    /// 4. Swap the WASM.
    /// 5. Emit `ContractUpgraded` event.
    ///
    /// # Errors
    /// - [`MarketplaceError::NotInitialized`] — contract has not been initialised.
    /// - [`MarketplaceError::Unauthorized`] — caller is not the admin.
    /// - [`MarketplaceError::InvalidNonce`] — `nonce` does not match the current admin nonce.
    /// - [`MarketplaceError::InvalidWasmHash`] — `new_wasm_hash` is all-zero bytes.
    pub fn upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
        nonce: u64,
    ) -> Result<(), MarketplaceError> {
        Self::require_admin(&env, &admin)?;
        if !Self::consume_nonce(&env, &admin, nonce) {
            return Err(MarketplaceError::InvalidNonce);
        }
        if new_wasm_hash == BytesN::from_array(&env, &[0u8; 32]) {
            return Err(MarketplaceError::InvalidWasmHash);
        }
        // Run migrations BEFORE swapping WASM so the new code sees migrated state.
        run_migrations(&env);
        // Increment version
        let current_version: u32 = env
            .storage()
            .instance()
            .get(&DataKey::Version)
            .unwrap_or(1u32);
        let new_version = current_version + 1;
        env.storage()
            .instance()
            .set(&DataKey::Version, &new_version);
        extend_instance_ttl(&env);
        // Swap WASM
        env.deployer().update_current_contract_wasm(new_wasm_hash);
        ContractUpgraded { admin, new_version }.publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod gas_benchmarks;

#[cfg(test)]
mod tests {
    use super::*;
    use carbonchain_credit_registry::test_helpers::RegistryHelper;
    use soroban_sdk::events::Event as _;
    use soroban_sdk::testutils::storage::Instance as _;
    use soroban_sdk::testutils::{Address as _, Events, Ledger};
    use soroban_sdk::{vec, BytesN, Env, String};

    fn active_offer_count(env: &Env, client: &MarketplaceClient) -> u64 {
        env.as_contract(&client.address, || {
            env.storage()
                .persistent()
                .get(&DataKey::ActiveOffersCount)
                .unwrap_or(0)
        })
    }

    fn instance_ttl(env: &Env, contract: &Address) -> u32 {
        env.as_contract(contract, || env.storage().instance().get_ttl())
    }

    fn advance_past_ttl_threshold(env: &Env) {
        env.ledger()
            .set_sequence_number(env.ledger().sequence() + TTL_THRESHOLD + 1);
    }

    fn setup_with_registry(
        env: &Env,
    ) -> (
        MarketplaceClient<'static>,
        Address,
        Address,
        RegistryHelper,
        BytesN<32>,
    ) {
        env.ledger().set_timestamp(1735689600);
        let registry = RegistryHelper::deploy(env);

        let admin = Address::generate(env);
        let verifier = Address::generate(env);
        let issuer = Address::generate(env);
        let retirement = Address::generate(env);
        registry.initialize(&admin, &retirement, 1);

        let nonce = registry.get_nonce(&admin);
        registry.register_verifier(&admin, &verifier, nonce);

        let anonce = registry.get_nonce(&admin);
        registry.register_issuer(&admin, &issuer, anonce);
        let anonce2 = registry.get_nonce(&admin);
        registry.register_methodology(
            &admin,
            &String::from_str(env, "VCS"),
            &String::from_str(env, "Verified Carbon Standard"),
            anonce2,
        );
        registry.register_project(
            &admin,
            &String::from_str(env, "PROJ-001"),
            &String::from_str(env, "Test Project"),
            &String::from_str(env, "Desc"),
            &String::from_str(env, "NG"),
        );

        let inonce = registry.get_nonce(&issuer);
        let credit_id = registry.submit_credit(
            &issuer,
            &String::from_str(env, "PROJ-001"),
            2024,
            &String::from_str(env, "VCS"),
            &String::from_str(env, "NG"),
            1_000_000,
            &String::from_str(env, "bafybei123"),
            inonce,
        );
        let vnonce = registry.get_nonce(&verifier);
        registry.approve_and_mint(&verifier, &credit_id, vnonce);

        let marketplace_id = env.register(Marketplace, ());
        let client = MarketplaceClient::new(env, &marketplace_id);
        let mp_admin = Address::generate(env);
        // Use a placeholder token address for tests that do not exercise buy_offer.
        // Tests that call buy_offer must use setup_with_token instead, which properly
        // initialises the marketplace with the real token address (#691).
        let placeholder_token = Address::generate(env);
        client.initialize(&mp_admin, &0, &registry.id, &placeholder_token);
        let seller = Address::generate(env);
        // Transfer credit from issuer to seller so seller can create offers
        let transfer_nonce = registry.get_nonce(&issuer);
        registry.transfer_credit(&issuer, &seller, &credit_id, transfer_nonce);
        (client, seller, mp_admin, registry, credit_id)
    }

    #[test]
    fn test_create_offer() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(offer_id, 0);
        let offer = client.get_offer(&offer_id);
        assert!(offer.active);
        assert_eq!(offer.price_xlm, 10_000_000);
        assert_eq!(offer.min_purchase_tonnes, None);
    }

    #[test]
    fn test_minimum_offer_rejects_invalid_bounds_before_escrow() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id) = setup_with_registry(&env);
        let nonce = client.get_nonce(&seller);
        for minimum in [0, -100_000, 100_001, 1_100_000] {
            assert_eq!(
                client.try_create_offer_with_minimum(
                    &seller,
                    &credit_id,
                    &10_000_000,
                    &AssetType::Native,
                    &1_000_000,
                    &registry.id,
                    &None,
                    &Some(minimum),
                    &nonce,
                ),
                Err(Ok(MarketplaceError::InvalidTonnes))
            );
            assert_eq!(client.get_nonce(&seller), nonce);
            assert_eq!(registry.get_credit(&credit_id).owner, seller);
            assert_eq!(client.offer_count(), 0);
        }
        let id = client.create_offer_with_minimum(
            &seller,
            &credit_id,
            &10_000_000,
            &AssetType::Native,
            &1_000_000,
            &registry.id,
            &None,
            &Some(1_000_000),
            &nonce,
        );
        assert_eq!(client.get_offer(&id).min_purchase_tonnes, Some(1_000_000));
    }

    #[test]
    fn test_minimum_purchases_reject_below_and_fill_at_or_above_minimum() {
        for (quantity, minimum) in [(300_000, 300_000), (600_000, 200_000)] {
            let env = Env::default();
            env.mock_all_auths();
            let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
            let buyer = Address::generate(&env);
            token.set_balance(&buyer, &20_000_000);
            let id = client.create_offer_with_minimum(
                &seller,
                &credit_id,
                &10_000_000,
                &AssetType::Native,
                &1_000_000,
                &registry.id,
                &None,
                &Some(minimum),
                &client.get_nonce(&seller),
            );
            let offer = client.get_offer(&id);
            let nonce = client.get_nonce(&buyer);
            assert_eq!(
                client.try_buy_offer_quantity(
                    &buyer,
                    &id,
                    &registry.id,
                    &token.address,
                    &(minimum - 100_000),
                    &nonce,
                ),
                Err(Ok(MarketplaceError::BelowMinimumQuantity))
            );
            assert_eq!(client.get_nonce(&buyer), nonce);
            assert_eq!(client.get_offer(&id), offer);
            assert_eq!(token.balance(&buyer), 20_000_000);
            assert_eq!(token.balance(&seller), 0);
            // A fill that strands less than the minimum is rejected too.
            assert_eq!(
                client.try_buy_offer_quantity(
                    &buyer,
                    &id,
                    &registry.id,
                    &token.address,
                    &900_000,
                    &nonce,
                ),
                Err(Ok(MarketplaceError::BelowMinimumQuantity))
            );

            client.buy_offer_quantity(&buyer, &id, &registry.id, &token.address, &quantity, &nonce);
            let remaining = client.get_offer(&id);
            assert!(remaining.active);
            assert_eq!(remaining.tonnes, 1_000_000 - quantity);
            assert_eq!(remaining.price_amount, 10_000_000 - quantity * 10);
            assert_eq!(remaining.price_xlm, remaining.price_amount);
            assert_eq!(remaining.min_purchase_tonnes, Some(minimum));
            assert_ne!(remaining.credit_id, credit_id);
            assert_eq!(
                registry.get_credit(&remaining.credit_id).owner,
                client.address
            );
            assert_eq!(
                registry.get_credit(&remaining.credit_id).tonnes,
                remaining.tonnes
            );
            let owned: Vec<BytesN<32>> = env.invoke_contract(
                &registry.id,
                &Symbol::new(&env, "list_credits_by_owner"),
                (buyer.clone(),).into_val(&env),
            );
            assert_eq!(owned.len(), 1);
            assert_eq!(registry.get_credit(&owned.get(0).unwrap()).tonnes, quantity);
            assert_eq!(token.balance(&seller), quantity * 10);
            assert_eq!(active_offer_count(&env, &client), 1);
            assert_eq!(client.get_offer_by_credit_id(&credit_id), None);
            assert_eq!(
                client.get_offer_by_credit_id(&remaining.credit_id),
                Some(id)
            );
            // The original whole-offer entry point also enforces the minimum.
            client.buy_offer(
                &buyer,
                &id,
                &registry.id,
                &token.address,
                &client.get_nonce(&buyer),
            );
            assert!(!client.get_offer(&id).active);
            assert!(client.get_active_offers().is_empty());
            assert_eq!(active_offer_count(&env, &client), 0);
            assert_eq!(token.balance(&seller), 10_000_000);
            assert_eq!(token.balance(&buyer), 10_000_000);
        }
    }

    #[test]
    fn test_partial_fill_rounds_payment_and_cancellation_returns_remainder() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &101);
        let id = client.create_offer_with_minimum(
            &seller,
            &credit_id,
            &101,
            &AssetType::Native,
            &1_000_000,
            &registry.id,
            &None,
            &None,
            &client.get_nonce(&seller),
        );
        client.buy_offer_quantity(&buyer, &id, &registry.id, &token.address, &300_000, &0);
        assert_eq!(token.balance(&seller), 31);
        let remaining = client.get_offer(&id);
        assert_eq!(remaining.price_amount, 70);
        assert_eq!(remaining.tonnes, 700_000);
        client.cancel_offer(&seller, &id, &registry.id, &client.get_nonce(&seller));
        assert_eq!(registry.get_credit(&remaining.credit_id).owner, seller);
        assert_eq!(registry.get_credit(&remaining.credit_id).tonnes, 700_000);
        assert_eq!(active_offer_count(&env, &client), 0);
    }

    #[test]
    fn test_minimum_equal_to_offer_requires_full_purchase() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &10_000_000);
        let id = client.create_offer_with_minimum(
            &seller,
            &credit_id,
            &10_000_000,
            &AssetType::Native,
            &1_000_000,
            &registry.id,
            &None,
            &Some(1_000_000),
            &client.get_nonce(&seller),
        );
        assert_eq!(
            client.try_buy_offer_quantity(&buyer, &id, &registry.id, &token.address, &900_000, &0,),
            Err(Ok(MarketplaceError::BelowMinimumQuantity))
        );
        client.buy_offer_quantity(&buyer, &id, &registry.id, &token.address, &1_000_000, &0);
        assert_eq!(registry.get_credit(&credit_id).owner, buyer);
        assert!(!client.get_offer(&id).active);
    }

    #[test]
    fn test_partial_fill_rejects_invalid_quantity_and_rolls_back_registry_failure() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &10_000_000);
        let id = client.create_offer_with_minimum(
            &seller,
            &credit_id,
            &10_000_000,
            &AssetType::Native,
            &1_000_000,
            &registry.id,
            &None,
            &Some(200_000),
            &client.get_nonce(&seller),
        );
        let offer = client.get_offer(&id);
        for quantity in [0, -100_000, 200_001, 1_100_000] {
            assert_eq!(
                client.try_buy_offer_quantity(
                    &buyer,
                    &id,
                    &registry.id,
                    &token.address,
                    &quantity,
                    &0,
                ),
                Err(Ok(MarketplaceError::InvalidTonnes))
            );
        }
        // A failed vintage check occurs after the payment and split. The entire
        // invocation must roll back, including those cross-contract changes.
        let admin: Address = env.as_contract(&registry.id, || {
            env.storage()
                .instance()
                .get(&carbonchain_credit_registry::types::DataKey::Admin)
                .unwrap()
        });
        let _: () = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "update_max_vintage_age"),
            (admin.clone(), 0u32, registry.get_nonce(&admin)).into_val(&env),
        );
        let total_before: u64 = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "get_credit_count"),
            Vec::new(&env),
        );
        assert!(client
            .try_buy_offer_quantity(&buyer, &id, &registry.id, &token.address, &300_000, &0,)
            .is_err());
        assert_eq!(client.get_offer(&id), offer);
        assert_eq!(client.get_nonce(&buyer), 0);
        assert_eq!(registry.get_credit(&credit_id).owner, client.address);
        assert_eq!(
            registry.get_credit(&credit_id).status,
            carbonchain_credit_registry::types::CreditStatus::Active
        );
        let total_after: u64 = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "get_credit_count"),
            Vec::new(&env),
        );
        assert_eq!(total_after, total_before);
        assert_eq!(token.balance(&buyer), 10_000_000);
        assert_eq!(token.balance(&seller), 0);
        assert_eq!(active_offer_count(&env, &client), 1);
    }

    #[test]
    fn test_partial_fill_expiry_sweep_returns_unsold_credit() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &10_000_000);
        let expiry = env.ledger().timestamp() + 10;
        let id = client.create_offer_with_minimum(
            &seller,
            &credit_id,
            &10_000_000,
            &AssetType::Native,
            &1_000_000,
            &registry.id,
            &Some(expiry),
            &Some(200_000),
            &client.get_nonce(&seller),
        );
        client.buy_offer_quantity(&buyer, &id, &registry.id, &token.address, &300_000, &0);
        let remainder = client.get_offer(&id);
        env.ledger().set_timestamp(expiry + 1);
        assert_eq!(client.sweep_expired_offers(&buyer, &25), 1);
        assert_eq!(registry.get_credit(&remainder.credit_id).owner, seller);
        assert_eq!(registry.get_credit(&remainder.credit_id).tonnes, 700_000);
        assert_eq!(token.balance(&seller), 3_000_000);
        assert_eq!(client.get_offer_by_credit_id(&remainder.credit_id), None);
        assert_eq!(active_offer_count(&env, &client), 0);
    }

    #[test]
    fn test_legacy_offer_without_optional_fields_remains_readable_and_buyable() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &10_000_000);
        let id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &1_000_000,
            &registry.id,
            &None,
            &client.get_nonce(&seller),
        );
        env.as_contract(&client.address, || {
            let mut fields: Map<Symbol, Val> =
                env.storage().persistent().get(&DataKey::Offer(id)).unwrap();
            fields.remove(Symbol::new(&env, "min_purchase_tonnes"));
            fields.remove(Symbol::new(&env, "lockup_until"));
            env.storage().persistent().set(&DataKey::Offer(id), &fields);
        });
        let offer = client.get_offer(&id);
        assert_eq!(offer.min_purchase_tonnes, None);
        assert_eq!(offer.lockup_until, None);
        assert!(client.list_active_offers(&0, &25).contains(id));
        client.buy_offer(&buyer, &id, &registry.id, &token.address, &0);
        assert_eq!(registry.get_credit(&credit_id).owner, buyer);
        assert!(!client.get_offer(&id).active);
    }

    #[test]
    fn test_lockup_blocks_cancellation_until_expired() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(100);
        let (client, seller, _, registry, credit_id) = setup_with_registry(&env);
        let lockup_ledgers = 50u64;
        let offer_id = client.create_offer_with_lockup(
            &seller,
            &credit_id,
            &10_000_000,
            &AssetType::Native,
            &500_000,
            &registry.id,
            &None,
            &None,
            &Some(lockup_ledgers),
            &client.get_nonce(&seller),
        );
        assert_eq!(client.get_offer(&offer_id).lockup_until, Some(150));

        let nonce = client.get_nonce(&seller);
        assert_eq!(
            client.try_cancel_offer(&seller, &offer_id, &registry.id, &nonce),
            Err(Ok(MarketplaceError::OfferLocked))
        );
        assert_eq!(client.get_nonce(&seller), nonce);
        assert!(client.get_offer(&offer_id).active);

        env.ledger().set_sequence_number(150);
        client.cancel_offer(&seller, &offer_id, &registry.id, &nonce);
        assert!(!client.get_offer(&offer_id).active);
    }

    #[test]
    fn test_create_offer_with_lockup_rejects_above_upper_bound() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id) = setup_with_registry(&env);
        let nonce = client.get_nonce(&seller);
        let result = client.try_create_offer_with_lockup(
            &seller,
            &credit_id,
            &10_000_000,
            &AssetType::Native,
            &500_000,
            &registry.id,
            &None,
            &None,
            &Some(MAX_LOCKUP_LEDGERS + 1),
            &nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidLockup)));
        assert_eq!(client.get_nonce(&seller), nonce);
        assert_eq!(registry.get_credit(&credit_id).owner, seller);
        assert_eq!(client.offer_count(), 0);
    }

    #[test]
    fn test_sweep_expired_offers_returns_escrow_and_compacts_indexes() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id) = setup_with_registry(&env);
        let expires_at = env.ledger().timestamp() + 10;
        let id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &1_000_000,
            &registry.id,
            &Some(expires_at),
            &client.get_nonce(&seller),
        );
        let caller = Address::generate(&env);
        env.ledger().set_timestamp(expires_at);
        assert_eq!(client.sweep_expired_offers(&caller, &25), 0);
        assert!(client.get_offer(&id).active);
        env.ledger().set_timestamp(expires_at + 1);
        assert_eq!(client.sweep_expired_offers(&caller, &0), 0);
        assert_eq!(client.sweep_expired_offers(&caller, &1), 1);
        let event = OfferExpired {
            caller: caller.clone(),
            offer_id: id,
            seller: seller.clone(),
            reclaimable: false,
        };
        let events = env.events().all();
        assert!(events
            .events()
            .contains(&event.to_xdr(&env, &client.address)));
        assert!(client.get_active_offers().is_empty());
        assert!(!client.get_offer(&id).active);
        assert_eq!(registry.get_credit(&credit_id).owner, seller);
        assert_eq!(client.get_offer_by_credit_id(&credit_id), None);
        assert!(!client.is_escrow_reclaimable(&id));
        assert_eq!(active_offer_count(&env, &client), 0);
        assert_eq!(client.sweep_expired_offers(&caller, &25), 0);
        env.as_contract(&client.address, || {
            assert!(!env.storage().persistent().has(&DataKey::EscrowedAmount(id)));
        });
    }

    #[test]
    fn test_sweep_bounds_inspections_and_reaches_expired_offers() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        let (client, seller, _, _, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        // Seed a large index without paying for unrelated credit issuance.
        env.as_contract(&client.address, || {
            let mut ids = Vec::new(&env);
            for id in 0..60u64 {
                let offer = Offer {
                    seller: seller.clone(),
                    credit_id: credit_id.clone(),
                    price_xlm: 1,
                    price_amount: 1,
                    price_asset: AssetType::Native,
                    tonnes: 1_000_000,
                    active: true,
                    created_at: now,
                    expires_at: if id < 15 {
                        None
                    } else if id < 30 {
                        Some(now + 1)
                    } else {
                        Some(now - 1)
                    },
                    min_purchase_tonnes: None,
                    lockup_until: None,
                };
                env.storage().persistent().set(&DataKey::Offer(id), &offer);
                ids.push_back(id);
            }
            env.storage().persistent().set(&DataKey::ActiveOffers, &ids);
            env.storage()
                .persistent()
                .set(&DataKey::ActiveOffersCount, &60u64);
        });
        let caller = Address::generate(&env);
        assert_eq!(client.sweep_expired_offers(&caller, &u32::MAX), 0);
        assert_eq!(client.sweep_expired_offers(&caller, &u32::MAX), 20);
        assert_eq!(client.sweep_expired_offers(&caller, &u32::MAX), 10);
        assert_eq!(client.get_active_offers().len(), 30);
        for id in 0..30u64 {
            assert!(client.get_offer(&id).active);
        }
        for id in 30..60u64 {
            assert!(client.is_escrow_reclaimable(&id));
        }
        assert_eq!(active_offer_count(&env, &client), 30);
    }

    #[test]
    fn test_sweep_preserves_rejected_escrow_and_seller_can_retry() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id) = setup_with_registry(&env);
        let expires_at = env.ledger().timestamp() + 10;
        let id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &1_000_000,
            &registry.id,
            &Some(expires_at),
            &client.get_nonce(&seller),
        );
        // Pause the registry to force an escrow refund failure.
        let registry_admin: Address = env.as_contract(&registry.id, || {
            env.storage()
                .instance()
                .get(&carbonchain_credit_registry::types::DataKey::Admin)
                .unwrap()
        });
        let _: () = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "pause"),
            (registry_admin.clone(),).into_val(&env),
        );
        env.ledger().set_timestamp(expires_at + 1);
        let caller = Address::generate(&env);
        assert_eq!(client.sweep_expired_offers(&caller, &25), 1);
        assert!(client.is_escrow_reclaimable(&id));
        assert_eq!(registry.get_credit(&credit_id).owner, client.address);
        assert_eq!(
            client.try_reclaim_expired_offer(&caller, &id, &client.get_nonce(&caller)),
            Err(Ok(MarketplaceError::Unauthorized))
        );
        assert_eq!(
            client.try_reclaim_expired_offer(&seller, &id, &client.get_nonce(&seller)),
            Err(Ok(MarketplaceError::EscrowFailed))
        );
        assert!(client.is_escrow_reclaimable(&id));
        let _: () = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "unpause"),
            (registry_admin,).into_val(&env),
        );
        client.reclaim_expired_offer(&seller, &id, &client.get_nonce(&seller));
        assert_eq!(registry.get_credit(&credit_id).owner, seller);
        assert!(!client.is_escrow_reclaimable(&id));
    }

    #[test]
    fn test_sweep_flags_vintage_expired_escrow_for_reclamation() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id) = setup_with_registry(&env);
        let expiry = env.ledger().timestamp() + 10;
        let id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &1_000_000,
            &registry.id,
            &Some(expiry),
            &client.get_nonce(&seller),
        );
        let admin: Address = env.as_contract(&registry.id, || {
            env.storage()
                .instance()
                .get(&carbonchain_credit_registry::types::DataKey::Admin)
                .unwrap()
        });
        let _: () = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "update_max_vintage_age"),
            (admin.clone(), 0u32, registry.get_nonce(&admin)).into_val(&env),
        );
        env.ledger().set_timestamp(expiry + 1);
        assert_eq!(
            client.sweep_expired_offers(&Address::generate(&env), &25),
            1
        );
        assert!(client.get_active_offers().is_empty());
        assert!(client.is_escrow_reclaimable(&id));
        assert_eq!(registry.get_credit(&credit_id).owner, client.address);
        let _: () = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "update_max_vintage_age"),
            (admin.clone(), 1u32, registry.get_nonce(&admin)).into_val(&env),
        );
        client.reclaim_expired_offer(&seller, &id, &client.get_nonce(&seller));
        assert_eq!(registry.get_credit(&credit_id).owner, seller);
        assert!(!client.is_escrow_reclaimable(&id));
    }

    #[test]
    fn test_sweep_flags_escrow_when_registry_nonce_lookup_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id) = setup_with_registry(&env);
        let expiry = env.ledger().timestamp() + 10;
        let id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &1_000_000,
            &registry.id,
            &Some(expiry),
            &client.get_nonce(&seller),
        );
        env.as_contract(&client.address, || {
            env.storage()
                .instance()
                .set(&DataKey::TrustedRegistry, &Address::generate(&env));
        });
        env.ledger().set_timestamp(expiry + 1);
        assert_eq!(
            client.sweep_expired_offers(&Address::generate(&env), &25),
            1
        );
        assert!(client.is_escrow_reclaimable(&id));
        assert!(!client.get_offer(&id).active);
        assert_eq!(registry.get_credit(&credit_id).owner, client.address);
    }

    #[test]
    fn test_cancel_offer() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2);
        assert!(!client.get_offer(&offer_id).active);
    }

    #[test]
    fn test_double_listing_prevention() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let _offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let seller_nonce2 = client.get_nonce(&seller);
        assert!(client
            .try_create_offer(
                &seller,
                &credit_id,
                &20_000_000,
                &250_000,
                &registry.id,
                &None,
                &seller_nonce2
            )
            .is_err());
    }

    #[test]
    fn test_cancel_offer_returns_credit_to_seller() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let credit = registry.get_credit(&credit_id);
        assert_ne!(credit.owner, seller);
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2);
        let credit = registry.get_credit(&credit_id);
        assert_eq!(credit.owner, seller);
    }

    #[test]
    fn test_cancel_already_closed_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2);
        let seller_nonce3 = client.get_nonce(&seller);
        assert!(client
            .try_cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce3)
            .is_err());
    }

    #[test]
    fn test_invalid_price_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        assert!(client
            .try_create_offer(
                &seller,
                &credit_id,
                &0,
                &500_000,
                &registry.id,
                &None,
                &seller_nonce
            )
            .is_err());
    }

    #[test]
    fn test_negative_price_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        assert!(client
            .try_create_offer(
                &seller,
                &credit_id,
                &-1,
                &500_000,
                &registry.id,
                &None,
                &seller_nonce
            )
            .is_err());
    }

    #[test]
    fn test_zero_tonnes_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let result = client.try_create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &0,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidTonnes)));
    }

    #[test]
    fn test_negative_tonnes_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let result = client.try_create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &-100_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidTonnes)));
    }

    #[test]
    fn test_tonnes_multiple_of_100000_succeeds() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &100_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(offer_id, 0);
    }

    #[test]
    fn test_tonnes_not_multiple_of_100000_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let result = client.try_create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &99_999,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidTonnes)));
    }

    #[test]
    fn test_get_offers_by_seller() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        // Cancel first offer to return credit, then create another
        let seller_nonce_cancel = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &seller_nonce_cancel);
        let seller_nonce2 = client.get_nonce(&seller);
        client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &200_000,
            &registry.id,
            &None,
            &seller_nonce2,
        );
        assert_eq!(client.get_offers_by_seller(&seller).len(), 2);
    }

    #[test]
    fn test_offer_count() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        // Cancel first offer to return credit, then create another
        let seller_nonce_cancel = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &seller_nonce_cancel);
        let seller_nonce2 = client.get_nonce(&seller);
        client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &200_000,
            &registry.id,
            &None,
            &seller_nonce2,
        );
        assert_eq!(client.offer_count(), 2);
    }

    #[test]
    fn test_unauthorized_cancel_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let other = Address::generate(&env);
        let ononce = client.get_nonce(&other);
        assert!(client
            .try_cancel_offer(&other, &offer_id, &registry.id, &ononce)
            .is_err());
    }

    // ── get_active_offers_by_seller tests ────────────────────────────────────

    #[test]
    fn test_get_active_offers_by_seller_filters_cancelled() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        // Cancel the first offer to return credit, then create a second one.
        let seller_nonce_cancel = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &seller_nonce_cancel);
        let seller_nonce2 = client.get_nonce(&seller);
        let id1 = client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce2,
        );
        // get_offers_by_seller still returns both.
        assert_eq!(client.get_offers_by_seller(&seller).len(), 2);
        // get_active_offers_by_seller must return only the open one.
        let active = client.get_active_offers_by_seller(&seller);
        assert_eq!(active.len(), 1);
        assert_eq!(active.get(0).unwrap(), id1);
    }

    #[test]
    fn test_get_active_offers_by_seller_empty_when_all_cancelled() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &seller_nonce2);
        assert_eq!(client.get_active_offers_by_seller(&seller).len(), 0);
    }

    // ── Pause tests ──────────────────────────────────────────────────────────

    #[test]
    fn test_pause_blocks_create_offer() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        client.pause(&admin);
        assert!(client.paused());
        let seller_nonce = client.get_nonce(&seller);
        assert!(client
            .try_create_offer(
                &seller,
                &credit_id,
                &10_000_000,
                &500_000,
                &registry.id,
                &None,
                &seller_nonce
            )
            .is_err());
    }

    #[test]
    fn test_unpause_restores_create_offer() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        client.pause(&admin);
        client.unpause(&admin);
        assert!(!client.paused());
        let seller_nonce = client.get_nonce(&seller);
        assert!(client
            .try_create_offer(
                &seller,
                &credit_id,
                &10_000_000,
                &500_000,
                &registry.id,
                &None,
                &seller_nonce
            )
            .is_ok());
    }

    #[test]
    fn test_pause_blocks_cancel_offer() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        client.pause(&admin);
        let seller_nonce2 = client.get_nonce(&seller);
        assert!(client
            .try_cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2)
            .is_err());
    }

    #[test]
    fn test_non_admin_cannot_pause() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _, _, _) = setup_with_registry(&env);
        let rando = Address::generate(&env);
        assert!(client.try_pause(&rando).is_err());
    }

    #[test]
    fn test_cancel_offer_clears_escrow() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let price = 10_000_000i128;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert!(client.get_offer(&offer_id).active);
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2);
        assert!(!client.get_offer(&offer_id).active);
    }

    #[test]
    fn test_cancel_offer_refund_lifecycle() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let price = 15_000_000i128;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let offer_before = client.get_offer(&offer_id);
        assert!(offer_before.active);
        assert_eq!(offer_before.price_xlm, price);
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2);
        let offer_after = client.get_offer(&offer_id);
        assert!(!offer_after.active);
    }

    // ── Issue #235: tonnes > credit.tonnes must be rejected ─────────────────

    #[test]
    fn test_create_offer_over_credit_tonnes_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        // credit has 1_000_000 units; try to list 2_000_000
        let seller_nonce = client.get_nonce(&seller);
        let result = client.try_create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &2_000_000, // more than credit.tonnes
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidTonnes)));
    }

    // ── Issue #238: AlreadyInitialized on double-call ────────────────────────

    #[test]
    fn test_double_initialize_returns_already_initialized() {
        let env = Env::default();
        env.mock_all_auths();
        let marketplace_id = env.register(Marketplace, ());
        let client = MarketplaceClient::new(&env, &marketplace_id);
        let admin = Address::generate(&env);
        let registry_addr = Address::generate(&env);
        let token_addr = Address::generate(&env);
        client.initialize(&admin, &0, &registry_addr, &token_addr);
        let result = client.try_initialize(&admin, &0, &registry_addr, &token_addr);
        assert_eq!(result, Err(Ok(MarketplaceError::AlreadyInitialized)));
    }

    // ── Issue #236: get_offer marks offer inactive on expiry ─────────────────

    #[test]
    fn test_get_offer_marks_inactive_on_expiry() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        let expires_at = now + 100;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &seller_nonce,
        );
        // Advance time past expiry
        env.ledger().set_timestamp(expires_at + 1);
        // get_offer should return OfferExpired
        assert_eq!(
            client.try_get_offer(&offer_id),
            Err(Ok(MarketplaceError::OfferExpired))
        );
        // Offer must now be inactive — no longer in active_offers listing
        assert_eq!(client.get_active_offers_by_seller(&seller).len(), 0);
    }

    // ── Issue #237: update_offer_price ───────────────────────────────────────

    #[test]
    fn test_update_offer_price_succeeds() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let seller_nonce2 = client.get_nonce(&seller);
        client.update_offer_price(&seller, &offer_id, &20_000_000, &seller_nonce2);
        let offer = client.get_offer(&offer_id);
        assert_eq!(offer.price_xlm, 20_000_000);
    }

    #[test]
    fn test_update_offer_price_below_min_fails() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1735689600);
        let marketplace_id = env.register(Marketplace, ());
        let client = MarketplaceClient::new(&env, &marketplace_id);
        let admin = Address::generate(&env);
        let registry = RegistryHelper::deploy(&env);
        let verifier = Address::generate(&env);
        let issuer = Address::generate(&env);
        let retirement = Address::generate(&env);
        registry.initialize(&admin, &retirement, 1);
        let nonce = registry.get_nonce(&admin);
        registry.register_verifier(&admin, &verifier, nonce);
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
            &String::from_str(&env, "PROJ-001"),
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
            &String::from_str(&env, "NG"),
        );
        let inonce = registry.get_nonce(&issuer);
        let credit_id = registry.submit_credit(
            &issuer,
            &String::from_str(&env, "PROJ-001"),
            2024,
            &String::from_str(&env, "VCS"),
            &String::from_str(&env, "NG"),
            1_000_000,
            &String::from_str(&env, "bafybei123"),
            inonce,
        );
        let vnonce = registry.get_nonce(&verifier);
        registry.approve_and_mint(&verifier, &credit_id, vnonce);
        let seller = Address::generate(&env);
        let tnonce = registry.get_nonce(&issuer);
        registry.transfer_credit(&issuer, &seller, &credit_id, tnonce);
        // #692/#691: initialize must now receive registry_id and token_id
        let placeholder_token = Address::generate(&env);
        client.initialize(&admin, &5_000_000, &registry.id, &placeholder_token); // min_price = 5_000_000
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let seller_nonce2 = client.get_nonce(&seller);
        assert_eq!(
            client.try_update_offer_price(&seller, &offer_id, &1_000_000, &seller_nonce2),
            Err(Ok(MarketplaceError::InvalidPrice))
        );
    }

    #[test]
    fn test_update_offer_price_unauthorized_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let other = Address::generate(&env);
        let ononce = client.get_nonce(&other);
        assert!(client
            .try_update_offer_price(&other, &offer_id, &20_000_000, &ononce)
            .is_err());
    }

    // ── Issue #239: list_active_offers global paginated index ────────────────

    #[test]
    fn test_list_active_offers_pagination() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let page0 = client.list_active_offers(&0, &50);
        assert_eq!(page0.len(), 1);
        assert_eq!(page0.get(0).unwrap(), offer_id);
        // page 1 should be empty
        let page1 = client.list_active_offers(&1, &50);
        assert_eq!(page1.len(), 0);
    }

    #[test]
    fn test_list_active_offers_removed_on_cancel() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(client.list_active_offers(&0, &50).len(), 1);
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2);
        assert_eq!(client.list_active_offers(&0, &50).len(), 0);
    }

    #[test]
    fn test_list_active_offers_page_size_capped_at_50() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, _admin, _registry, _credit_id) = setup_with_registry(&env);
        // With no offers, page_size=100 should return empty (capped at 50, but still 0 items)
        let result = client.list_active_offers(&0, &100);
        assert_eq!(result.len(), 0);
    }

    #[test]
    fn test_list_active_offers_pagination_boundaries() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let registry_client =
            carbonchain_credit_registry::CreditRegistryClient::new(&env, &registry.id);

        let split_nonce = registry_client.get_nonce(&seller);
        let (credit_1, remaining) =
            registry_client.split_credit(&seller, &credit_id, &300_000, &split_nonce);
        let split_nonce = registry_client.get_nonce(&seller);
        let (credit_2, credit_3) =
            registry_client.split_credit(&seller, &remaining, &400_000, &split_nonce);

        let credits = [credit_1, credit_2, credit_3];
        let mut offer_ids = [0u64; 3];
        for (index, credit) in credits.iter().enumerate() {
            let nonce = client.get_nonce(&seller);
            offer_ids[index] = client.create_offer(
                &seller,
                credit,
                &10_000_000,
                &100_000,
                &registry.id,
                &None,
                &nonce,
            );
        }

        let first_page = client.list_active_offers(&0, &2);
        assert_eq!(first_page.len(), 2);
        assert_eq!(first_page.get(0).unwrap(), offer_ids[0]);
        assert_eq!(first_page.get(1).unwrap(), offer_ids[1]);

        let second_page = client.list_active_offers(&1, &2);
        assert_eq!(second_page.len(), 1);
        assert_eq!(second_page.get(0).unwrap(), offer_ids[2]);

        let second_page_single = client.list_active_offers(&1, &1);
        assert_eq!(second_page_single.len(), 1);
        assert_eq!(second_page_single.get(0).unwrap(), offer_ids[1]);

        assert!(client.list_active_offers(&3, &1).is_empty());
    }

    #[test]
    fn test_pagination_overflow_and_zero_page_size() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, _registry, _credit_id) = setup_with_registry(&env);

        for (page, page_size) in [(u32::MAX, 1), (u32::MAX, 0), (u32::MAX, u32::MAX), (0, 0)] {
            assert!(client.list_active_offers(&page, &page_size).is_empty());
            assert!(client
                .list_offers_by_seller_paginated(&seller, &page, &page_size)
                .is_empty());
            assert!(client
                .list_active_offers_by_seller(&seller, &page, &page_size)
                .is_empty());
        }
    }

    // ── Issue #497: get_active_offers / get_active_offers_paginated tests ────

    #[test]
    fn test_get_active_offers_returns_all_ids() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let all = client.get_active_offers();
        // Should contain the newly created offer
        assert_eq!(all.len(), 1);
        assert_eq!(all.get(0).unwrap(), offer_id);
    }

    #[test]
    fn test_get_active_offers_paginated_returns_first_page() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let page0 = client.get_active_offers_paginated(&0, &50);
        assert_eq!(page0.len(), 1);
        assert_eq!(page0.get(0).unwrap(), offer_id);
        // page 1 should be empty
        let page1 = client.get_active_offers_paginated(&1, &50);
        assert_eq!(page1.len(), 0);
    }

    #[test]
    fn test_get_active_offers_paginated_page_size_capped() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, _admin, _registry, _credit_id) = setup_with_registry(&env);
        // page_size=100 should be capped to 50 (but still 0 items with no offers)
        let result = client.get_active_offers_paginated(&0, &100);
        assert_eq!(result.len(), 0);
    }

    // ── Issue #480: buy_offer tests ──────────────────────────────────────────

    /// Mock token contract that records calls and supports `balance` + `transfer`.
    /// Used exclusively in buy_offer tests.
    mod token_mock {
        use soroban_sdk::{contract, contractimpl, symbol_short, Address, Env};

        #[contract]
        pub struct MockToken;

        #[contractimpl]
        impl MockToken {
            /// Seed the mock balance for an address.
            pub fn set_balance(env: Env, addr: Address, amount: i128) {
                env.storage().persistent().set(&addr, &amount);
            }

            pub fn transfers(env: Env) -> u32 {
                env.storage()
                    .instance()
                    .get(&symbol_short!("transfers"))
                    .unwrap_or(0)
            }

            /// Native token `balance` interface.
            pub fn balance(env: Env, addr: Address) -> i128 {
                env.storage().persistent().get(&addr).unwrap_or(0i128)
            }

            /// Native token `transfer` interface.
            /// Subtracts from sender, adds to recipient.  Panics if sender has insufficient funds.
            pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
                let count = Self::transfers(env.clone());
                env.storage()
                    .instance()
                    .set(&symbol_short!("transfers"), &(count + 1));
                let from_bal: i128 = env.storage().persistent().get(&from).unwrap_or(0);
                if from_bal < amount {
                    panic!("insufficient balance");
                }
                env.storage().persistent().set(&from, &(from_bal - amount));
                let to_bal: i128 = env.storage().persistent().get(&to).unwrap_or(0);
                env.storage().persistent().set(&to, &(to_bal + amount));
            }
        }
    }

    use token_mock::MockToken;
    use token_mock::MockTokenClient;

    fn setup_with_token(
        env: &Env,
    ) -> (
        MarketplaceClient<'static>,
        Address,
        Address,
        RegistryHelper,
        BytesN<32>,
        MockTokenClient<'static>,
    ) {
        // We must register the token BEFORE calling initialize so we can pass
        // its address as the allowed payment token (#691).  Therefore we cannot
        // reuse setup_with_registry here — we build everything from scratch.
        env.ledger().set_timestamp(1735689600);
        let registry = RegistryHelper::deploy(env);

        let admin = Address::generate(env);
        let verifier = Address::generate(env);
        let issuer = Address::generate(env);
        let retirement = Address::generate(env);
        registry.initialize(&admin, &retirement, 1);

        let nonce = registry.get_nonce(&admin);
        registry.register_verifier(&admin, &verifier, nonce);
        let anonce = registry.get_nonce(&admin);
        registry.register_issuer(&admin, &issuer, anonce);
        let anonce2 = registry.get_nonce(&admin);
        registry.register_methodology(
            &admin,
            &String::from_str(env, "VCS"),
            &String::from_str(env, "Verified Carbon Standard"),
            anonce2,
        );
        registry.register_project(
            &admin,
            &String::from_str(env, "PROJ-001"),
            &String::from_str(env, "Test Project"),
            &String::from_str(env, "Desc"),
            &String::from_str(env, "NG"),
        );

        let inonce = registry.get_nonce(&issuer);
        let credit_id = registry.submit_credit(
            &issuer,
            &String::from_str(env, "PROJ-001"),
            2024,
            &String::from_str(env, "VCS"),
            &String::from_str(env, "NG"),
            1_000_000,
            &String::from_str(env, "bafybei123"),
            inonce,
        );
        let vnonce = registry.get_nonce(&verifier);
        registry.approve_and_mint(&verifier, &credit_id, vnonce);

        // Register the mock token first so its address is known at marketplace init.
        let token_contract_id = env.register(MockToken, ());
        let token = MockTokenClient::new(env, &token_contract_id);

        let marketplace_id = env.register(Marketplace, ());
        let client = MarketplaceClient::new(env, &marketplace_id);
        let mp_admin = Address::generate(env);
        // #691: pass the real token address so buy_offer validates it correctly.
        client.initialize(&mp_admin, &0, &registry.id, &token.address);

        let seller = Address::generate(env);
        let transfer_nonce = registry.get_nonce(&issuer);
        registry.transfer_credit(&issuer, &seller, &credit_id, transfer_nonce);

        (client, seller, mp_admin, registry, credit_id, token)
    }

    #[allow(dead_code)]
    fn set_credit_royalty(
        env: &Env,
        registry: &RegistryHelper,
        credit_id: &BytesN<32>,
        developer: Address,
        bps: u32,
    ) {
        env.as_contract(&registry.id, || {
            let mut credit =
                carbonchain_credit_registry::storage::get_credit(env, credit_id).unwrap();
            credit.developer_address = Some(developer);
            credit.developer_royalty_bps = bps;
            carbonchain_credit_registry::storage::set_credit(env, credit_id, &credit);
        });
    }

    #[test]
    fn test_buy_offer_insufficient_funds_returns_error() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, token) = setup_with_token(&env);

        // Seller creates offer at 10_000_000 stroops
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );

        // Buyer has only 5_000_000 stroops — not enough
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &5_000_000);

        let buyer_nonce = client.get_nonce(&buyer);
        let result = client.try_buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &buyer_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InsufficientFunds)));

        // Offer must still be active — no state was changed
        assert!(client.get_offer(&offer_id).active);
    }

    #[test]
    fn test_buy_offer_sufficient_funds_succeeds() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, token) = setup_with_token(&env);

        let price = 10_000_000i128;

        // Seller creates offer
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );

        // Buyer has exactly enough
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &price);

        let buyer_nonce = client.get_nonce(&buyer);
        let result = client.try_buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &buyer_nonce,
        );
        assert!(result.is_ok());

        // Offer should now be inactive (filled)
        assert!(!client.get_offer(&offer_id).active);

        // Only the listed volume belongs to the buyer; excess returns to the seller.
        let buyer_credits: Vec<BytesN<32>> = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "list_credits_by_owner"),
            (buyer.clone(),).into_val(&env),
        );
        let seller_credits: Vec<BytesN<32>> = env.invoke_contract(
            &registry.id,
            &Symbol::new(&env, "list_credits_by_owner"),
            (seller.clone(),).into_val(&env),
        );
        assert_eq!(buyer_credits.len(), 1);
        assert_eq!(seller_credits.len(), 1);
        assert_eq!(
            registry.get_credit(&buyer_credits.get(0).unwrap()).tonnes,
            500_000
        );
        assert_eq!(
            registry.get_credit(&seller_credits.get(0).unwrap()).tonnes,
            500_000
        );

        // Token should have moved: buyer -price, seller +price
        assert_eq!(token.balance(&buyer), 0);
        assert_eq!(token.balance(&seller), price);
    }

    #[test]
    fn test_offer_filled_event_emitted_on_full_fill() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
        let buyer = Address::generate(&env);
        let price = 10_000_000i128;
        token.set_balance(&buyer, &price);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &1_000_000,
            &registry.id,
            &None,
            &client.get_nonce(&seller),
        );

        client.buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &client.get_nonce(&buyer),
        );

        let expected = OfferFilled {
            buyer,
            seller,
            offer_id,
            price_xlm: price,
        };
        let events = env.events().all();
        assert!(events
            .events()
            .contains(&expected.to_xdr(&env, &client.address)));
        assert!(!client.get_offer(&offer_id).active);
    }

    #[test]
    fn test_offer_filled_event_emitted_on_partial_fill() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _, registry, credit_id, token) = setup_with_token(&env);
        let buyer = Address::generate(&env);
        let price = 10_000_000i128;
        token.set_balance(&buyer, &price);
        let offer_id = client.create_offer_with_minimum(
            &seller,
            &credit_id,
            &price,
            &AssetType::Native,
            &1_000_000,
            &registry.id,
            &None,
            &Some(100_000),
            &client.get_nonce(&seller),
        );

        client.buy_offer_quantity(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &400_000,
            &client.get_nonce(&buyer),
        );

        let expected = OfferFilled {
            buyer,
            seller,
            offer_id,
            price_xlm: 4_000_000,
        };
        let events = env.events().all();
        assert!(events
            .events()
            .contains(&expected.to_xdr(&env, &client.address)));
        let remaining = client.get_offer(&offer_id);
        assert!(remaining.active);
        assert_eq!(remaining.tonnes, 600_000);
    }

    #[test]
    fn test_buy_offer_removes_from_active_index() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, token) = setup_with_token(&env);

        let price = 10_000_000i128;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(client.list_active_offers(&0, &50).len(), 1);

        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &price);
        let buyer_nonce = client.get_nonce(&buyer);
        client.buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &buyer_nonce,
        );

        // Should be removed from active index after purchase
        assert_eq!(client.list_active_offers(&0, &50).len(), 0);
    }

    #[test]
    fn test_buy_offer_already_closed_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, token) = setup_with_token(&env);

        let price = 10_000_000i128;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );

        // First buyer purchases the offer
        let buyer1 = Address::generate(&env);
        token.set_balance(&buyer1, &price);
        let b1nonce = client.get_nonce(&buyer1);
        client.buy_offer(&buyer1, &offer_id, &registry.id, &token.address, &b1nonce);

        // Second buyer tries to buy the same (now closed) offer
        let buyer2 = Address::generate(&env);
        token.set_balance(&buyer2, &price);
        let b2nonce = client.get_nonce(&buyer2);
        let result =
            client.try_buy_offer(&buyer2, &offer_id, &registry.id, &token.address, &b2nonce);
        assert_eq!(result, Err(Ok(MarketplaceError::AlreadyClosed)));
    }

    #[test]
    fn test_buy_offer_expired_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, token) = setup_with_token(&env);

        let now = env.ledger().timestamp();
        let expires_at = now + 100;
        let price = 10_000_000i128;

        // Seller creates offer with expiration
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &seller_nonce,
        );

        // Fast-forward ledger timestamp past expiration
        env.ledger().set_timestamp(expires_at + 1);

        // Buyer attempts to buy expired offer
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &price);
        let buyer_nonce = client.get_nonce(&buyer);
        let result = client.try_buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &buyer_nonce,
        );

        // Should return OfferExpired error
        assert_eq!(result, Err(Ok(MarketplaceError::OfferExpired)));

        // Offer should still exist but buyer should not own the credit
        let credit = registry.get_credit(&credit_id);
        assert_ne!(credit.owner, buyer);
    }

    #[test]
    fn test_list_active_offers_filters_expired() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, _token) = setup_with_token(&env);

        let now = env.ledger().timestamp();
        let expires_at = now + 100;

        // Create offer with expiration
        let seller_nonce = client.get_nonce(&seller);
        let _offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &seller_nonce,
        );

        // Offer should appear in active list
        assert_eq!(client.list_active_offers(&0, &50).len(), 1);

        // Fast-forward past expiration
        env.ledger().set_timestamp(expires_at + 1);

        // Offer should no longer appear in active list
        assert_eq!(client.list_active_offers(&0, &50).len(), 0);
    }

    // ── Issue #698: all MarketplaceError codes must be in the 300–313 range ─

    #[test]
    fn test_error_codes_in_300_range() {
        // Verify every variant is within the documented 300-399 band so that
        // codes never collide with credit_registry (100-136), retirement
        // (200-210), or mrv_oracle (400-409).
        assert_eq!(MarketplaceError::OfferNotFound as u32, 300);
        assert_eq!(MarketplaceError::Unauthorized as u32, 301);
        assert_eq!(MarketplaceError::InvalidPrice as u32, 302);
        assert_eq!(MarketplaceError::InvalidTonnes as u32, 303);
        assert_eq!(MarketplaceError::AlreadyClosed as u32, 304);
        assert_eq!(MarketplaceError::CreditNotActive as u32, 305);
        assert_eq!(MarketplaceError::NotInitialized as u32, 306);
        assert_eq!(MarketplaceError::ContractPaused as u32, 307);
        assert_eq!(MarketplaceError::InvalidNonce as u32, 308);
        assert_eq!(MarketplaceError::OfferExpired as u32, 309);
        assert_eq!(MarketplaceError::Overflow as u32, 310);
        assert_eq!(MarketplaceError::AlreadyInitialized as u32, 311);
        assert_eq!(MarketplaceError::InsufficientFunds as u32, 312);
        assert_eq!(MarketplaceError::EscrowFailed as u32, 313);
        assert_eq!(MarketplaceError::CreditNotFound as u32, 314);
        assert_eq!(MarketplaceError::InvalidRegistry as u32, 315);
        assert_eq!(MarketplaceError::InvalidToken as u32, 316);
        assert_eq!(MarketplaceError::InvalidExpiry as u32, 317);
        assert_eq!(MarketplaceError::InvalidFee as u32, 318);
        assert_eq!(MarketplaceError::OfferLocked as u32, 319);
        assert_eq!(MarketplaceError::BelowMinimumQuantity as u32, 320);
        assert_eq!(MarketplaceError::InvalidOfferId as u32, 321);
        assert_eq!(MarketplaceError::InvalidLockup as u32, 322);

        // Ensure all codes fall within the expected band (300–399).
        let all_codes: [u32; 23] = [
            MarketplaceError::OfferNotFound as u32,
            MarketplaceError::Unauthorized as u32,
            MarketplaceError::InvalidPrice as u32,
            MarketplaceError::InvalidTonnes as u32,
            MarketplaceError::AlreadyClosed as u32,
            MarketplaceError::CreditNotActive as u32,
            MarketplaceError::NotInitialized as u32,
            MarketplaceError::ContractPaused as u32,
            MarketplaceError::InvalidNonce as u32,
            MarketplaceError::OfferExpired as u32,
            MarketplaceError::Overflow as u32,
            MarketplaceError::AlreadyInitialized as u32,
            MarketplaceError::InsufficientFunds as u32,
            MarketplaceError::EscrowFailed as u32,
            MarketplaceError::CreditNotFound as u32,
            MarketplaceError::InvalidRegistry as u32,
            MarketplaceError::InvalidToken as u32,
            MarketplaceError::InvalidExpiry as u32,
            MarketplaceError::InvalidFee as u32,
            MarketplaceError::OfferLocked as u32,
            MarketplaceError::BelowMinimumQuantity as u32,
            MarketplaceError::InvalidOfferId as u32,
            MarketplaceError::InvalidLockup as u32,
        ];
        for code in all_codes {
            assert!(
                (300..400).contains(&code),
                "MarketplaceError code {code} is outside the 300-399 band"
            );
        }
    }

    // ── Issue #692: registry_id validation ───────────────────────────────────

    /// create_offer must reject a caller-supplied registry_id that differs from
    /// the one stored at initialisation.
    #[test]
    fn test_registry_create_offer_rejects_fake_registry() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, _real_registry, credit_id) = setup_with_registry(&env);

        let fake_registry = Address::generate(&env);
        let seller_nonce = client.get_nonce(&seller);
        let result = client.try_create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &fake_registry, // attacker-controlled address
            &None,
            &seller_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidRegistry)));
    }

    /// cancel_offer must reject a caller-supplied registry_id that differs from
    /// the one stored at initialisation.
    #[test]
    fn test_registry_cancel_offer_rejects_fake_registry() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);

        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );

        let fake_registry = Address::generate(&env);
        let seller_nonce2 = client.get_nonce(&seller);
        let result = client.try_cancel_offer(&seller, &offer_id, &fake_registry, &seller_nonce2);
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidRegistry)));
    }

    /// buy_offer must reject a caller-supplied registry_id that differs from
    /// the one stored at initialisation.
    #[test]
    fn test_registry_buy_offer_rejects_fake_registry() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, token) = setup_with_token(&env);

        let price = 10_000_000i128;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );

        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &price);
        let fake_registry = Address::generate(&env);
        let buyer_nonce = client.get_nonce(&buyer);
        let result = client.try_buy_offer(
            &buyer,
            &offer_id,
            &fake_registry, // attacker-controlled address
            &token.address,
            &buyer_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidRegistry)));
        // Offer must still be active — no state was changed
        assert!(client.get_offer(&offer_id).active);
    }

    // ── Issue #691: payment token validation ─────────────────────────────────

    /// buy_native — buyer cannot substitute a fake payment token.
    /// Even with a huge fake balance the buy must fail before any transfer.
    #[test]
    fn test_buy_native_rejects_fake_payment_token() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, _real_token) = setup_with_token(&env);

        let price = 10_000_000i128;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );

        // Deploy a separate "fake" token that the buyer controls and has
        // an enormous balance — it should be rejected outright.
        let fake_token_id = env.register(MockToken, ());
        let fake_token = MockTokenClient::new(&env, &fake_token_id);
        let buyer = Address::generate(&env);
        fake_token.set_balance(&buyer, &i128::MAX);

        let buyer_nonce = client.get_nonce(&buyer);
        let result = client.try_buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &fake_token.address, // attacker-controlled token
            &buyer_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::InvalidToken)));
        // Offer must still be active — payment was rejected, nothing transferred
        assert!(client.get_offer(&offer_id).active);
    }

    // ── Issue #690: get_credit missing credit returns clean error ─────────────

    /// create_offer with a non-existent credit_id must return CreditNotFound
    /// instead of aborting the transaction with a panic.
    #[test]
    fn test_get_credit_missing_returns_credit_not_found() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, _credit_id) = setup_with_registry(&env);

        // Use a credit_id that was never issued
        let nonexistent_credit = BytesN::from_array(&env, &[0xde; 32]);
        let seller_nonce = client.get_nonce(&seller);
        let result = client.try_create_offer(
            &seller,
            &nonexistent_credit,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        assert_eq!(result, Err(Ok(MarketplaceError::CreditNotFound)));
    }

    // ── Issue #1089: get_offer_by_credit_id ───────────────────────────────────

    /// Happy path: after creating an offer, lookup by credit_id returns the correct offer_id.
    #[test]
    fn test_get_offer_by_credit_id_happy_path() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        let result = client.get_offer_by_credit_id(&credit_id);
        assert_eq!(result, Some(offer_id));
    }

    /// Not found: a credit with no offer returns None.
    #[test]
    fn test_get_offer_by_credit_id_not_found() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, _admin, _registry, credit_id) = setup_with_registry(&env);
        // No offer created — lookup must return None
        let result = client.get_offer_by_credit_id(&credit_id);
        assert_eq!(result, None);
    }

    /// After cancel: the reverse index is removed, so lookup returns None.
    #[test]
    fn test_get_offer_by_credit_id_after_cancel() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        // Confirm it's there before cancel
        assert_eq!(client.get_offer_by_credit_id(&credit_id), Some(offer_id));
        let seller_nonce2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &offer_id, &registry.id, &seller_nonce2);
        // After cancel, reverse index must be gone
        assert_eq!(client.get_offer_by_credit_id(&credit_id), None);
    }

    /// After buy: the reverse index is removed, so lookup returns None.
    #[test]
    fn test_get_offer_by_credit_id_after_buy() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, token) = setup_with_token(&env);
        let price = 10_000_000i128;
        let seller_nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &price,
            &500_000,
            &registry.id,
            &None,
            &seller_nonce,
        );
        // Confirm it's there before buy
        assert_eq!(client.get_offer_by_credit_id(&credit_id), Some(offer_id));
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &price);
        let buyer_nonce = client.get_nonce(&buyer);
        client.buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &buyer_nonce,
        );
        // After purchase, reverse index must be gone
        assert_eq!(client.get_offer_by_credit_id(&credit_id), None);
    }

    // ── Issue #1090: list_offers_by_seller_paginated ──────────────────────────

    /// First page (page=0) returns expected offer IDs.
    #[test]
    fn test_list_offers_by_seller_paginated_first_page() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);

        // Create one offer, cancel it (returns credit), create a second one
        let nonce0 = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &nonce0,
        );
        let nonce_cancel = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &nonce_cancel);
        let nonce1 = client.get_nonce(&seller);
        let id1 = client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &500_000,
            &registry.id,
            &None,
            &nonce1,
        );

        let page0 = client.list_offers_by_seller_paginated(&seller, &0, &10);
        assert_eq!(page0.len(), 2);
        assert_eq!(page0.get(0).unwrap(), id0);
        assert_eq!(page0.get(1).unwrap(), id1);
    }

    /// Second page (page=1) returns the right slice.
    #[test]
    fn test_list_offers_by_seller_paginated_second_page() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);

        // Create three offers (cancel between each to free credit)
        let n0 = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &n0,
        );
        let nc0 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &nc0);

        let n1 = client.get_nonce(&seller);
        let id1 = client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &500_000,
            &registry.id,
            &None,
            &n1,
        );
        let nc1 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id1, &registry.id, &nc1);

        let n2 = client.get_nonce(&seller);
        let id2 = client.create_offer(
            &seller,
            &credit_id,
            &30_000_000,
            &500_000,
            &registry.id,
            &None,
            &n2,
        );
        let nc2 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id2, &registry.id, &nc2);

        // page_size=2: page0=[id0,id1], page1=[id2]
        let page1 = client.list_offers_by_seller_paginated(&seller, &1, &2);
        assert_eq!(page1.len(), 1);
        assert_eq!(page1.get(0).unwrap(), id2);
    }

    /// Past end (page=999) returns empty vec.
    #[test]
    fn test_list_offers_by_seller_paginated_past_end() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let nonce = client.get_nonce(&seller);
        client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &nonce,
        );
        let result = client.list_offers_by_seller_paginated(&seller, &999, &10);
        assert_eq!(result.len(), 0);
    }

    /// page_size > 50 is capped at 50.
    #[test]
    fn test_list_offers_by_seller_paginated_page_size_capped() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let nonce = client.get_nonce(&seller);
        client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &nonce,
        );
        // With page_size=200 (capped to 50) and only 1 offer, result has 1 element
        let result = client.list_offers_by_seller_paginated(&seller, &0, &200);
        assert_eq!(result.len(), 1);
    }

    /// Non-existent seller returns empty vec.
    #[test]
    fn test_list_offers_by_seller_paginated_nonexistent_seller() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, _admin, _registry, _credit_id) = setup_with_registry(&env);
        let nobody = Address::generate(&env);
        let result = client.list_offers_by_seller_paginated(&nobody, &0, &10);
        assert_eq!(result.len(), 0);
    }

    /// list_active_offers_by_seller — first page of active offers.
    #[test]
    fn test_list_active_offers_by_seller_first_page() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);

        let n0 = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &n0,
        );
        // Cancel it to return credit
        let nc0 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &nc0);
        // Create a second active offer
        let n1 = client.get_nonce(&seller);
        let id1 = client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &500_000,
            &registry.id,
            &None,
            &n1,
        );

        // Only the active offer (id1) should appear
        let page0 = client.list_active_offers_by_seller(&seller, &0, &10);
        assert_eq!(page0.len(), 1);
        assert_eq!(page0.get(0).unwrap(), id1);
    }

    /// list_active_offers_by_seller — non-existent seller returns empty.
    #[test]
    fn test_list_active_offers_by_seller_nonexistent_seller() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, _admin, _registry, _credit_id) = setup_with_registry(&env);
        let nobody = Address::generate(&env);
        let result = client.list_active_offers_by_seller(&nobody, &0, &10);
        assert_eq!(result.len(), 0);
    }

    /// list_active_offers_by_seller — past end returns empty.
    #[test]
    fn test_list_active_offers_by_seller_past_end() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let nonce = client.get_nonce(&seller);
        client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &nonce,
        );
        let result = client.list_active_offers_by_seller(&seller, &999, &10);
        assert_eq!(result.len(), 0);
    }

    // ── Issue #1087: cleanup_expired_offers tests ─────────────────────────────

    /// Admin can call cleanup_expired_offers with start_id=0, limit=10.
    #[test]
    fn test_cleanup_expired_offers_admin_succeeds() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        let expires_at = now + 100;

        let nonce = client.get_nonce(&seller);
        let _offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &nonce,
        );

        // Advance past expiry
        env.ledger().set_timestamp(expires_at + 1);
        let result = client.try_cleanup_expired_offers(&admin, &0, &10);
        assert!(result.is_ok());
    }

    /// Non-admin caller is rejected with Unauthorized.
    #[test]
    fn test_cleanup_expired_offers_non_admin_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, _admin, _registry, _credit_id) = setup_with_registry(&env);
        let rando = Address::generate(&env);
        let result = client.try_cleanup_expired_offers(&rando, &0, &10);
        assert!(result.is_err());
    }

    /// Expired offers are marked inactive and removed from the ActiveOffers index.
    #[test]
    fn test_cleanup_expired_offers_marks_inactive_and_removes_from_active_index() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        let expires_at = now + 100;

        let nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &nonce,
        );

        // Offer is in the active index before cleanup
        assert_eq!(client.get_active_offers().len(), 1);

        // Advance past expiry and clean up
        env.ledger().set_timestamp(expires_at + 1);
        client.cleanup_expired_offers(&admin, &0, &10);

        // Offer should now be inactive
        let offer = client.get_offer(&offer_id);
        assert!(!offer.active);

        // Active index must be empty
        assert_eq!(client.get_active_offers().len(), 0);
        assert_eq!(registry.get_credit(&credit_id).owner, seller);
        assert_eq!(active_offer_count(&env, &client), 0);
        assert_eq!(client.get_offer_by_credit_id(&credit_id), None);
    }

    /// Expired offers are removed from the SellerOffers index by cleanup_expired_offers.
    #[test]
    fn test_cleanup_expired_offers_removes_from_seller_index() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        let expires_at = now + 100;

        let nonce = client.get_nonce(&seller);
        client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &nonce,
        );

        // Seller index has 1 entry before cleanup
        assert_eq!(client.get_offers_by_seller(&seller).len(), 1);

        // Advance past expiry and clean up
        env.ledger().set_timestamp(expires_at + 1);
        client.cleanup_expired_offers(&admin, &0, &10);

        // Seller index must now be empty (the key is removed when empty)
        assert_eq!(client.get_offers_by_seller(&seller).len(), 0);
    }

    /// Non-expired offers are NOT touched by cleanup_expired_offers.
    #[test]
    fn test_cleanup_expired_offers_leaves_non_expired_untouched() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        // Offer expires far in the future
        let expires_at = now + 10_000;

        let nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &nonce,
        );

        // Run cleanup without advancing time — offer should be untouched
        client.cleanup_expired_offers(&admin, &0, &10);

        assert!(client.get_offer(&offer_id).active);
        assert_eq!(client.get_active_offers().len(), 1);
    }

    /// Limit is capped at 100 — passing limit=200 behaves identically to limit=100.
    #[test]
    fn test_cleanup_expired_offers_limit_capped_at_100() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        let expires_at = now + 100;

        let nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &nonce,
        );

        // Advance past expiry; pass limit=200 (should behave like limit=100)
        env.ledger().set_timestamp(expires_at + 1);
        let result = client.try_cleanup_expired_offers(&admin, &0, &200);
        assert!(result.is_ok());
        // Offer was still cleaned up
        assert!(!client.get_offer(&offer_id).active);
    }

    /// Multiple expired offers at different offer_ids are all cleaned up.
    #[test]
    fn test_cleanup_expired_offers_multiple_expired() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        let expires_at = now + 100;

        // Create offer, cancel to return credit, then create second offer with expiry
        let n0 = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &n0,
        );
        let nc0 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &nc0);

        let n1 = client.get_nonce(&seller);
        let id1 = client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &n1,
        );
        let nc1 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id1, &registry.id, &nc1);

        let n2 = client.get_nonce(&seller);
        let id2 = client.create_offer(
            &seller,
            &credit_id,
            &30_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &n2,
        );

        // 3 offers total; id0 and id1 are already cancelled; id2 is active + expiring
        assert_eq!(client.get_active_offers().len(), 1);

        env.ledger().set_timestamp(expires_at + 1);
        client.cleanup_expired_offers(&admin, &0, &10);

        // id2 must now be inactive
        assert!(!client.get_offer(&id2).active);
        assert_eq!(client.get_active_offers().len(), 0);
    }

    // ── Issue #1088: cleanup_seller_offers tests ──────────────────────────────

    /// Seller with a mix of active/cancelled offers — only active remain after cleanup.
    #[test]
    fn test_cleanup_seller_offers_only_active_remain() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);

        // Create an offer and cancel it (inactive), then create a second (active)
        let n0 = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &n0,
        );
        let nc0 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &nc0);

        let n1 = client.get_nonce(&seller);
        let id1 = client.create_offer(
            &seller,
            &credit_id,
            &20_000_000,
            &500_000,
            &registry.id,
            &None,
            &n1,
        );

        // Before cleanup: seller index has 2 entries
        assert_eq!(client.get_offers_by_seller(&seller).len(), 2);

        let pruned = client.cleanup_seller_offers(&seller);
        // id0 was inactive → pruned
        assert_eq!(pruned, 1);

        // After cleanup only the active offer remains
        let remaining = client.get_offers_by_seller(&seller);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining.get(0).unwrap(), id1);
    }

    /// cleanup_seller_offers returns the count of pruned entries.
    #[test]
    fn test_cleanup_seller_offers_returns_pruned_count() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);

        let n0 = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &n0,
        );
        // Cancel the offer (makes it inactive)
        let nc0 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &nc0);

        let pruned = client.cleanup_seller_offers(&seller);
        assert_eq!(pruned, 1);
    }

    /// If all offers are pruned, the seller index key is removed entirely.
    #[test]
    fn test_cleanup_seller_offers_removes_index_when_all_pruned() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);

        let n0 = client.get_nonce(&seller);
        let id0 = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &None,
            &n0,
        );
        let nc0 = client.get_nonce(&seller);
        client.cancel_offer(&seller, &id0, &registry.id, &nc0);

        // All offers inactive — cleanup should remove the key
        client.cleanup_seller_offers(&seller);

        // get_offers_by_seller returns empty (storage key was removed)
        assert_eq!(client.get_offers_by_seller(&seller).len(), 0);
    }

    /// Expired offers that are still active and escrowed are preserved.
    #[test]
    fn test_cleanup_seller_offers_keeps_expired_active_escrow() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id) = setup_with_registry(&env);
        let now = env.ledger().timestamp();
        let expires_at = now + 100;

        let nonce = client.get_nonce(&seller);
        let offer_id = client.create_offer(
            &seller,
            &credit_id,
            &10_000_000,
            &500_000,
            &registry.id,
            &Some(expires_at),
            &nonce,
        );

        // Advance past expiry
        env.ledger().set_timestamp(expires_at + 1);

        // The offer is still active in storage and its escrow has not been
        // returned, so cleanup must not remove it from the seller index.
        let pruned = client.cleanup_seller_offers(&seller);
        assert_eq!(pruned, 0);

        assert_eq!(client.get_offers_by_seller(&seller).len(), 1);
        assert_eq!(client.get_offers_by_seller(&seller).get(0), Some(offer_id));
        env.as_contract(&client.address, || {
            assert!(env
                .storage()
                .persistent()
                .has(&DataKey::EscrowedAmount(offer_id)));
        });
    }

    /// Non-existent seller returns 0 pruned entries.
    #[test]
    fn test_cleanup_seller_offers_nonexistent_seller_returns_zero() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, _admin, _registry, _credit_id) = setup_with_registry(&env);
        let nobody = Address::generate(&env);
        let pruned = client.cleanup_seller_offers(&nobody);
        assert_eq!(pruned, 0);
    }

    #[test]
    fn test_cleanup_seller_offers_requires_seller_auth() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, _registry, _credit_id) = setup_with_registry(&env);

        env.mock_auths(&[]);
        assert!(client.try_cleanup_seller_offers(&seller).is_err());
    }
    #[test]
    fn test_fee_configuration_authentication_and_replay() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, admin, _, _, _) = setup_with_token(&env);
        let treasury = Address::generate(&env);
        assert_eq!(client.get_fee_bps(), 0);
        assert_eq!(client.get_fee_recipient(), None);
        let nonce = client.get_nonce(&admin);
        let stranger = Address::generate(&env);
        assert_eq!(
            client.try_update_fee(&stranger, &100, &treasury, &0),
            Err(Ok(MarketplaceError::Unauthorized))
        );
        assert_eq!(
            client.try_update_fee(&admin, &1001, &treasury, &nonce),
            Err(Ok(MarketplaceError::InvalidFee))
        );
        assert_eq!(client.get_nonce(&admin), nonce);
        assert_eq!(
            client.try_update_fee(&admin, &100, &treasury, &(nonce + NONCE_WINDOW)),
            Err(Ok(MarketplaceError::InvalidNonce))
        );
        client.update_fee(&admin, &1000, &treasury, &nonce);
        assert_eq!(env.auths()[0].0, admin);
        assert_eq!(client.get_fee_bps(), 1000);
        assert_eq!(client.get_fee_recipient(), Some(treasury.clone()));
        assert_eq!(client.get_nonce(&admin), nonce + 1);
        assert_eq!(
            client.try_update_fee(&admin, &0, &treasury, &nonce),
            Err(Ok(MarketplaceError::InvalidNonce))
        );
        client.update_fee(&admin, &0, &treasury, &(nonce + 1));
        assert_eq!(client.get_fee_bps(), 0);
    }

    #[test]
    fn test_fee_update_requires_signature() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, admin, _, _, _) = setup_with_token(&env);
        let treasury = Address::generate(&env);
        env.mock_auths(&[]);
        assert!(client.try_update_fee(&admin, &100, &treasury, &0).is_err());
        assert_eq!(client.get_fee_bps(), 0);
    }

    #[test]
    fn test_buy_offer_fee_splits_and_zero_fee_transfer_count() {
        for (bps, price, expected_fee, asset) in [
            (None, 10_001, 0, false),
            (Some(0), 10_001, 0, false),
            (Some(1), 1, 0, false),
            (Some(250), 10_001, 250, false),
            (Some(1000), 10_001, 1000, true),
            (Some(1000), i128::MAX, i128::MAX / 10, false),
        ] {
            let env = Env::default();
            env.cost_estimate().budget().reset_unlimited();
            env.mock_all_auths();
            let (client, seller, admin, registry, credit_id, token) = setup_with_token(&env);
            let buyer = Address::generate(&env);
            let treasury = Address::generate(&env);
            if let Some(bps) = bps {
                client.update_fee(&admin, &bps, &treasury, &client.get_nonce(&admin));
            }
            let offer_id = if asset {
                client.add_allowed_token(&admin, &token.address, &client.get_nonce(&admin));
                client.create_offer_with_asset(
                    &seller,
                    &credit_id,
                    &price,
                    &AssetType::Asset(token.address.clone()),
                    &1_000_000,
                    &registry.id,
                    &None,
                    &client.get_nonce(&seller),
                )
            } else {
                client.create_offer(
                    &seller,
                    &credit_id,
                    &price,
                    &1_000_000,
                    &registry.id,
                    &None,
                    &client.get_nonce(&seller),
                )
            };
            token.set_balance(&buyer, &price);
            client.buy_offer(
                &buyer,
                &offer_id,
                &registry.id,
                &token.address,
                &client.get_nonce(&buyer),
            );
            assert_eq!(token.balance(&buyer), 0);
            assert_eq!(token.balance(&seller), price - expected_fee);
            assert_eq!(token.balance(&treasury), expected_fee);
            assert_eq!(token.transfers(), if expected_fee > 0 { 2 } else { 1 });
            assert_eq!(registry.get_credit(&credit_id).owner, buyer);
            assert!(!client.get_offer(&offer_id).active);
        }
    }

    #[test]
    fn test_buy_offer_rejects_delisted_sac_token() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id, token) = setup_with_token(&env);

        client.add_allowed_token(&admin, &token.address, &client.get_nonce(&admin));
        let offer_id = client.create_offer_with_asset(
            &seller,
            &credit_id,
            &10_000_000,
            &AssetType::Asset(token.address.clone()),
            &500_000,
            &registry.id,
            &None,
            &client.get_nonce(&seller),
        );
        client.remove_allowed_token(&admin, &token.address, &client.get_nonce(&admin));

        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &10_000_000);
        let result = client.try_buy_offer(
            &buyer,
            &offer_id,
            &registry.id,
            &token.address,
            &client.get_nonce(&buyer),
        );

        assert_eq!(result, Err(Ok(MarketplaceError::InvalidToken)));
        assert!(client.get_offer(&offer_id).active);
        assert_eq!(token.balance(&buyer), 10_000_000);
        assert_eq!(registry.get_credit(&credit_id).owner, client.address);
    }

    #[test]
    fn test_auction_escrow_linear_decay_and_reserve_floor() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, _token) = setup_with_token(&env);
        let start_time = env.ledger().timestamp();
        let listing_id = client.create_auction(
            &seller,
            &credit_id,
            &10_000_000,
            &2_000_000,
            &1_000,
            &registry.id,
            &client.get_nonce(&seller),
        );

        assert_eq!(client.get_current_price(&listing_id), 10_000_000);
        assert_eq!(registry.get_credit(&credit_id).owner, client.address);
        env.as_contract(&client.address, || {
            assert!(env
                .storage()
                .persistent()
                .has(&DataKey::Auction(listing_id)));
            assert!(!env.storage().persistent().has(&DataKey::Offer(listing_id)));
            let auction: DutchAuction = env
                .storage()
                .persistent()
                .get(&DataKey::Auction(listing_id))
                .unwrap();
            assert_eq!(auction.start_time, start_time);
            assert!(!auction.is_exponential);
        });

        env.ledger().set_timestamp(start_time + 500);
        assert_eq!(client.get_current_price(&listing_id), 6_000_000);
        env.ledger().set_timestamp(start_time + 1_000);
        assert_eq!(client.get_current_price(&listing_id), 2_000_000);
        env.ledger().set_timestamp(start_time + 2_000);
        assert_eq!(client.get_current_price(&listing_id), 2_000_000);
    }

    #[test]
    fn test_buy_auction_settles_decayed_price_fee_and_credit() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, admin, registry, credit_id, token) = setup_with_token(&env);
        let treasury = Address::generate(&env);
        client.update_fee(&admin, &500, &treasury, &client.get_nonce(&admin));
        let start_time = env.ledger().timestamp();
        let listing_id = client.create_auction(
            &seller,
            &credit_id,
            &10_000_000,
            &2_000_000,
            &1_000,
            &registry.id,
            &client.get_nonce(&seller),
        );

        env.ledger().set_timestamp(start_time + 500);
        let buyer = Address::generate(&env);
        token.set_balance(&buyer, &6_000_000);
        let price = client.buy_auction(&buyer, &listing_id);

        assert_eq!(price, 6_000_000);
        assert_eq!(token.balance(&buyer), 0);
        assert_eq!(token.balance(&seller), 5_700_000);
        assert_eq!(token.balance(&treasury), 300_000);
        assert_eq!(token.transfers(), 2);
        assert_eq!(registry.get_credit(&credit_id).owner, buyer);
        assert_eq!(
            client.try_get_current_price(&listing_id),
            Err(Ok(MarketplaceError::InvalidOfferId))
        );
    }

    #[test]
    fn test_create_auction_rejects_invalid_schedule() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, seller, _admin, registry, credit_id, _token) = setup_with_token(&env);
        let nonce = client.get_nonce(&seller);

        assert_eq!(
            client.try_create_auction(&seller, &credit_id, &0, &1, &100, &registry.id, &nonce),
            Err(Ok(MarketplaceError::InvalidPrice))
        );
        assert_eq!(
            client.try_create_auction(&seller, &credit_id, &10, &20, &100, &registry.id, &nonce),
            Err(Ok(MarketplaceError::InvalidPrice))
        );
        assert_eq!(
            client.try_create_auction(&seller, &credit_id, &10, &5, &0, &registry.id, &nonce),
            Err(Ok(MarketplaceError::InvalidExpiry))
        );
    }

    #[test]
    fn test_admin_transfer_requires_proposal_and_acceptance() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, admin, _registry, _credit_id) = setup_with_registry(&env);
        let candidate = Address::generate(&env);
        let stranger = Address::generate(&env);

        assert_eq!(
            client.try_propose_admin(&stranger, &candidate),
            Err(Ok(MarketplaceError::Unauthorized))
        );
        client.propose_admin(&admin, &candidate);
        assert_eq!(
            client.try_accept_admin(&stranger),
            Err(Ok(MarketplaceError::Unauthorized))
        );

        env.mock_auths(&[]);
        assert!(client.try_accept_admin(&candidate).is_err());
        env.mock_all_auths();

        client.accept_admin(&candidate);
        assert_eq!(
            client.try_pause(&admin),
            Err(Ok(MarketplaceError::Unauthorized))
        );
        client.pause(&candidate);
        assert_eq!(
            client.try_accept_admin(&candidate),
            Err(Ok(MarketplaceError::NoPendingAdmin))
        );

        client.propose_admin(&candidate, &stranger);
        assert_eq!(
            client.try_cancel_admin_transfer(&admin),
            Err(Ok(MarketplaceError::Unauthorized))
        );
        client.cancel_admin_transfer(&candidate);
        assert_eq!(
            client.try_accept_admin(&stranger),
            Err(Ok(MarketplaceError::NoPendingAdmin))
        );
    }

    #[test]
    fn test_upgrade_rejects_zero_hash() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, admin, _registry, _credit_id) = setup_with_registry(&env);
        let zero_hash = BytesN::from_array(&env, &[0u8; 32]);
        let nonce = client.get_nonce(&admin);

        assert_eq!(
            client.try_upgrade(&admin, &zero_hash, &nonce),
            Err(Ok(MarketplaceError::InvalidWasmHash))
        );
        assert_eq!(client.get_nonce(&admin), nonce);
    }

    #[test]
    fn test_update_min_price_rejects_negative_and_requires_nonce() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, admin, _registry, _credit_id, _token) = setup_with_token(&env);
        let nonce = client.get_nonce(&admin);

        assert_eq!(
            client.try_update_min_price(&admin, &-1, &nonce),
            Err(Ok(MarketplaceError::InvalidPrice))
        );
        assert_eq!(client.get_nonce(&admin), nonce);

        client.update_min_price(&admin, &1_000_000, &nonce);
        assert_eq!(client.get_min_price(), 1_000_000);
        assert_eq!(client.get_nonce(&admin), nonce + 1);
        assert_eq!(
            client.try_update_min_price(&admin, &2_000_000, &nonce),
            Err(Ok(MarketplaceError::InvalidNonce))
        );
    }

    #[test]
    fn test_instance_writers_extend_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _seller, admin, _registry, _credit_id, token) = setup_with_token(&env);
        let fee_recipient = Address::generate(&env);
        let caller = Address::generate(&env);

        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        assert!(instance_ttl(&env, &client.address) < TTL_THRESHOLD);
        client.pause(&admin);
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.unpause(&admin);
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.update_fee(&admin, &100, &fee_recipient, &client.get_nonce(&admin));
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.update_min_price(&admin, &1_000_000, &client.get_nonce(&admin));
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.add_allowed_token(&admin, &token.address, &client.get_nonce(&admin));
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.remove_allowed_token(&admin, &token.address, &client.get_nonce(&admin));
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.batch_set_allowed_tokens(
            &admin,
            &vec![&env, token.address.clone()],
            &true,
            &client.get_nonce(&admin),
        );
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.sweep_expired_offers(&caller, &1);
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        let candidate = Address::generate(&env);
        client.propose_admin(&admin, &candidate);
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);

        advance_past_ttl_threshold(&env);
        client.cancel_admin_transfer(&admin);
        assert_eq!(instance_ttl(&env, &client.address), MIN_TTL);
    }
}
