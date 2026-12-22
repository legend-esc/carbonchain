import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  UnauthorizedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Keypair, Transaction, Networks } from '@stellar/stellar-sdk';
import { AuthService } from './auth.service';
import { StellarKeypairService } from '../stellar/stellar-keypair.service';
import { CacheService } from '../common/cache.service';

const VALID_CLIENT = Keypair.random();

/**
 * Stateful in-memory cache double mirroring the async CacheService contract.
 * Methods are jest mocks so tests can assert on cache writes, while the backing
 * Map keeps read/write behaviour real.
 */
function createFakeCache() {
  const store = new Map<string, { value: unknown; expiry: number }>();

  const set = jest.fn(
    async (key: string, value: unknown, ttl = 0): Promise<boolean> => {
      store.set(key, { value, expiry: Math.floor(Date.now() / 1000) + ttl });
      return true;
    },
  );

  const get = jest.fn(async <T>(key: string): Promise<T | null> => {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiry && Math.floor(Date.now() / 1000) > entry.expiry) {
      store.delete(key);
      return null;
    }
    return entry.value as T;
  });

  const del = jest.fn(async (key: string): Promise<boolean> => {
    store.delete(key);
    return true;
  });

  const getDel = jest.fn(async <T>(key: string): Promise<T | null> => {
    const entry = store.get(key);
    store.delete(key);
    if (!entry) return null;
    if (entry.expiry && Math.floor(Date.now() / 1000) > entry.expiry) {
      return null;
    }
    return entry.value as T;
  });

  const mget = jest.fn(async <T>(keys: string[]): Promise<Array<T | null>> => {
    return keys.map((key) => {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiry && Math.floor(Date.now() / 1000) > entry.expiry) {
        store.delete(key);
        return null;
      }
      return entry.value as T;
    });
  });

  const scanKeys = jest.fn(async (pattern: string): Promise<string[]> => {
    const regex = new RegExp(
      '^' +
        pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') +
        '$',
    );
    return Array.from(store.keys()).filter((key) => regex.test(key));
  });

  const clear = (): void => {
    store.clear();
  };

  return { set, get, del, getDel, clear, mget, scanKeys };
}

type FakeCache = ReturnType<typeof createFakeCache>;

const mockConfigService = {
  get: jest.fn((key: string, def?: string) => {
    if (key === 'STELLAR_NETWORK') return 'TESTNET';
    if (key === 'HOME_DOMAIN') return 'localhost';
    return def;
  }),
};

const mockKeypairService = {
  getAdminKeypair: jest.fn().mockReturnValue(Keypair.random()),
};

const mockJwtService = {
  sign: jest.fn().mockReturnValue('signed.jwt.token'),
  decode: jest.fn().mockReturnValue({
    jti: 'jti-1',
    exp: Math.floor(Date.now() / 1000) + 3600,
  }),
};

/**
 * Tests for Issue #933 — rotating refresh tokens and short-lived access tokens.
 * Tests for Issue #932 — server nonce account binding.
 */
describe('AuthService', () => {
  let service: AuthService;
  let cache: FakeCache;
  let jwtService: jest.Mocked<JwtService>;
  let cacheService: jest.Mocked<CacheService>;

  beforeEach(async () => {
    cache = createFakeCache();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: StellarKeypairService, useValue: mockKeypairService },
        { provide: CacheService, useValue: cache },
        { provide: JwtService, useValue: mockJwtService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    jwtService = module.get(JwtService);
    cacheService = module.get(CacheService);
  });

  afterEach(() => {
    jest.clearAllMocks();
    cache.clear();
  });

  describe('SEP-10 network selection (#1520)', () => {
    it.each([
      ['mainnet', Networks.PUBLIC],
      ['public', Networks.PUBLIC],
      ['futurenet', Networks.FUTURENET],
      ['testnet', Networks.TESTNET],
      ['MAINNET', Networks.PUBLIC],
      ['PUBLIC', Networks.PUBLIC],
      ['FUTURENET', Networks.FUTURENET],
      ['TESTNET', Networks.TESTNET],
    ])('uses %s network passphrase', async (network, expected) => {
      mockConfigService.get.mockImplementation((key: string, def?: string) => {
        if (key === 'STELLAR_NETWORK') return network;
        if (key === 'HOME_DOMAIN') return 'localhost';
        return def;
      });
      const networkService = new AuthService(
        mockJwtService as unknown as JwtService,
        mockConfigService as unknown as ConfigService,
        mockKeypairService as unknown as StellarKeypairService,
        cacheService,
      );
      await expect(
        networkService.generateChallenge(VALID_CLIENT.publicKey()),
      ).resolves.toHaveProperty('network_passphrase', expected);
    });
  });

  // === generateChallenge — SEP-10 §3.1

  describe('generateChallenge', () => {
    it('rejects an invalid Stellar account', async () => {
      await expect(service.generateChallenge('not-a-key')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('returns an XDR transaction and network passphrase', async () => {
      const result = await service.generateChallenge(VALID_CLIENT.publicKey());
      expect(typeof result.transaction).toBe('string');
      expect(result.network_passphrase).toBe(Networks.TESTNET);
      // The XDR must parse back into a Transaction.
      const tx = new Transaction(result.transaction, result.network_passphrase);
      expect(tx.operations.some((op) => op.type === 'manageData')).toBe(true);
    });

    it('caches the nonce bound to the client account for replay protection', async () => {
      const result = await service.generateChallenge(VALID_CLIENT.publicKey());
      const tx = new Transaction(result.transaction, result.network_passphrase);
      const opValue = (
        tx.operations.find((op) => op.type === 'manageData') as any
      ).value as Uint8Array | Buffer;
      const nonce =
        opValue instanceof Buffer
          ? opValue.toString('base64')
          : Buffer.from(opValue).toString('base64');
      const cached = await cache.get<{ account: string }>(
        `sep10:nonce:${nonce}`,
      );
      expect(cached).toEqual({ account: VALID_CLIENT.publicKey() });
    });

    it('uses the server home domain in the manageData name', async () => {
      const result = await service.generateChallenge(VALID_CLIENT.publicKey());
      const tx = new Transaction(result.transaction, result.network_passphrase);
      const op = tx.operations.find((op) => op.type === 'manageData') as any;
      expect(op.name).toBe('localhost auth');
    });
  });

  // === verifyAndIssueToken — SEP-10 §3.3

  describe('verifyAndIssueToken', () => {
    async function signedChallenge(): Promise<string> {
      const { transaction, network_passphrase } =
        await service.generateChallenge(VALID_CLIENT.publicKey());
      const tx = new Transaction(transaction, network_passphrase);
      tx.sign(VALID_CLIENT); // client signs its own manageData op
      return tx.toEnvelope().toXDR('base64');
    }

    it('throws BadRequestException on unparseable XDR', async () => {
      await expect(
        service.verifyAndIssueToken('@@@not-xdr@@@'),
      ).rejects.toThrow(BadRequestException);
    });

    it('issues a JWT for a valid client-signed challenge', async () => {
      const signed = await signedChallenge();
      const result = await service.verifyAndIssueToken(signed);
      expect(result.access_token).toBe('signed.jwt.token');
      expect(mockJwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({
          account: VALID_CLIENT.publicKey(),
          jti: expect.any(String),
        }),
        expect.objectContaining({ expiresIn: 900 }),
      );
    });

    it('consumes the nonce so it cannot be replayed (double-use rejected)', async () => {
      const signed = await signedChallenge();
      await service.verifyAndIssueToken(signed);
      // A second verification with the same challenge must fail (nonce deleted).
      await expect(service.verifyAndIssueToken(signed)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('round-trips the nonce as base64 (regression for #254 type mismatch)', async () => {
      // The nonce extracted from the op value (a Buffer) must base64-encode to the
      // same string used as the cache key; otherwise verification fails with the
      // "nonce not found" error. This guards against the Buffer/base64 mismatch.
      const { transaction, network_passphrase } =
        await service.generateChallenge(VALID_CLIENT.publicKey());
      const tx = new Transaction(transaction, network_passphrase);
      const opValue = (
        tx.operations.find((op) => op.type === 'manageData') as any
      ).value as Uint8Array | Buffer;
      const nonce =
        opValue instanceof Buffer
          ? opValue.toString('base64')
          : Buffer.from(opValue).toString('base64');
      const before = await cache.get<{ account: string }>(
        `sep10:nonce:${nonce}`,
      );
      expect(before).toEqual({ account: VALID_CLIENT.publicKey() });

      tx.sign(VALID_CLIENT);
      // Should NOT throw "Challenge nonce not found or already used".
      await expect(
        service.verifyAndIssueToken(tx.toEnvelope().toXDR('base64')),
      ).resolves.toHaveProperty('access_token');
    });
  });

  // === logout — Issue #491 revocation

  describe('logout', () => {
    it('returns early when token is empty', async () => {
      await expect(service.logout('')).resolves.toBeUndefined();
      expect(mockJwtService.decode).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException for a token without a jti claim', async () => {
      mockJwtService.decode.mockReturnValueOnce({ exp: 9999999999 });
      await expect(service.logout('some.token.without.jti')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('blocklists the jti in the cache with a TTL', async () => {
      const jti = 'abc-123';
      const exp = Math.floor(Date.now() / 1000) + 3600;
      mockJwtService.decode.mockReturnValueOnce({ jti, exp });
      await service.logout('header.payload.sig');
      const blocked = await cache.get<boolean>(`auth:blocklist:jti:${jti}`);
      expect(blocked).toBe(true);
    });

    it('throws ServiceUnavailableException when the cache cannot persist', async () => {
      const brokenCache = {
        set: jest.fn().mockResolvedValue(false),
        get: jest.fn().mockResolvedValue(null),
        del: jest.fn().mockResolvedValue(true),
      };
      // Re-instantiate a service bound to the broken cache.
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          AuthService,
          { provide: ConfigService, useValue: mockConfigService },
          { provide: StellarKeypairService, useValue: mockKeypairService },
          { provide: CacheService, useValue: brokenCache },
          { provide: JwtService, useValue: mockJwtService },
        ],
      }).compile();
      const brokenService = module.get<AuthService>(AuthService);
      mockJwtService.decode.mockReturnValueOnce({
        jti: 'x',
        exp: Math.floor(Date.now() / 1000) + 100,
      });
      await expect(brokenService.logout('header.payload.sig')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('revokes the refresh family when a refresh_token is provided', async () => {
      const pair = await service.issueTokenPair('GACCOUNT');
      await service.logout('raw-bearer-token', pair.refresh_token);
      // Family key and token key should be deleted
      expect(cacheService.del).toHaveBeenCalledWith(
        expect.stringContaining('auth:refresh:family:'),
      );
      expect(cacheService.del).toHaveBeenCalledWith(
        expect.stringContaining('auth:refresh:token:'),
      );
    });

    it('adds the access token jti to the blocklist', async () => {
      await service.issueTokenPair('GACCOUNT');
      await service.logout('raw-bearer-token');
      expect(cacheService.set).toHaveBeenCalledWith(
        'auth:blocklist:jti:jti-1',
        true,
        expect.any(Number),
      );
    });
  });

  // === isTokenRevoked

  describe('isTokenRevoked', () => {
    it('returns true when the jti is blocklisted', async () => {
      await cache.set('auth:blocklist:jti:revoked-jti', true, 100);
      expect(await service.isTokenRevoked('revoked-jti')).toBe(true);
    });

    it('returns true after the jti is added to the blocklist', async () => {
      await cache.set('auth:blocklist:jti:blocked-jti', true, 100);
      const revoked = await service.isTokenRevoked('blocked-jti');
      expect(revoked).toBe(true);
    });

    it('returns false for a fresh JTI', async () => {
      const revoked = await service.isTokenRevoked('fresh-jti');
      expect(revoked).toBe(false);
    });

    it('returns false when the jti is unknown', async () => {
      expect(await service.isTokenRevoked('fresh-jti')).toBe(false);
    });
  });

  // === issueTokenPair — Issue #933

  describe('issueTokenPair', () => {
    it('returns an access_token, refresh_token, and expires_in', async () => {
      const result = await service.issueTokenPair('GACCOUNT');
      expect(result).toHaveProperty('access_token', 'signed.jwt.token');
      expect(result).toHaveProperty('refresh_token');
      expect(result).toHaveProperty('expires_in', 900);
      expect(typeof result.refresh_token).toBe('string');
    });

    it('stores refresh token metadata in cache', async () => {
      const result = await service.issueTokenPair('GACCOUNT');
      expect(cacheService.set).toHaveBeenCalledWith(
        expect.stringContaining('auth:refresh:token:'),
        expect.objectContaining({ account: 'GACCOUNT' }),
        expect.any(Number),
      );
      expect(cacheService.set).toHaveBeenCalledWith(
        expect.stringContaining('auth:refresh:family:'),
        result.refresh_token,
        expect.any(Number),
      );
    });

    it('preserves the provided familyId when rotating', async () => {
      const familyId = 'family-abc';
      await service.issueTokenPair('GACCOUNT', familyId);
      expect(cacheService.set).toHaveBeenCalledWith(
        `auth:refresh:family:${familyId}`,
        expect.any(String),
        expect.any(Number),
      );
    });
  });

  // === rotateRefreshToken — Issue #933

  describe('rotateRefreshToken', () => {
    it('issues a new token pair on valid rotation', async () => {
      const first = await service.issueTokenPair('GACCOUNT');

      // The family should now point to first.refresh_token.
      const result = await service.rotateRefreshToken(first.refresh_token);
      expect(result.access_token).toBe('signed.jwt.token');
      expect(result.refresh_token).not.toBe(first.refresh_token);
    });

    it('throws UnauthorizedException when token is not found', async () => {
      await expect(
        service.rotateRefreshToken('non-existent-token'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('detects replay: revoking family when an old token is re-used', async () => {
      const first = await service.issueTokenPair('GACCOUNT');
      // Rotate once — family now points to a NEW token
      await service.rotateRefreshToken(first.refresh_token);

      // Replay the first (now stale) token → should detect theft
      await expect(
        service.rotateRefreshToken(first.refresh_token),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  // === Session management — Issue #1173 / #1521

  describe('session indexing and listing', () => {
    it('stores session metadata under an account-scoped key', async () => {
      const result = await service.issueTokenPair('GACCOUNT', 'family-1');
      const session = await cache.get<{ account: string; familyId: string }>(
        'auth:session:GACCOUNT:family-1',
      );
      expect(session).toMatchObject({
        account: 'GACCOUNT',
        familyId: 'family-1',
      });
      expect(result.refresh_token).toBeDefined();
      expect(await cache.get('auth:session:family-1')).toBeNull();
    });

    it('lists only the requested account sessions using a single mget', async () => {
      await cache.set('auth:session:GACCOUNT:family-a', {
        familyId: 'family-a',
        account: 'GACCOUNT',
        createdAt: 1,
        lastUsedAt: 100,
      });
      await cache.set('auth:session:GACCOUNT:family-b', {
        familyId: 'family-b',
        account: 'GACCOUNT',
        createdAt: 2,
        lastUsedAt: 300,
      });
      await cache.set('auth:session:GOTHER:family-c', {
        familyId: 'family-c',
        account: 'GOTHER',
        createdAt: 3,
        lastUsedAt: 400,
      });
      cache.get.mockClear();
      cache.mget.mockClear();
      cache.scanKeys.mockClear();

      const sessions = await service.getActiveSessions('GACCOUNT');

      expect(sessions.map((s) => s.familyId)).toEqual(['family-b', 'family-a']);
      expect(cache.scanKeys).toHaveBeenCalledWith('auth:session:GACCOUNT:*');
      expect(cache.mget).toHaveBeenCalledTimes(1);
      expect(cache.mget).toHaveBeenCalledWith([
        'auth:session:GACCOUNT:family-a',
        'auth:session:GACCOUNT:family-b',
      ]);
      expect(cache.get).not.toHaveBeenCalled();
    });

    it('returns an empty list when the account has no sessions', async () => {
      cache.mget.mockClear();
      const sessions = await service.getActiveSessions('GEMPTY');
      expect(sessions).toEqual([]);
      expect(cache.mget).not.toHaveBeenCalled();
    });

    it('revokes a session at its account-scoped key', async () => {
      await service.issueTokenPair('GACCOUNT', 'family-1');
      await service.revokeSession('GACCOUNT', 'family-1');
      expect(await cache.get('auth:session:GACCOUNT:family-1')).toBeNull();
      expect(await service.getActiveSessions('GACCOUNT')).toEqual([]);
    });
  });

  // === jwtService / cacheService injection sanity

  describe('dependency wiring', () => {
    it('injects the jwt service and cache service', () => {
      expect(jwtService).toBeDefined();
      expect(cacheService).toBe(cache);
    });
  });
});
