/**
 * #1303 — ReconciliationService unit tests
 *
 * Covers:
 *  - drift detection and correction via reconcileIds()
 *  - discrepancy logging to reconciliation_discrepancies
 *  - webhook alert fired when drift > 0 in runNightlyReconciliation()
 *  - no alert when no drift is found
 */
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getDataSourceToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import {
  ReconciliationService,
  RECONCILIATION_LOCK_KEY,
} from './reconciliation.service';
import { CreditEntity } from '../credits/credit.entity';
import { StellarService } from '../stellar/stellar.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { CacheService } from '../common/cache.service';
import { CreditStatus } from '@shared';
import client from 'prom-client';

// ── helpers ──────────────────────────────────────────────────────────────────

function makeCredit(
  id: string,
  status: CreditStatus = CreditStatus.Active,
): CreditEntity {
  const c = new CreditEntity();
  c.id = id;
  c.status = status;
  c.projectId = 'proj-1';
  c.issuer = 'GISSUER';
  c.owner = 'GOWNER';
  c.vintageYear = 2024;
  c.methodology = 'VCS';
  c.geography = 'NG';
  c.tonnes = '1000000';
  c.ipfsHash = 'Qm000';
  c.issuedAt = 1700000000;
  return c;
}

// ── mocks ─────────────────────────────────────────────────────────────────────

const mockStellarService = { readContract: jest.fn() };
const mockConfigService = {
  get: jest.fn().mockReturnValue('CCREDITREGISTRY'),
};
const mockDataSource = { query: jest.fn().mockResolvedValue([]) };
const mockWebhooksService = {
  triggerWebhooks: jest.fn().mockResolvedValue(undefined),
};
const mockCacheService = {
  setIfAbsent: jest.fn().mockResolvedValue(true),
  del: jest.fn().mockResolvedValue(undefined),
};

let inMemoryCredits: CreditEntity[] = [];

const mockCreditRepo = {
  find: jest
    .fn()
    .mockImplementation(({ skip = 0, take = 100 }) =>
      Promise.resolve(inMemoryCredits.slice(skip, skip + take)),
    ),
  findOne: jest
    .fn()
    .mockImplementation(({ where: { id } }) =>
      Promise.resolve(inMemoryCredits.find((c) => c.id === id) ?? null),
    ),
  save: jest.fn().mockImplementation((c: CreditEntity) => {
    const idx = inMemoryCredits.findIndex((x) => x.id === c.id);
    if (idx >= 0) inMemoryCredits[idx] = c;
    return Promise.resolve(c);
  }),
};

// ── suite ─────────────────────────────────────────────────────────────────────

describe('ReconciliationService', () => {
  let service: ReconciliationService;

  beforeEach(async () => {
    inMemoryCredits = [];
    jest.clearAllMocks();
    client.register.clear();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReconciliationService,
        { provide: getRepositoryToken(CreditEntity), useValue: mockCreditRepo },
        { provide: StellarService, useValue: mockStellarService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: getDataSourceToken(), useValue: mockDataSource },
        { provide: WebhooksService, useValue: mockWebhooksService },
        { provide: CacheService, useValue: mockCacheService },
      ],
    }).compile();

    service = module.get<ReconciliationService>(ReconciliationService);
  });

  // ── reconcileIds ──────────────────────────────────────────────────────────

  describe('reconcileIds — direct-chain mutation simulation', () => {
    it('detects and corrects a drifted credit (DB=Active, chain=retired)', async () => {
      const creditId = 'deadbeef';
      inMemoryCredits.push(makeCredit(creditId, CreditStatus.Active));

      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: 'retired',
        owner: 'GOWNER',
        tonnes: '1000000',
      });

      const drifts = await service.reconcileIds([creditId]);

      expect(drifts).toHaveLength(1);
      expect(drifts[0]).toMatchObject({
        creditId,
        dbStatus: CreditStatus.Active,
        chainStatus: 'retired',
      });
      expect(mockCreditRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: creditId, status: 'retired' }),
      );
    });

    it('detects and corrects owner and tonnes drift', async () => {
      const creditId = 'deadbeef';
      inMemoryCredits.push(makeCredit(creditId, CreditStatus.Active));

      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: CreditStatus.Active,
        owner: 'GNEWOWNER',
        tonnes: '500000',
      });

      const drifts = await service.reconcileIds([creditId]);

      expect(drifts).toHaveLength(1);
      expect(drifts[0]).toMatchObject({
        creditId,
        dbOwner: 'GOWNER',
        chainOwner: 'GNEWOWNER',
        dbTonnes: '1000000',
        chainTonnes: '500000',
      });
      expect(mockCreditRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: creditId,
          owner: 'GNEWOWNER',
          tonnes: '500000',
        }),
      );
    });

    it('logs a discrepancy row for each drift', async () => {
      const creditId = 'deadbeef';
      inMemoryCredits.push(makeCredit(creditId, CreditStatus.Active));

      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: 'retired',
        owner: 'GOWNER',
        tonnes: '1000000',
      });

      await service.reconcileIds([creditId]);

      expect(mockDataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO reconciliation_discrepancies'),
        expect.arrayContaining(['credit', creditId]),
      );
    });

    it('returns no drifts when DB and chain agree', async () => {
      const creditId = 'aabbccdd';
      inMemoryCredits.push(makeCredit(creditId, CreditStatus.Active));

      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: CreditStatus.Active,
        owner: 'GOWNER',
        tonnes: '1000000',
      });

      const drifts = await service.reconcileIds([creditId]);
      expect(drifts).toHaveLength(0);
      expect(mockCreditRepo.save).not.toHaveBeenCalled();
    });

    it('skips a credit whose chain status cannot be read', async () => {
      const creditId = 'ff001122';
      inMemoryCredits.push(makeCredit(creditId, CreditStatus.Active));

      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce(null);

      const drifts = await service.reconcileIds([creditId]);
      expect(drifts).toHaveLength(0);
    });

    it('skips a credit not found in the DB', async () => {
      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: 'retired',
        owner: 'GOWNER',
        tonnes: '1000000',
      });
      const drifts = await service.reconcileIds(['nonexistent']);
      expect(drifts).toHaveLength(0);
    });
  });

  // ── runNightlyReconciliation ──────────────────────────────────────────────

  describe('runNightlyReconciliation', () => {
    it('runs without throwing when there are no credits', async () => {
      await expect(service.runNightlyReconciliation()).resolves.not.toThrow();
    });

    it('skips execution when distributed Redis lock is already held', async () => {
      mockCacheService.setIfAbsent.mockResolvedValueOnce(false);
      inMemoryCredits.push(makeCredit('aa', CreditStatus.Active));

      const result = await service.runNightlyReconciliation();

      expect(result).toEqual({
        skipped: true,
        driftCount: 0,
        correctedCount: 0,
      });
      expect(mockCreditRepo.find).not.toHaveBeenCalled();
      expect(mockCacheService.del).not.toHaveBeenCalled();
    });

    it('releases distributed Redis lock after execution', async () => {
      mockCacheService.setIfAbsent.mockResolvedValueOnce(true);

      await service.runNightlyReconciliation();

      expect(mockCacheService.setIfAbsent).toHaveBeenCalledWith(
        RECONCILIATION_LOCK_KEY,
        expect.objectContaining({ pid: expect.any(Number) }),
        expect.any(Number),
      );
      expect(mockCacheService.del).toHaveBeenCalledWith(
        RECONCILIATION_LOCK_KEY,
      );
    });

    it('fires a webhook alert when drift is detected', async () => {
      inMemoryCredits.push(makeCredit('aa', CreditStatus.Active));

      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: 'retired',
        owner: 'GOWNER',
        tonnes: '1000000',
      });

      await service.runNightlyReconciliation();

      expect(mockWebhooksService.triggerWebhooks).toHaveBeenCalledWith(
        'reconciliation.drift_detected',
        expect.objectContaining({ driftCount: 1, correctedCount: 1 }),
      );
    });

    it('does NOT fire a webhook when there is no drift', async () => {
      inMemoryCredits.push(makeCredit('bb', CreditStatus.Active));

      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: CreditStatus.Active,
        owner: 'GOWNER',
        tonnes: '1000000',
      });

      await service.runNightlyReconciliation();

      expect(mockWebhooksService.triggerWebhooks).not.toHaveBeenCalled();
    });

    it('corrects drifted rows across a full DB scan', async () => {
      inMemoryCredits.push(
        makeCredit('aa', CreditStatus.Active),
        makeCredit('bb', CreditStatus.Active),
      );

      jest
        .spyOn(service, 'fetchChainCredit')
        .mockResolvedValueOnce({
          status: 'retired',
          owner: 'GOWNER',
          tonnes: '1000000',
        })
        .mockResolvedValueOnce({
          status: CreditStatus.Active,
          owner: 'GOWNER',
          tonnes: '1000000',
        });

      await service.runNightlyReconciliation();

      expect(mockCreditRepo.save).toHaveBeenCalledTimes(1);
      expect(mockCreditRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'aa', status: 'retired' }),
      );
    });

    it('does not throw when webhook service fails', async () => {
      inMemoryCredits.push(makeCredit('cc', CreditStatus.Active));
      jest.spyOn(service, 'fetchChainCredit').mockResolvedValueOnce({
        status: 'retired',
        owner: 'GOWNER',
        tonnes: '1000000',
      });
      mockWebhooksService.triggerWebhooks.mockRejectedValueOnce(
        new Error('webhook delivery failed'),
      );

      await expect(service.runNightlyReconciliation()).resolves.not.toThrow();
    });
  });

  // ── logDiscrepancy ────────────────────────────────────────────────────────

  describe('logDiscrepancy', () => {
    it('writes an INSERT to reconciliation_discrepancies', async () => {
      await service.logDiscrepancy({
        entityType: 'credit',
        entityId: 'abc123',
        dbStatus: 'active',
        chainStatus: 'retired',
        corrected: true,
      });

      expect(mockDataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO reconciliation_discrepancies'),
        expect.arrayContaining(['credit', 'abc123', 'active', 'retired', true]),
      );
    });

    it('does not throw when the DB write fails', async () => {
      mockDataSource.query.mockRejectedValueOnce(new Error('DB unavailable'));
      await expect(
        service.logDiscrepancy({
          entityType: 'offer',
          entityId: 'offer-1',
          dbStatus: 'open',
          chainStatus: 'closed',
        }),
      ).resolves.not.toThrow();
    });
  });

  // ── reconcileOffers ───────────────────────────────────────────────────────

  describe('reconcileOffers', () => {
    it('logs a discrepancy when an offer is returned as active=false by the contract', async () => {
      // Simulate the contract returning an offer with active=false
      mockStellarService.readContract.mockResolvedValueOnce([
        {
          id: BigInt(42),
          active: false,
          seller: 'GSELLER',
          price_xlm: BigInt(1000000),
        },
      ]);
      jest.spyOn(service, 'fetchChainStatus').mockResolvedValue(null);

      const result = await service.reconcileOffers();
      expect(result.detected).toBe(1);
      expect(mockDataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO reconciliation_discrepancies'),
        expect.arrayContaining(['offer', '42', 'active', 'closed', false]),
      );
    });

    it('returns 0 drift when all offers are active', async () => {
      mockStellarService.readContract.mockResolvedValueOnce([
        { id: BigInt(1), active: true },
        { id: BigInt(2), active: true },
      ]);

      const result = await service.reconcileOffers();
      expect(result.detected).toBe(0);
    });

    it('paginates past 500 offers until exhausted', async () => {
      const page1 = Array.from({ length: 500 }, (_, i) => ({
        id: BigInt(i + 1),
        active: true,
      }));
      const page2 = [
        { id: BigInt(501), active: true },
        { id: BigInt(502), active: false },
      ];
      mockStellarService.readContract
        .mockResolvedValueOnce(page1)
        .mockResolvedValueOnce(page2);

      const result = await service.reconcileOffers();

      expect(mockStellarService.readContract).toHaveBeenCalledTimes(2);
      expect(result.detected).toBe(1);
      expect(mockDataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO reconciliation_discrepancies'),
        expect.arrayContaining(['offer', '502', 'active', 'closed', false]),
      );
    });

    it('returns 0 and skips gracefully when MARKETPLACE_CONTRACT_ID is not set', async () => {
      // Service constructed with empty marketplace contract id
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'CREDIT_REGISTRY_CONTRACT_ID') return 'CCREDITREGISTRY';
        if (key === 'MARKETPLACE_CONTRACT_ID') return '';
        return undefined;
      });

      // Re-create service with empty marketplace contract
      client.register.clear();
      const module = await Test.createTestingModule({
        providers: [
          ReconciliationService,
          {
            provide: getRepositoryToken(CreditEntity),
            useValue: mockCreditRepo,
          },
          { provide: StellarService, useValue: mockStellarService },
          { provide: ConfigService, useValue: mockConfigService },
          { provide: getDataSourceToken(), useValue: mockDataSource },
          { provide: WebhooksService, useValue: mockWebhooksService },
        ],
      }).compile();

      const svc = module.get<ReconciliationService>(ReconciliationService);
      const result = await svc.reconcileOffers();
      expect(result.detected).toBe(0);
      expect(mockStellarService.readContract).not.toHaveBeenCalled();
    });
  });
});
