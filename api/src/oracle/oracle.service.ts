import {
  Injectable,
  Logger,
  UnauthorizedException,
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  MessageEvent,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { StellarService } from '../stellar/stellar.service';
import { StellarKeypairService } from '../stellar/stellar-keypair.service';
import { CacheService } from '../common/cache.service';
import { nativeToScVal, scValToNative } from '@stellar/stellar-sdk';
import { ApiProperty } from '@nestjs/swagger';
import { MrvDataPoint } from '../../../shared';
import { Observable, Subject, interval, merge } from 'rxjs';
import { map } from 'rxjs/operators';

// ── DTOs ─────────────────────────────────────────────────────────────────────

export class MrvWebhookDto {
  @ApiProperty({
    description: 'Oracle Stellar public key (G... address)',
    example: 'GABCDE...',
  })
  oraclePublicKey: string;

  @ApiProperty({
    description: 'Project identifier',
    example: 'PROJ-001',
  })
  projectId: string;

  @ApiProperty({
    description: 'Tonnes sequestered (as string for BigInt safety)',
    example: '1000000',
  })
  tonnesSequestered: string;

  @ApiProperty({
    description:
      'Unix timestamp in seconds; must be within 300s of server time',
    example: 1735689600,
  })
  timestamp: number;

  @ApiProperty({
    description: 'Unique per-request nonce for replay protection',
    example: 'a1b2c3d4',
  })
  nonce: string;

  @ApiProperty({
    description:
      'HMAC-SHA256 hex signature of `${oraclePublicKey}:${projectId}:${tonnesSequestered}:${timestamp}:${nonce}` signed with ORACLE_WEBHOOK_SECRET',
    example: 'deadbeef...',
  })
  signature: string;
}

// ── Response types ────────────────────────────────────────────────────────────

export interface MrvHistoryResponse {
  data: MrvDataPoint[];
  total: number;
  page: number;
  pageSize: number;
}

export interface MonthlyBucket {
  /** ISO year-month string, e.g. "2024-03" */
  month: string;
  /** Total tonnes sequestered in this month (as string for BigInt safety) */
  totalTonnes: string;
  readingCount: number;
  anomalyCount: number;
}

export interface MrvAggregateResponse {
  /** All-time total tonnes sequestered (as string) */
  totalTonnes: string;
  readingCount: number;
  anomalyCount: number;
  /** Latest MRV data point, or null if no history */
  latestReading: MrvDataPoint | null;
  /** Monthly breakdown sorted by month ascending */
  monthlyBreakdown: MonthlyBucket[];
}

// ── Issue #1169: Oracle status response ──────────────────────────────────────

export interface ProjectLastUpdate {
  projectId: string;
  lastUpdate: MrvDataPoint | null;
}

export interface OracleStatusResponse {
  /** Whether the oracle contract is paused */
  paused: boolean;
  /** Number of registered oracle addresses */
  oracleCount: number;
  /** Global anomaly threshold in basis points (e.g. 2000 = 20%) */
  globalThresholdBps: number;
  /** Last MRV update per project (projects with at least one reading) */
  lastUpdatePerProject: ProjectLastUpdate[];
}

// ── Cache keys ────────────────────────────────────────────────────────────────

const HISTORY_CACHE_TTL = 30; // seconds
const AGGREGATE_CACHE_TTL = 60; // seconds
const STATUS_CACHE_TTL = 30; // seconds — Issue #1169
const STATUS_CACHE_KEY = 'oracle:status';

/** Keep-alive ping interval for SSE streams (ms). Issue #1318. */
const SSE_PING_INTERVAL_MS = 15_000;

// ── Service ───────────────────────────────────────────────────────────────────

/**
 * Maps a Soroban contract error code from the mrv_oracle contract to an HTTP
 * exception, using the canonical 400–410 range defined in
 * docs/features/ERROR_CODES_REFERENCE.md.
 *
 * If the error code is unrecognised the original error is re-thrown unchanged.
 */
function mapOracleContractError(error: unknown): never {
  const message = (error as Error)?.message ?? '';

  // Extract a numeric error code from Soroban error strings such as:
  //   "Error(Contract, #400)" or "contract error 400"
  const match = /(?:Error\(Contract,\s*#|contract error\s*)(\d+)/i.exec(
    message,
  );
  const code = match ? parseInt(match[1], 10) : NaN;

  switch (code) {
    case 400: // NotInitialized
      throw new ServiceUnavailableException(
        'Oracle contract is not initialized',
      );
    case 401: // Unauthorized
      throw new UnauthorizedException('Oracle: caller is not authorized');
    case 402: // AlreadyInitialized
      throw new BadRequestException('Oracle contract is already initialized');
    case 403: // Overflow
      throw new BadRequestException(
        'Oracle: arithmetic overflow — tonnes value too large',
      );
    case 404: // ContractPaused
      throw new ServiceUnavailableException(
        'Oracle contract is currently paused',
      );
    case 405: // ProjectNotFound
      throw new NotFoundException('Oracle: project not found in registry');
    case 406: // InvalidNonce
      throw new BadRequestException('Oracle: invalid replay-protection nonce');
    case 407: // InvalidProject
      throw new BadRequestException(
        'Oracle: project has no credits in registry',
      );
    case 408: // InvalidTimestamp
      throw new BadRequestException('Oracle: timestamp is in the future');
    case 409: // NoPendingAdmin
      throw new BadRequestException(
        'Oracle: no pending admin transfer to accept',
      );
    case 410: // InvalidReading
      throw new BadRequestException(
        'Oracle: tonnes reading must be non-negative',
      );
    default:
      throw error;
  }
}

@Injectable()
export class OracleService {
  private readonly logger = new Logger(OracleService.name);
  private readonly contractId: string;
  private readonly webhookSecret: string;
  private static readonly TIMESTAMP_SKEW_SECONDS = 300;

  /**
   * Issue #1318 — per-project SSE subjects.
   * Each Subject holds the stream of live MRV events for a given project.
   * Subjects are created lazily on first subscriber and kept alive indefinitely
   * (clients that disconnect simply unsubscribe; the subject remains for future
   * reconnects and new MRV pushes).
   */
  private readonly projectStreams = new Map<string, Subject<MessageEvent>>();

  constructor(
    private readonly stellarService: StellarService,
    private readonly keypairService: StellarKeypairService,
    private readonly configService: ConfigService,
    private readonly cacheService: CacheService,
  ) {
    this.contractId = this.configService.get<string>(
      'MRV_ORACLE_CONTRACT_ID',
      '',
    );
    const webhookSecret = this.configService.get<string>(
      'ORACLE_WEBHOOK_SECRET',
    );
    if (!webhookSecret && process.env.NODE_ENV !== 'test') {
      throw new Error(
        'ORACLE_WEBHOOK_SECRET must be set — refusing to start with an insecure default',
      );
    }
    this.webhookSecret = webhookSecret ?? 'test-only-secret-do-not-use';
  }

  // ── Issue #1169: Oracle health/status ──────────────────────────────────────

  /**
   * Fetch the oracle contract health status: paused flag, registered oracle
   * count, global anomaly threshold, and last MRV update per project.
   *
   * Calls three contract read methods (paused, get_oracle_count,
   * get_anomaly_threshold) and also attempts to fetch the latest reading for
   * each known project.  The result is cached for 30 seconds (STATUS_CACHE_TTL).
   */
  async getOracleStatus(): Promise<OracleStatusResponse> {
    const cached =
      await this.cacheService.get<OracleStatusResponse>(STATUS_CACHE_KEY);
    if (cached) return cached;

    // Run all three contract reads in parallel for lower latency.
    const [paused, oracleCount, globalThresholdBps] = await Promise.all([
      this.readPaused(),
      this.readOracleCount(),
      this.readAnomalyThreshold(),
    ]);

    const result: OracleStatusResponse = {
      paused,
      oracleCount,
      globalThresholdBps,
      lastUpdatePerProject: await this.getLastUpdatePerProject(),
    };

    await this.cacheService.set(STATUS_CACHE_KEY, result, STATUS_CACHE_TTL);
    return result;
  }

  /** Read the paused flag from the contract. Defaults to false on error. */
  private async readPaused(): Promise<boolean> {
    try {
      const rv = await this.stellarService.readContract(
        this.contractId,
        'paused',
        [],
      );
      if (!rv) return false;
      return Boolean(scValToNative(rv));
    } catch (err) {
      this.logger.warn(
        `Oracle status: paused() call failed: ${(err as Error).message}`,
      );
      return false;
    }
  }

  /** Read the registered oracle count from the contract. Defaults to 0 on error. */
  private async readOracleCount(): Promise<number> {
    try {
      const rv = await this.stellarService.readContract(
        this.contractId,
        'get_oracle_count',
        [],
      );
      if (!rv) return 0;
      return Number(scValToNative(rv));
    } catch (err) {
      this.logger.warn(
        `Oracle status: get_oracle_count() call failed: ${(err as Error).message}`,
      );
      return 0;
    }
  }

  /** Read the global anomaly threshold (basis points). Defaults to 2000 on error. */
  private async readAnomalyThreshold(): Promise<number> {
    try {
      const rv = await this.stellarService.readContract(
        this.contractId,
        'get_anomaly_threshold',
        [],
      );
      if (!rv) return 2000;
      return Number(scValToNative(rv));
    } catch (err) {
      this.logger.warn(
        `Oracle status: get_anomaly_threshold() call failed: ${(err as Error).message}`,
      );
      return 2000;
    }
  }

  /**
   * Best-effort fetch of the latest MRV reading per project.
   *
   * The contract does not expose a list of all project IDs, so we rely on a
   * configured list of known projects (ORACLE_STATUS_PROJECTS env var,
   * comma-separated).  When unset or empty, returns an empty array.
   */
  private async getLastUpdatePerProject(): Promise<ProjectLastUpdate[]> {
    const rawProjects = this.configService.get<string>(
      'ORACLE_STATUS_PROJECTS',
      '',
    );
    const projectIds = rawProjects
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (projectIds.length === 0) return [];

    const results = await Promise.all(
      projectIds.map(async (projectId) => {
        try {
          const rv = await this.stellarService.readContract(
            this.contractId,
            'get_latest',
            [nativeToScVal(projectId, { type: 'string' })],
          );
          if (!rv) return { projectId, lastUpdate: null };
          const point = scValToNative(rv) as Record<string, unknown> | null;
          if (!point) return { projectId, lastUpdate: null };
          return {
            projectId,
            lastUpdate: {
              oracle: (point['oracle'] as string) ?? '',
              project_id: (point['project_id'] as string) ?? projectId,
              tonnes_sequestered: BigInt(
                Number(point['tonnes'] ?? 0),
              ).toString(),
              measurement_date: Number(point['recorded_at'] ?? 0),
              methodology: '',
              anomaly_flag: Boolean(point['anomaly'] ?? false),
            },
          };
        } catch {
          return { projectId, lastUpdate: null };
        }
      }),
    );

    return results;
  }

  // ── HMAC validation ──────────────────────────────────────────────────────────

  /**
   * Validate HMAC-SHA256 signature over
   * `${oraclePublicKey}:${projectId}:${tonnesSequestered}:${timestamp}:${nonce}`,
   * reject stale timestamps, and reject replayed nonces.
   */
  private async validateSignature(dto: MrvWebhookDto): Promise<void> {
    const expected = createHmac('sha256', this.webhookSecret)
      .update(
        `${dto.oraclePublicKey}:${dto.projectId}:${dto.tonnesSequestered}:${dto.timestamp}:${dto.nonce}`,
      )
      .digest('hex');

    const expectedBuf = Buffer.from(expected, 'hex');
    const actualBuf = Buffer.from(dto.signature, 'hex');

    if (
      expectedBuf.length !== actualBuf.length ||
      !timingSafeEqual(expectedBuf, actualBuf)
    ) {
      throw new UnauthorizedException('Invalid oracle signature');
    }

    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - dto.timestamp) > OracleService.TIMESTAMP_SKEW_SECONDS) {
      throw new UnauthorizedException(
        'Oracle webhook payload timestamp is stale or in the future',
      );
    }

    const nonceKey = `oracle:webhook:nonce:${dto.oraclePublicKey}:${dto.nonce}`;
    const alreadySeen = await this.cacheService.get<boolean>(nonceKey);
    if (alreadySeen) {
      throw new UnauthorizedException('Oracle webhook payload replay detected');
    }
    await this.cacheService.set(
      nonceKey,
      true,
      OracleService.TIMESTAMP_SKEW_SECONDS,
    );
  }

  // ── Issue #474: ingestMrvData — timestamp passed correctly, rejection handled ─

  /**
   * Ingest an MRV data point from an authorised oracle webhook.
   *
   * The current wall-clock time (seconds since epoch) is passed as the
   * `recorded_at` argument. The contract validates that the timestamp is not
   * in the future (> ledger timestamp), so the API does not need to enforce
   * that rule — but it must handle the resulting `InvalidTimestamp` error
   * gracefully instead of surfacing a raw contract panic.
   */
  async ingestMrvData(dto: MrvWebhookDto): Promise<{ anomaly: boolean }> {
    await this.validateSignature(dto);

    const tonnes = BigInt(dto.tonnesSequestered);
    if (tonnes <= 0n) {
      throw new BadRequestException('tonnes must be positive (greater than 0)');
    }

    this.logger.log(
      `MRV update for project ${dto.projectId} from oracle ${dto.oraclePublicKey}`,
    );

    // Use current wall-clock time in seconds — the contract will reject values
    // that are more than the allowed tolerance ahead of ledger time.
    const timestampSeconds = BigInt(Math.floor(Date.now() / 1000));

    const args = [
      nativeToScVal(dto.oraclePublicKey, { type: 'address' }),
      nativeToScVal(dto.projectId, { type: 'string' }),
      nativeToScVal(BigInt(dto.tonnesSequestered), { type: 'i128' }),
      nativeToScVal(timestampSeconds, { type: 'u64' }),
    ];

    const signer = this.keypairService.getAdminKeypair();
    let response: unknown;
    try {
      response = await this.stellarService.invokeContract(
        this.contractId,
        'update_mrv_data',
        args,
        signer,
      );
    } catch (err: unknown) {
      // Surface contract-level timestamp rejection as a 400 to the caller
      // rather than an opaque 500. The contract returns OracleError::InvalidTimestamp (127)
      // when the supplied timestamp is in the future relative to the ledger.
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('InvalidTimestamp') || message.includes('127')) {
        throw new BadRequestException(
          'Timestamp rejected by contract: clock skew too large. Please retry.',
        );
      }
      this.logger.error(`Contract invocation failed: ${message}`);
      throw new InternalServerErrorException(
        'Failed to submit MRV data to contract',
      );
    }

    const rv = (response as Record<string, unknown>)?.returnValue;
    const anomaly = rv
      ? Boolean(scValToNative(rv as Parameters<typeof scValToNative>[0]))
      : false;

    // Bust cached history / aggregate for this project on successful ingestion
    await this.cacheService.del(`oracle:history:${dto.projectId}`);
    await this.cacheService.del(`oracle:aggregate:${dto.projectId}`);
    await this.cacheService.del(`oracle:aggregate:${dto.projectId}:noAnomaly`);

    // Issue #1318 — push the new reading into the SSE stream for this project.
    const mrvPoint: MrvDataPoint = {
      oracle: dto.oraclePublicKey,
      project_id: dto.projectId,
      tonnes_sequestered: dto.tonnesSequestered,
      measurement_date: Number(timestampSeconds),
      methodology: '',
      anomaly_flag: anomaly,
    };
    this.pushMrvEvent(dto.projectId, mrvPoint);

    return { anomaly };
  }

  // ── Issue #475: getHistory — paginated MRV history ───────────────────────────

  /**
   * Fetch the full MRV history for `projectId` from the contract's
   * `DataKey::History(project_id)` persistent storage and paginate it
   * server-side (the contract returns the entire Vec in one call).
   *
   * Response shape matches `shared/index.ts` `MrvDataPoint`.
   *
   * Cache TTL: 30 s. Cache is busted when new MRV data arrives via
   * `ingestMrvData`.
   */
  async getHistory(
    projectId: string,
    page: number,
    pageSize: number,
  ): Promise<MrvHistoryResponse> {
    const cacheKey = `oracle:history:${projectId}`;

    // Try cache first (full raw list before pagination)
    let raw: MrvDataPoint[] | null =
      await this.cacheService.get<MrvDataPoint[]>(cacheKey);

    if (!raw) {
      const args = [nativeToScVal(projectId, { type: 'string' })];

      let contractResponse: unknown;
      try {
        contractResponse = await this.stellarService.readContract(
          this.contractId,
          'get_history',
          args,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `get_history contract call failed for ${projectId}: ${message}`,
        );
        // Return empty result rather than 500 when project has no history yet
        return { data: [], total: 0, page, pageSize };
      }

      raw = this.deserializeHistory(
        this.decodeContractHistory(contractResponse),
      );
      await this.cacheService.set(cacheKey, raw, HISTORY_CACHE_TTL);
    }

    // Server-side pagination
    const total = raw.length;
    const offset = (page - 1) * pageSize;
    const data = raw.slice(offset, offset + pageSize);

    return { data, total, page, pageSize };
  }

  /**
   * Decode a raw contract `get_history` return value (`xdr.ScVal` in live
   * Soroban RPC responses, or a pre-decoded array in unit test mocks).
   */
  private decodeContractHistory(contractResponse: unknown): unknown {
    if (!contractResponse) {
      return [];
    }
    return Array.isArray(contractResponse)
      ? contractResponse
      : scValToNative(
          contractResponse as Parameters<typeof scValToNative>[0],
        );
  }

  /**
   * Deserialise the raw contract response (a Soroban Vec of MrvDataPoint)
   * into the `MrvDataPoint` shape defined in `shared/index.ts`.
   *
   * Contract shape:  { oracle: Address, project_id: String, tonnes: i128, recorded_at: u64, anomaly: bool }
   * Shared shape:    { oracle: string, project_id: string, tonnes_sequestered: string, measurement_date: number, methodology: string, anomaly_flag: boolean }
   */
  private deserializeHistory(raw: unknown): MrvDataPoint[] {
    if (!Array.isArray(raw)) {
      return [];
    }
    const toString = (v: unknown, fallback: string): string =>
      typeof v === 'string' ||
      typeof v === 'number' ||
      typeof v === 'bigint' ||
      typeof v === 'boolean'
        ? String(v)
        : fallback;
    return (raw as Array<Record<string, unknown>>).map((item) => ({
      oracle: toString(item['oracle'], ''),
      project_id: toString(item['project_id'], ''),
      // tonnes is i128 — convert via BigInt to avoid precision loss
      tonnes_sequestered: BigInt(toString(item['tonnes'], '0')).toString(),
      measurement_date: Number(item['recorded_at'] ?? 0),
      // methodology is not stored on-chain in the data point; default to empty
      methodology: toString(item['methodology'], ''),
      anomaly_flag: Boolean(item['anomaly'] ?? false),
    }));
  }

  // ── Issue #476: getAggregate — rolling totals with BigInt arithmetic ──────────

  /**
   * Compute aggregated sequestration figures from the full MRV history.
   *
   * All tonne arithmetic is done with BigInt to prevent float precision loss.
   * Monthly buckets group readings by UTC calendar month of `recorded_at`
   * (Stellar ledger timestamp in seconds since Unix epoch).
   *
   * `excludeAnomalies=true` removes anomalous readings from `totalTonnes` and
   * `monthlyBreakdown.totalTonnes` but still counts them in `anomalyCount`.
   *
   * Cache TTL: 60 s. Cache is busted when new MRV data arrives.
   */
  async getAggregate(
    projectId: string,
    excludeAnomalies = false,
  ): Promise<MrvAggregateResponse> {
    const cacheKey = excludeAnomalies
      ? `oracle:aggregate:${projectId}:noAnomaly`
      : `oracle:aggregate:${projectId}`;

    const cached = await this.cacheService.get<MrvAggregateResponse>(cacheKey);
    if (cached) return cached;

    // Reuse the full (unpaginated) history
    const historyCacheKey = `oracle:history:${projectId}`;
    let raw: MrvDataPoint[] | null =
      await this.cacheService.get<MrvDataPoint[]>(historyCacheKey);

    if (!raw) {
      const args = [nativeToScVal(projectId, { type: 'string' })];

      let contractResponse: unknown;
      try {
        contractResponse = await this.stellarService.readContract(
          this.contractId,
          'get_history',
          args,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `get_history contract call failed for aggregate (${projectId}): ${message}`,
        );
        contractResponse = [];
      }

      raw = this.deserializeHistory(
        this.decodeContractHistory(contractResponse),
      );
      await this.cacheService.set(historyCacheKey, raw, HISTORY_CACHE_TTL);
    }

    const result = this.computeAggregate(raw, excludeAnomalies);
    await this.cacheService.set(cacheKey, result, AGGREGATE_CACHE_TTL);
    return result;
  }

  /**
   * Pure computation of aggregate metrics from a list of `MrvDataPoint`s.
   * All arithmetic is BigInt to avoid JS float precision loss.
   */
  computeAggregate(
    points: MrvDataPoint[],
    excludeAnomalies: boolean,
  ): MrvAggregateResponse {
    let totalTonnes = 0n;
    let anomalyCount = 0;
    const monthlyMap = new Map<
      string,
      { totalTonnes: bigint; readingCount: number; anomalyCount: number }
    >();

    let latestReading: MrvDataPoint | null = null;
    let latestTs = -1;

    for (const point of points) {
      if (point.anomaly_flag) {
        anomalyCount++;
      }

      if (!excludeAnomalies || !point.anomaly_flag) {
        const tonnes = BigInt(point.tonnes_sequestered);
        totalTonnes += tonnes;

        // Monthly bucketing — recorded_at is seconds since epoch
        const monthKey = this.toMonthKey(point.measurement_date);
        const bucket = monthlyMap.get(monthKey) ?? {
          totalTonnes: 0n,
          readingCount: 0,
          anomalyCount: 0,
        };
        bucket.totalTonnes += tonnes;
        bucket.readingCount++;
        if (point.anomaly_flag) bucket.anomalyCount++;
        monthlyMap.set(monthKey, bucket);
      }

      if (point.measurement_date > latestTs) {
        latestTs = point.measurement_date;
        latestReading = point;
      }
    }

    // Sort monthly breakdown chronologically
    const monthlyBreakdown: MonthlyBucket[] = Array.from(monthlyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, bucket]) => ({
        month,
        totalTonnes: bucket.totalTonnes.toString(),
        readingCount: bucket.readingCount,
        anomalyCount: bucket.anomalyCount,
      }));

    return {
      totalTonnes: totalTonnes.toString(),
      readingCount: excludeAnomalies
        ? points.length - anomalyCount
        : points.length,
      anomalyCount,
      latestReading,
      monthlyBreakdown,
    };
  }

  /**
   * Convert a Unix timestamp (seconds) to a "YYYY-MM" UTC month key.
   */
  private toMonthKey(timestampSeconds: number): string {
    const d = new Date(timestampSeconds * 1000);
    const year = d.getUTCFullYear();
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
  }
  // ── Issue #1318: SSE project stream ──────────────────────────────────────────

  /**
   * Returns an Observable suitable for NestJS `@Sse()` endpoints.
   *
   * The observable merges two sources:
   *   1. A per-project `Subject<MessageEvent>` that receives a push whenever
   *      `ingestMrvData` successfully records a new reading for `projectId`.
   *   2. A 15-second interval that emits a keep-alive SSE comment (`:ping`)
   *      so proxies and browsers do not close idle connections.
   *
   * Clients using the `EventSource` API reconnect automatically on disconnect.
   */
  streamProject(projectId: string): Observable<MessageEvent> {
    if (!this.projectStreams.has(projectId)) {
      this.projectStreams.set(projectId, new Subject<MessageEvent>());
    }
    const subject = this.projectStreams.get(projectId)!;

    // Keep-alive: emit a ping comment every 15 seconds.
    // SSE comment lines start with `:` — in NestJS SSE this is expressed as
    // `{ data: ':ping', type: 'ping' }`.
    const keepAlive$: Observable<MessageEvent> = interval(
      SSE_PING_INTERVAL_MS,
    ).pipe(
      map(
        (): MessageEvent => ({
          data: ':ping',
          type: 'ping',
        }),
      ),
    );

    return merge(subject.asObservable(), keepAlive$);
  }

  /**
   * Push a new MRV reading into the SSE stream for `projectId`.
   * Called internally by `ingestMrvData` on each successful ingestion.
   */
  private pushMrvEvent(projectId: string, point: MrvDataPoint): void {
    const subject = this.projectStreams.get(projectId);
    if (subject) {
      subject.next({ data: point });
    }
  }

  /**
   * Set or clear a per-project anomaly threshold override.
   * Pass thresholdBps=0 to clear the override and revert to global threshold.
   */
  async setProjectAnomalyThreshold(
    projectId: string,
    thresholdBps: number,
  ): Promise<{ projectId: string; thresholdBps: number | null }> {
    if (
      !Number.isInteger(thresholdBps) ||
      thresholdBps < 0 ||
      thresholdBps > 10000
    ) {
      throw new BadRequestException(
        'thresholdBps must be an integer between 0 and 10000',
      );
    }

    const signer = this.keypairService.getAdminKeypair();
    const nonceResponse = await this.stellarService.invokeContract(
      this.contractId,
      'get_nonce',
      [nativeToScVal(signer.publicKey(), { type: 'address' })],
      signer,
    );
    const nonce = (
      scValToNative(
        (nonceResponse as unknown as Record<string, unknown>)
          .returnValue as Parameters<typeof scValToNative>[0],
      ) as bigint
    ).toString();

    const args = [
      nativeToScVal(signer.publicKey(), { type: 'address' }),
      nativeToScVal(projectId, { type: 'string' }),
      nativeToScVal(BigInt(thresholdBps), { type: 'u32' }),
      nativeToScVal(BigInt(nonce), { type: 'u64' }),
    ];

    await this.stellarService.invokeContract(
      this.contractId,
      'set_project_anomaly_threshold',
      args,
      signer,
    );

    this.logger.log(
      `Set anomaly threshold for project ${projectId} to ${thresholdBps} bps`,
    );

    return {
      projectId,
      thresholdBps: thresholdBps === 0 ? null : thresholdBps,
    };
  }
}
