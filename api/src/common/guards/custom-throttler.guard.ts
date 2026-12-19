/**
 * #1302 / #1552 — Tiered rate-limiting guard.
 *
 * Extends ThrottlerGuard to share proxy-aware IP extraction (TRUST_PROXY /
 * TRUSTED_PROXY_CIDRS) and bounded, swept in-memory fallback storage.
 *
 * Extracts the client tier from either a verified JWT Bearer token (or
 * pre-verified req.user) or a constant-time-matched X-API-Key header and
 * applies one of three Redis-backed rate-limit counters:
 *
 *   Anonymous               — 60 req / min
 *   Authenticated User      — 300 req / min
 *   Verified Oracle/Partner — 1200 req / min
 *
 * Response headers on every HTTP/GraphQL response (when res is available):
 *   X-RateLimit-Limit     — quota for this tier
 *   X-RateLimit-Remaining — requests left in the current window
 *   X-RateLimit-Reset     — Unix epoch seconds when the window resets
 *
 * On 429 the response additionally carries:
 *   Retry-After           — seconds until the client may retry
 */
import {
  Injectable,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { createHash, timingSafeEqual } from 'crypto';
import { Request } from 'express';
import { CacheService } from '../cache.service';
import {
  MAX_STORE_ENTRIES,
  ThrottlerGuard,
  sweepStore,
} from '../throttler.guard';

// ── Tier definitions ──────────────────────────────────────────────────────────

export type RateLimitTier = 'anonymous' | 'authenticated' | 'oracle';

interface TierConfig {
  /** Requests per window. */
  limit: number;
  /** Window length in seconds. */
  windowSeconds: number;
}

const TIER_CONFIG: Record<RateLimitTier, TierConfig> = {
  anonymous: { limit: 60, windowSeconds: 60 },
  authenticated: { limit: 300, windowSeconds: 60 },
  oracle: { limit: 1200, windowSeconds: 60 },
};

/** Header name used to carry a partner / oracle API key. */
const API_KEY_HEADER = 'x-api-key';

/**
 * Oracle/Partner API keys are stored (in production) as a comma-separated
 * list in the ORACLE_API_KEYS environment variable so they can be injected
 * via secrets manager without a database round-trip on every request.
 */
function loadOracleApiKeys(): string[] {
  const raw = process.env['ORACLE_API_KEYS'] ?? '';
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
}

/**
 * Constant-time comparison of an incoming API key against the configured
 * ORACLE_API_KEYS list. Both values are SHA-256 hashed first so buffers are
 * always equal length (32 bytes) and key lengths are never leaked.
 */
function isOracleApiKey(apiKey: string, oracleKeys: string[]): boolean {
  if (oracleKeys.length === 0) return false;
  const candidateDigest = createHash('sha256').update(apiKey).digest();
  let matched = false;
  for (const key of oracleKeys) {
    const keyDigest = createHash('sha256').update(key).digest();
    if (timingSafeEqual(candidateDigest, keyDigest)) {
      matched = true;
    }
  }
  return matched;
}

// ── Guard ─────────────────────────────────────────────────────────────────────

@Injectable()
export class CustomThrottlerGuard extends ThrottlerGuard {
  private readonly fallbackJwtService = new JwtService();

  constructor(
    @Optional() cache?: CacheService,
    @Optional() reflector?: Reflector,
    @Optional() private readonly jwtService?: JwtService,
  ) {
    super(reflector ?? new Reflector(), cache);
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const { req, res } = this.extractReqRes(context);
    if (!req) {
      return true;
    }

    const tier = this.resolveTier(req);
    const config = TIER_CONFIG[tier];

    const ip = this.extractIp(req);
    const key = `tiered-throttle:${tier}:${ip}`;

    const result = await this.incrementTiered(
      key,
      config.limit,
      config.windowSeconds,
    );

    // Set informational rate-limit headers on every response when available.
    if (res && typeof res.set === 'function') {
      res.set('X-RateLimit-Limit', String(config.limit));
      res.set(
        'X-RateLimit-Remaining',
        String(Math.max(0, config.limit - result.count)),
      );
      res.set('X-RateLimit-Reset', String(result.resetEpoch));
    }

    if (result.exceeded) {
      const retryAfter = result.resetEpoch - Math.floor(Date.now() / 1000);
      if (res && typeof res.set === 'function') {
        res.set('Retry-After', String(Math.max(0, retryAfter)));
      }
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Too Many Requests',
          tier,
          retryAfter: Math.max(0, retryAfter),
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  // ── Tier resolution ────────────────────────────────────────────────────────

  /**
   * Resolves the client's rate-limit tier.
   *
   * Priority:
   *  1. X-API-Key matches ORACLE_API_KEYS (constant-time) → oracle
   *  2. Pre-verified req.user or valid JWT Bearer token   → authenticated
   *  3. Otherwise                                         → anonymous
   */
  resolveTier(req: Request): RateLimitTier {
    const headers = req.headers ?? {};
    const apiKey =
      typeof headers[API_KEY_HEADER] === 'string'
        ? headers[API_KEY_HEADER]
        : Array.isArray(headers[API_KEY_HEADER])
          ? headers[API_KEY_HEADER][0]
          : undefined;

    if (apiKey && isOracleApiKey(apiKey, loadOracleApiKeys())) {
      return 'oracle';
    }

    const reqWithUser = req as Request & { user?: unknown };
    if (reqWithUser.user) {
      return 'authenticated';
    }

    const auth = headers['authorization'];
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      const token = auth.slice(7).trim();
      if (token && this.verifyBearerToken(token)) {
        return 'authenticated';
      }
    }

    return 'anonymous';
  }

  private verifyBearerToken(token: string): boolean {
    try {
      if (this.jwtService) {
        this.jwtService.verify(token);
        return true;
      }
      const secret = process.env['JWT_SECRET'];
      if (!secret) {
        return false;
      }
      this.fallbackJwtService.verify(token, { secret });
      return true;
    } catch {
      return false;
    }
  }

  // ── Counter ────────────────────────────────────────────────────────────────

  /**
   * Atomically increments a rate-limit counter.
   * Uses Redis INCR + EXPIRE when Redis is available; bounded in-memory
   * fallback otherwise.
   */
  private async incrementTiered(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<{ count: number; exceeded: boolean; resetEpoch: number }> {
    // ── Redis path ────────────────────────────────────────────────────────────
    if (this.cache?.isConnected) {
      try {
        const count = await (this.cache as any).client?.incr(key);
        const countNum: number =
          typeof count === 'number' ? count : Number(count ?? 1);

        if (countNum === 1) {
          await (this.cache as any).client?.expire(key, windowSeconds);
        }

        const ttlRaw: unknown = await (this.cache as any).client?.ttl(key);
        const ttl: number = typeof ttlRaw === 'number' ? ttlRaw : windowSeconds;
        const resetEpoch = Math.floor(Date.now() / 1000) + Math.max(0, ttl);

        return {
          count: countNum,
          exceeded: countNum > limit,
          resetEpoch,
        };
      } catch (err) {
        this.logger.warn(
          `Redis rate-limit counter failed; using in-memory fallback: ${(err as Error).message}`,
        );
        // Fall through to in-memory.
      }
    }

    // ── In-memory fallback ────────────────────────────────────────────────────
    if (this.store.size > MAX_STORE_ENTRIES) {
      sweepStore(this.store);
    }
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    const record = this.store.get(key);

    if (!record || now > record.resetAt) {
      const resetAt = now + windowMs;
      this.store.set(key, { count: 1, resetAt });
      return {
        count: 1,
        exceeded: false,
        resetEpoch: Math.floor(resetAt / 1000),
      };
    }

    record.count += 1;
    return {
      count: record.count,
      exceeded: record.count > limit,
      resetEpoch: Math.floor(record.resetAt / 1000),
    };
  }
}
