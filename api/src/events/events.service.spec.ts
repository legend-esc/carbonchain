import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { EventsService } from './events.service';
import { StellarService } from '../stellar/stellar.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { CacheService } from '../common/cache.service';
import { EventEntity } from './event.entity';

/** Build a chainable QueryBuilder mock that resolves with `rows`. */
function makeQb(rows: unknown[]) {
  const qb = {
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(rows),
  };
  return qb;
}

describe('EventsService', () => {
  let service: EventsService;
  let stellarService: StellarService;
  let webhooksService: WebhooksService;
  let cacheService: CacheService;

  const mockRepository = {
    find: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    count: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventsService,
        {
          provide: getRepositoryToken(EventEntity),
          useValue: mockRepository,
        },
        {
          provide: StellarService,
          useValue: {
            getContractEvents: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockImplementation((key: string, def?: unknown) => {
              if (key === 'EVENT_STORE_MAX_SIZE') return 1000;
              if (key === 'CREDIT_REGISTRY_CONTRACT_ID') return 'C1';
              return def;
            }),
          },
        },
        {
          provide: WebhooksService,
          useValue: {
            triggerWebhooks: jest.fn().mockResolvedValue(undefined),
            processQueue: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: CacheService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn().mockResolvedValue(undefined),
            setIfAbsent: jest.fn().mockResolvedValue(true),
            del: jest.fn().mockResolvedValue(undefined),
            delPattern: jest.fn().mockResolvedValue(undefined),
            invalidateTag: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    service = module.get<EventsService>(EventsService);
    stellarService = module.get<StellarService>(StellarService);
    webhooksService = module.get<WebhooksService>(WebhooksService);
    cacheService = module.get<CacheService>(CacheService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('onModuleInit', () => {
    it('should load last synced ledger per contract from DB', async () => {
      mockRepository.findOne.mockResolvedValue({
        id: 'e1',
        contractId: 'C1',
        eventType: 'CreditMinted',
        ledger: '500',
        timestamp: '1700000000',
        data: {},
      });
      await service.onModuleInit();
      expect(mockRepository.findOne).toHaveBeenCalledWith({
        where: { contractId: 'C1' },
        order: { ledger: 'DESC' },
      });
      expect((service as any).lastLedgerCache.get('C1')).toBe(500);
    });

    it('handles missing last event', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      await service.onModuleInit();
      expect((service as any).lastLedgerCache.get('C1')).toBeUndefined();
    });
  });

  // ─── getEvents — keyset / cursor pagination (Issue #931) ───────────────

  describe('getEvents', () => {
    it('returns events and a nextCursor when lookahead row is present', async () => {
      const rows = Array.from({ length: 51 }, (_, i) => ({
        id: `e${i}`,
        contractId: 'C1',
        eventType: 'CreditMinted',
        ledger: `${100 - i}`,
        timestamp: '1700000000',
        data: {},
      }));
      const qb = makeQb(rows);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getEvents();
      expect(qb.take).toHaveBeenCalledWith(51);
      expect(result.events).toHaveLength(50);
      expect(result.nextCursor).toBe('e49'); // last row id of the page
    });

    it('returns null nextCursor when row count is an exact multiple of pageSize', async () => {
      const rows = Array.from({ length: 50 }, (_, i) => ({
        id: `e${i}`,
        contractId: 'C1',
        eventType: 'CreditMinted',
        ledger: `${100 - i}`,
        timestamp: '1700000000',
        data: {},
      }));
      const qb = makeQb(rows);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getEvents();
      expect(result.events).toHaveLength(50);
      expect(result.nextCursor).toBeNull();
    });

    it('returns null nextCursor when page is not full', async () => {
      const rows = [
        {
          id: 'only-event',
          contractId: 'C1',
          eventType: 'CreditMinted',
          ledger: '10',
          timestamp: '1700000000',
          data: {},
        },
      ];
      const qb = makeQb(rows);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getEvents();
      expect(result.nextCursor).toBeNull();
    });

    it('returns empty events and null nextCursor when repository is empty', async () => {
      const qb = makeQb([]);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getEvents();
      expect(result.events).toEqual([]);
      expect(result.nextCursor).toBeNull();
    });

    it('caps page size at 200 (requests 201 for lookahead)', async () => {
      const qb = makeQb([]);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      await service.getEvents(undefined, undefined, 999, 0);
      expect(qb.take).toHaveBeenCalledWith(201);
    });

    it('applies contractId filter via andWhere', async () => {
      const qb = makeQb([]);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      await service.getEvents('C1', undefined);
      expect(qb.andWhere).toHaveBeenCalledWith('e.contractId = :contractId', {
        contractId: 'C1',
      });
    });

    it('applies eventType filter via andWhere', async () => {
      const qb = makeQb([]);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      await service.getEvents(undefined, 'CreditMinted');
      expect(qb.andWhere).toHaveBeenCalledWith('e.eventType = :eventType', {
        eventType: 'CreditMinted',
      });
    });

    it('applies keyset WHERE clause when beforeCursor is provided', async () => {
      // First call: anchor lookup via findOne
      mockRepository.findOne.mockResolvedValueOnce({
        id: 'cursor-id',
        ledger: '100',
      });
      const qb = makeQb([]);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      await service.getEvents(undefined, undefined, 50, 0, 'cursor-id');

      expect(qb.andWhere).toHaveBeenCalledWith(
        '(e.ledger < :anchorLedger OR (e.ledger = :anchorLedger AND e.id < :anchorId))',
        { anchorLedger: '100', anchorId: 'cursor-id' },
      );
    });

    it('falls back to offset skip when beforeCursor is absent and skip > 0', async () => {
      const qb = makeQb([]);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      await service.getEvents(undefined, undefined, 50, 10);
      expect(qb.skip).toHaveBeenCalledWith(10);
    });

    it('does not call skip when skip is 0 and no cursor provided', async () => {
      const qb = makeQb([]);
      mockRepository.createQueryBuilder.mockReturnValue(qb);

      await service.getEvents(undefined, undefined, 50, 0);
      expect(qb.skip).not.toHaveBeenCalled();
    });
  });

  describe('getEventById', () => {
    it('should return undefined when event is not found', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      const event = await service.getEventById('nope');
      expect(event).toBeUndefined();
    });

    it('should return the mapped event', async () => {
      mockRepository.findOne.mockResolvedValue({
        id: 'e1',
        contractId: 'C1',
        eventType: 'CreditMinted',
        ledger: '10',
        timestamp: '1700000000',
        data: { value: {} },
      });
      const event = await service.getEventById('e1');
      expect(event).toMatchObject({ id: 'e1', type: 'CreditMinted' });
    });
  });

  describe('indexEvents', () => {
    it('should skip if previous run is still in progress', async () => {
      (service as any).isIndexing = true;
      const debugSpy = jest
        .spyOn(service['logger'], 'debug')
        .mockImplementation();
      await service.indexEvents();
      expect(debugSpy).toHaveBeenCalledWith(
        'Skipping indexEvents — previous run still in progress',
      );
    });

    it('should index new events and trigger webhooks', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      mockRepository.create.mockImplementation((e: unknown) => e);
      mockRepository.save.mockResolvedValue(undefined);
      mockRepository.count.mockResolvedValue(0);

      (stellarService.getContractEvents as jest.Mock).mockResolvedValue([
        {
          id: 'abc',
          contractId: 'C1',
          ledger: 42,
          txHash: 'tx1',
          topic: ['CreditMinted'],
          value: {},
        },
      ]);

      (service as any).lastLedgerCache.set('C1', 41);

      await (service as any).indexContractEvents('C1');

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'C1-42-abc' }),
      );
      expect(webhooksService.triggerWebhooks).toHaveBeenCalledWith(
        'CreditMinted',
        expect.objectContaining({ id: 'C1-42-abc', ledger: 42 }),
      );
      expect((service as any).lastLedgerCache.get('C1')).toBe(42);
    });

    it('should skip events that already exist (idempotency)', async () => {
      mockRepository.findOne.mockResolvedValue({ id: 'C1-42-abc' });

      (stellarService.getContractEvents as jest.Mock).mockResolvedValue([
        {
          id: 'abc',
          contractId: 'C1',
          ledger: 42,
          txHash: 'tx1',
          topic: [],
          value: {},
        },
      ]);

      await (service as any).indexContractEvents('C1');

      expect(mockRepository.save).not.toHaveBeenCalled();
      expect(webhooksService.triggerWebhooks).not.toHaveBeenCalled();
    });

    it('should invalidate cache on credit status change events', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      mockRepository.create.mockImplementation((e: unknown) => e);
      mockRepository.save.mockResolvedValue(undefined);
      mockRepository.count.mockResolvedValue(0);

      (stellarService.getContractEvents as jest.Mock).mockResolvedValue([
        {
          id: 'abc',
          contractId: 'C1',
          ledger: 42,
          txHash: 'tx1',
          topic: ['CreditMinted'],
          value: {},
        },
      ]);

      await (service as any).indexContractEvents('C1');

      expect(cacheService.invalidateTag).toHaveBeenCalledWith('credits:list');
    });

    it('should trim the event store when it exceeds the max size', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      mockRepository.create.mockImplementation((e: unknown) => e);
      mockRepository.save.mockResolvedValue(undefined);
      mockRepository.count.mockResolvedValue(1001);
      mockRepository.find.mockResolvedValue([{ id: 'C1-1-aaa' }]);
      mockRepository.delete.mockResolvedValue(undefined);

      (stellarService.getContractEvents as jest.Mock).mockResolvedValue([
        {
          id: 'abc',
          contractId: 'C1',
          ledger: 42,
          txHash: 'tx1',
          topic: [],
          value: {},
        },
      ]);

      await (service as any).indexContractEvents('C1');

      expect(mockRepository.count).toHaveBeenCalled();
      expect(mockRepository.delete).toHaveBeenCalledWith(['C1-1-aaa']);
    });
  });

  describe('handleReorg', () => {
    it('should delete events from the reverted ledger and update last ledger', async () => {
      mockRepository.delete.mockResolvedValue(undefined);
      mockRepository.findOne.mockResolvedValue({
        id: 'e1',
        contractId: 'C1',
        eventType: 'CreditMinted',
        ledger: '40',
        timestamp: '1700000000',
        data: {},
      });

      (service as any).lastLedgerCache.set('C1', 42);

      await service.handleReorg('C1', 41);

      expect(mockRepository.delete).toHaveBeenCalledWith({
        contractId: 'C1',
        ledger: 41,
      });
      expect((service as any).lastLedgerCache.get('C1')).toBe(40);
    });
  });

  describe('xdr.ScVal topic decoding, ledgerClosedAt & distributed lock (#1551)', () => {
    it('decodes xdr.ScVal symbol and string topics via scValToNative', async () => {
      const { xdr } = jest.requireActual<typeof import('@stellar/stellar-sdk')>(
        '@stellar/stellar-sdk',
      );
      mockRepository.findOne.mockResolvedValue(null);
      mockRepository.create.mockImplementation((e: unknown) => e);
      mockRepository.save.mockResolvedValue(undefined);
      mockRepository.count.mockResolvedValue(0);

      (stellarService.getContractEvents as jest.Mock).mockResolvedValue([
        {
          id: 'scval-1',
          contractId: 'C1',
          ledger: 101,
          txHash: 'tx-scval',
          ledgerClosedAt: '2025-03-01T12:00:00Z',
          topic: [xdr.ScVal.scvSymbol('CreditMinted')],
          value: {},
        },
      ]);

      await (service as any).indexContractEvents('C1');

      expect(mockRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'C1-101-scval-1',
          eventType: 'CreditMinted',
          timestamp: Math.floor(Date.parse('2025-03-01T12:00:00Z') / 1000),
        }),
      );
      expect(cacheService.invalidateTag).toHaveBeenCalledWith('credits:list');
      expect(webhooksService.triggerWebhooks).toHaveBeenCalledWith(
        'CreditMinted',
        expect.objectContaining({ type: 'CreditMinted' }),
      );
    });

    it('skips indexEvents when distributed Redis lock is already held', async () => {
      (cacheService.setIfAbsent as jest.Mock).mockResolvedValueOnce(false);

      await service.indexEvents();

      expect(stellarService.getContractEvents).not.toHaveBeenCalled();
      expect(cacheService.del).not.toHaveBeenCalled();
    });

    it('acquires and releases the distributed Redis lock around indexEvents', async () => {
      (cacheService.setIfAbsent as jest.Mock).mockResolvedValueOnce(true);

      await service.indexEvents();

      expect(cacheService.setIfAbsent).toHaveBeenCalledWith(
        'events:index:lock',
        expect.any(Number),
        25,
      );
      expect(cacheService.del).toHaveBeenCalledWith('events:index:lock');
    });
  });
});
