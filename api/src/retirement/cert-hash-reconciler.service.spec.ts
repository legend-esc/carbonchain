import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CronExpression } from '@nestjs/schedule';
import { Keypair } from '@stellar/stellar-sdk';
import {
  CertHashReconciler,
  CERT_HASH_MAX_RETRIES,
  CERT_HASH_BASE_DELAY_MS,
  CERT_HASH_RECONCILE_LOCK_KEY,
  CERT_HASH_RECONCILE_LOCK_TTL_SECONDS,
} from './cert-hash-reconciler.service';
import { StellarService } from '../stellar/stellar.service';
import { StellarKeypairService } from '../stellar/stellar-keypair.service';
import { RETIREMENT_REPOSITORY } from './retirement.repository';
import { RetirementEntity } from './retirement.entity';
import { CacheService } from '../common/cache.service';

function makeEntity(
  overrides: Partial<RetirementEntity> = {},
): RetirementEntity {
  const entity = new RetirementEntity();
  entity.id = 'a'.repeat(64);
  entity.creditId = 'b'.repeat(64);
  entity.buyer = 'GBSOK5REZRYMHX5ZJNDZUPUKLDVSAXTJ6D5OKXWOEENUTLZHOP2TWZDY';
  entity.tonnesRetired = '1000000';
  entity.reason = 'Offset';
  entity.retiredAt = 1700000000;
  entity.txHash = 'tx-hash';
  entity.certificateIpfsHash = 'QmTestIpfsHash';
  entity.vintageYear = 2024;
  entity.ledgerSeq = 100;
  entity.txStatus = 'success';
  entity.certHashStatus = 'pending';
  entity.certHashRetries = 0;
  Object.assign(entity, overrides);
  return entity;
}

describe('CertHashReconciler', () => {
  let reconciler: CertHashReconciler;
  let setTimeoutSpy: jest.SpyInstance;

  const mockStellarService = {
    invokeContract: jest.fn(),
    confirmTransaction: jest.fn(),
  };

  const mockKeypair = Keypair.random();
  const mockKeypairService = {
    getAdminKeypair: jest.fn(() => mockKeypair),
  };

  const mockConfigService = {
    get: jest.fn((key: string, defaultValue?: string) => {
      if (key === 'RETIREMENT_CONTRACT_ID') return 'C'.padEnd(56, 'A');
      return defaultValue;
    }),
  };

  const mockRetirementRepo = {
    findById: jest.fn(),
    save: jest.fn((entity: RetirementEntity) => Promise.resolve(entity)),
    findPendingCertHash: jest.fn(),
  };

  const mockCacheService = {
    setIfAbsent: jest.fn(),
    del: jest.fn(),
  };

  beforeEach(async () => {
    // Execute backoff timers immediately so retry tests do not wait real seconds.
    setTimeoutSpy = jest
      .spyOn(global, 'setTimeout')
      .mockImplementation((cb: (...args: any[]) => void) => {
        cb();
        return 0 as unknown as NodeJS.Timeout;
      });

    mockCacheService.setIfAbsent.mockResolvedValue(true);
    mockCacheService.del.mockResolvedValue(undefined);
    mockStellarService.invokeContract.mockResolvedValue({ hash: 'tx123' });
    mockStellarService.confirmTransaction.mockResolvedValue({
      status: 'SUCCESS',
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CertHashReconciler,
        { provide: StellarService, useValue: mockStellarService },
        { provide: StellarKeypairService, useValue: mockKeypairService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: RETIREMENT_REPOSITORY, useValue: mockRetirementRepo },
        { provide: CacheService, useValue: mockCacheService },
      ],
    }).compile();

    reconciler = module.get<CertHashReconciler>(CertHashReconciler);
  });

  afterEach(() => {
    setTimeoutSpy.mockRestore();
    jest.clearAllMocks();
  });

  describe('Cron schedule metadata (#1536)', () => {
    it('decorates reconcile() with @Cron(CronExpression.EVERY_DAY_AT_1AM)', () => {
      const cronMeta = Reflect.getMetadata(
        'SCHEDULE_CRON_OPTIONS',
        CertHashReconciler.prototype.reconcile,
      );
      expect(cronMeta).toBeDefined();
      expect(cronMeta.cronTime).toBe(CronExpression.EVERY_DAY_AT_1AM);
    });
  });

  describe('reconcileOne (#1535)', () => {
    it('throws NotFoundException when retirement record does not exist', async () => {
      mockRetirementRepo.findById.mockResolvedValueOnce(undefined);

      await expect(reconciler.reconcileOne('missing-id')).rejects.toThrow(
        NotFoundException,
      );
      expect(mockStellarService.invokeContract).not.toHaveBeenCalled();
    });

    it('returns early without writing on-chain if already onchain', async () => {
      const entity = makeEntity({ certHashStatus: 'onchain' });
      mockRetirementRepo.findById.mockResolvedValueOnce(entity);

      const status = await reconciler.reconcileOne(entity.id);

      expect(status).toBe('onchain');
      expect(mockStellarService.invokeContract).not.toHaveBeenCalled();
    });

    it('reconciles the targeted retirement record on-chain', async () => {
      const entity = makeEntity({ certHashStatus: 'pending' });
      mockRetirementRepo.findById.mockResolvedValueOnce(entity);

      const status = await reconciler.reconcileOne(entity.id);

      expect(status).toBe('onchain');
      expect(entity.certHashStatus).toBe('onchain');
      expect(entity.certHashRetries).toBe(1);
      expect(mockStellarService.invokeContract).toHaveBeenCalledTimes(1);
    });
  });

  describe('Distributed lock & lock contention (#1536)', () => {
    it('acquires and releases Redis distributed lock around reconcile()', async () => {
      mockRetirementRepo.findPendingCertHash.mockResolvedValueOnce([]);

      await reconciler.reconcile();

      expect(mockCacheService.setIfAbsent).toHaveBeenCalledWith(
        CERT_HASH_RECONCILE_LOCK_KEY,
        expect.any(Number),
        CERT_HASH_RECONCILE_LOCK_TTL_SECONDS,
      );
      expect(mockRetirementRepo.findPendingCertHash).toHaveBeenCalledTimes(1);
      expect(mockCacheService.del).toHaveBeenCalledWith(
        CERT_HASH_RECONCILE_LOCK_KEY,
      );
    });

    it('skips reconciliation when lock is already held by another replica', async () => {
      mockCacheService.setIfAbsent.mockResolvedValueOnce(false);

      const result = await reconciler.reconcile();

      expect(result).toEqual({ attempted: 0, resolved: 0, stillPending: 0 });
      expect(mockRetirementRepo.findPendingCertHash).not.toHaveBeenCalled();
      expect(mockCacheService.del).not.toHaveBeenCalled();
    });
  });

  describe('Retry counter accuracy, backoff, and max retries (#1536)', () => {
    it('counts certHashRetries accurately without double-counting on first-attempt success', async () => {
      const entity = makeEntity({ certHashRetries: 0 });
      mockRetirementRepo.findById.mockResolvedValueOnce(entity);

      await reconciler.writeCertificateHash(entity.id, 'QmTestIpfsHash');

      expect(entity.certHashStatus).toBe('onchain');
      expect(entity.certHashRetries).toBe(1);
    });

    it('counts certHashRetries accurately without double-counting after failures then success', async () => {
      const entity = makeEntity({ certHashRetries: 0 });
      mockRetirementRepo.findById.mockResolvedValueOnce(entity);

      mockStellarService.invokeContract
        .mockRejectedValueOnce(new Error('transient 1'))
        .mockRejectedValueOnce(new Error('transient 2'))
        .mockResolvedValueOnce({ hash: 'tx-ok' });

      await reconciler.writeCertificateHash(entity.id, 'QmTestIpfsHash');

      expect(entity.certHashStatus).toBe('onchain');
      // 2 failures + 1 success = 3 total attempts (previously double-counted as 5)
      expect(entity.certHashRetries).toBe(3);

      // Exponential backoff delays: 1000ms, 2000ms
      expect(setTimeoutSpy).toHaveBeenNthCalledWith(
        1,
        expect.any(Function),
        CERT_HASH_BASE_DELAY_MS,
      );
      expect(setTimeoutSpy).toHaveBeenNthCalledWith(
        2,
        expect.any(Function),
        CERT_HASH_BASE_DELAY_MS * 2,
      );
    });

    it('marks certHashStatus as failure after exhausting CERT_HASH_MAX_RETRIES', async () => {
      const entity = makeEntity({ certHashRetries: 0 });
      mockRetirementRepo.findById.mockResolvedValueOnce(entity);
      mockStellarService.invokeContract.mockRejectedValue(
        new Error('persistent failure'),
      );

      await reconciler.writeCertificateHash(entity.id, 'QmTestIpfsHash');

      expect(entity.certHashStatus).toBe('failure');
      expect(entity.certHashRetries).toBe(CERT_HASH_MAX_RETRIES);
      expect(mockStellarService.invokeContract).toHaveBeenCalledTimes(
        CERT_HASH_MAX_RETRIES,
      );
      // 4 backoff sleeps between 5 attempts: 1s, 2s, 4s, 8s
      expect(setTimeoutSpy).toHaveBeenCalledTimes(CERT_HASH_MAX_RETRIES - 1);
      expect(setTimeoutSpy).toHaveBeenNthCalledWith(
        4,
        expect.any(Function),
        CERT_HASH_BASE_DELAY_MS * 8,
      );
    });
  });
});
