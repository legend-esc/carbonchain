/** Unit convention: 1 tonne = TONNES_SCALE units (0.1 tonne resolution = 100_000 units). */
export const TONNES_SCALE = 1_000_000n;

export enum CreditStatus {
  Pending = "Pending",
  Active = "Active",
  Retired = "Retired",
  Flagged = "Flagged",
  // Issue #485: credits past their vintage grace period can be expired by the admin.
  // Matches CreditStatus::Expired = 5 in contracts/credit_registry/src/types.rs.
  Expired = "Expired",
  // Issue #486: credits under dispute are blocked from trading until resolved.
  // Matches CreditStatus::Disputed = 4 in contracts/credit_registry/src/types.rs.
  Disputed = "Disputed",
}

export interface CreditMetadata {
  id: string;
  project_id: string;
  issuer: string;
  owner: string;
  vintage_year: number;
  methodology: string;
  geography: string;
  tonnes: string; // BigInt as string; 1 tonne = TONNES_SCALE (1_000_000) units
  ipfs_hash: string;
  status: CreditStatus;
  issued_at: number;
}

export interface VerifierReputation {
  address: string;
  approvalCount: number;
  disputeCount: number;
}

export interface VerifierApplicationEntity {
  address: string;
  name: string | null;
  capabilities: string[];
  documentsCid: string | null;
  stakeToken: string | null;
  stakeAmount: string | null;
  status: 'pending' | 'approved' | 'rejected';
  reviewedBy: string | null;
  createdAt: number;
  updatedAt: number | null;
}

export interface ProjectProfile {
  id: string;
  name: string;
  developer: string;
  description: string;
  location: string;
  methodology: string;
  documents_cid: string;
}

export interface RetirementRecord {
  id: string;
  credit_id: string;
  buyer: string;
  tonnes_retired: string; // BigInt as string
  reason: string;
  retired_at: number;
  tx_hash: string;
  /** Issue #544 — IPFS hash of the retirement certificate PDF. Empty for legacy records. */
  certificate_ipfs_hash?: string;
  /** Issue #589 — vintage year of the credit (e.g. 2024). Absent for legacy records. */
  vintage_year?: number;
  /**
   * Issue #943 — Stellar ledger sequence number at which this retirement was
   * anchored on-chain. Provides a tamper-proof reference to the specific ledger
   * that closed the retirement transaction. Absent for legacy records that
   * pre-date this field.
   */
  ledger_seq?: number;
}

export interface Offer {
  id: string;
  seller: string;
  credit_id: string;
  /** Price in XLM stroops — kept for backward compatibility. Use price_amount for new offers. */
  price_xlm: string; // BigInt as string (stroops)
  /**
   * Price in the payment asset's base unit.
   * For XLM offers this equals price_xlm. For SAC-token offers this is the token amount.
   * New code should always read this field.
   */
  price_amount?: string;
  /**
   * The payment asset type. 'native' = XLM, 'asset' = SAC token.
   * When absent, treat as 'native' (backward compatibility).
   */
  price_asset_type?: "native" | "asset";
  /**
   * SAC token contract address. Present only when price_asset_type = 'asset'.
   */
  price_asset_address?: string;
  /**
   * Human-readable label for the payment asset (e.g. 'XLM', 'USDC').
   * Populated by the API from on-chain metadata.
   */
  price_asset_label?: string;
  tonnes_available: string;
  created_at: number;
  status: "open" | "filled" | "cancelled";
  methodology?: string;
  // Multi-currency fields (issue #952)
  payment_asset_code?: string;   // e.g. 'XLM', 'USDC'
  payment_asset_issuer?: string; // null for native XLM
  price_raw?: string;            // raw price in payment asset's smallest unit
}

export interface BuyQuote {
  offerId: string;
  paymentAssetCode: string;
  paymentAssetIssuer?: string;
  pricePerTonne: string;
  totalPrice: string;
  tonnes: string;
}

export interface CertificateVerification {
  id: string;
  credit_id: string;
  buyer: string;
  tonnes_retired: string;
  reason: string;
  retired_at: number;
  tx_hash: string;
  verified: boolean;
  ledger_sequence?: number;
  ipfs_status?: 'available' | 'unavailable' | 'unknown';
  mismatch_reason?: string;
}

/**
 * Metadata and payload definitions for retirement certificate download responses.
 */
export interface CertificateDownloadMetadata {
  id: string;
  filename: string;
  contentType: 'application/pdf';
  contentDisposition: string;
  sizeBytes?: number;
}

export interface CertificateDownloadResponse<TBuffer = ArrayBuffer | Blob | Uint8Array> {
  metadata: CertificateDownloadMetadata;
  content: TBuffer;
}

export interface MrvDataPoint {
  project_id: string;
  oracle: string;
  tonnes_sequestered: string; // BigInt as string
  measurement_date: number;
  methodology: string;
  anomaly_flag: boolean;
}

export interface OperationContext {
  session_id: string;
  operation: string;
  actor: string;
  target_id: string;
  result: "success" | "failure";
  timestamp: number;
  metadata: Record<string, string>;
}

export interface AuditLog {
  log_id: number;
  context: OperationContext;
  tx_hash: string;
}

export interface InteractionSession {
  session_id: string;
  initiator: string;
  created_at: number;
  operation_count: number;
  status: "active" | "completed";
}

// ── #937: Canonical stroop ↔ XLM conversion utilities ────────────────────────
// Single source of truth used by the API, services, and frontend components.
// Inline 1e7 / 10_000_000 magic constants in price code are prohibited;
// import from this module instead.

/** 1 XLM expressed in stroops (10^7). */
export const STROOPS_PER_XLM = 10_000_000n;

/**
 * Convert a stroop amount (integer, BigInt or numeric string) to an XLM
 * string with up to 7 decimal places, trailing zeros stripped.
 * @throws {RangeError} when stroops is negative.
 */
export function stroopsToXlm(stroops: bigint | string | number): string {
  const value = BigInt(stroops);
  if (value < 0n) {
    throw new RangeError(`stroopsToXlm: negative value ${stroops}`);
  }
  const whole = value / STROOPS_PER_XLM;
  const remainder = value % STROOPS_PER_XLM;
  if (remainder === 0n) {
    return whole.toString();
  }
  const fractional = remainder.toString().padStart(7, "0").replace(/0+$/, "");
  return `${whole}.${fractional}`;
}

/**
 * Convert an XLM amount (decimal string or number) to stroops as a BigInt.
 * Precision is truncated (not rounded) at 7 decimal places.
 * @throws {RangeError} when xlm is negative.
 * @throws {TypeError}  when xlm cannot be parsed as a decimal number.
 */
export function xlmToStroops(xlm: string | number): bigint {
  // String(0.0000001) is "1e-7"; expand exponent notation from number
  // inputs so small/large values parse as plain decimals.
  const str =
    typeof xlm === "number" && /[eE]/.test(String(xlm))
      ? xlm.toFixed(20)
      : String(xlm).trim();
  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    throw new TypeError(`xlmToStroops: invalid XLM amount "${xlm}"`);
  }
  if (str.startsWith("-")) {
    throw new RangeError(`xlmToStroops: negative value "${xlm}"`);
  }
  const [wholePart, fracPart = ""] = str.split(".");
  const fracPadded = fracPart.padEnd(7, "0").slice(0, 7);
  return BigInt(wholePart) * STROOPS_PER_XLM + BigInt(fracPadded);
}

/**
 * Format a stroop amount as a human-readable XLM string for display purposes.
 * Alias of stroopsToXlm; the name clarifies intent at call-sites.
 */
export const formatXlm = stroopsToXlm;

// ── Shared auth/API response types ───────────────────────────────────────────
// Single source of truth for the REST payloads exchanged between the API's
// auth controller and the frontend; both sides import from here instead of
// redeclaring the shapes.

/** Response of `GET /auth/challenge`: SEP-10 challenge transaction to sign. */
export interface ChallengeResponse {
  transaction: string;
  network_passphrase: string;
}

/** Response of `POST /auth/token`: issued JWT for the authenticated account. */
export interface TokenResponse {
  access_token: string;
}

/** Response of `GET /auth/me`: the authenticated Stellar account. */
export interface MeResponse {
  account: string;
}
