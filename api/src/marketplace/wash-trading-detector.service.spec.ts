import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { WashTradingDetectorService } from './wash-trading-detector.service';
import { CreditEntity } from '../credits/credit.entity';
import { RetirementEntity } from '../retirement/retirement.entity';
import { EventEntity } from '../events/event.entity';

describe('WashTradingDetectorService', () => {
  let service: WashTradingDetectorService;
  let mockCreditRepo: { find: jest.Mock };
  let mockRetirementRepo: { find: jest.Mock };
  let mockEventRepo: { find: jest.Mock };

  beforeEach(async () => {
    mockCreditRepo = { find: jest.fn().mockResolvedValue([]) };
    mockRetirementRepo = { find: jest.fn().mockResolvedValue([]) };
    mockEventRepo = { find: jest.fn().mockResolvedValue([]) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WashTradingDetectorService,
        {
          provide: getRepositoryToken(CreditEntity),
          useValue: mockCreditRepo,
        },
        {
          provide: getRepositoryToken(RetirementEntity),
          useValue: mockRetirementRepo,
        },
        {
          provide: getRepositoryToken(EventEntity),
          useValue: mockEventRepo,
        },
      ],
    }).compile();

    service = module.get<WashTradingDetectorService>(
      WashTradingDetectorService,
    );
  });

  it('queries only recent retirements and referenced credit IDs with minimal column projection', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockRetirementRepo.find.mockResolvedValue([
      {
        id: 'ret-1',
        creditId: 'credit-1',
        buyer: 'WALLET_B',
        retiredAt: nowSec - 60,
      },
    ]);
    mockCreditRepo.find.mockResolvedValue([
      { id: 'credit-1', owner: 'WALLET_A' },
    ]);

    await service.detectWashTrades();

    expect(mockRetirementRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        select: ['id', 'creditId', 'buyer', 'retiredAt'],
        where: expect.objectContaining({
          retiredAt: expect.anything(),
        }),
      }),
    );

    expect(mockCreditRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        select: ['id', 'owner'],
        where: expect.objectContaining({
          id: expect.anything(),
        }),
      }),
    );
  });

  it('skips querying credits when there are no recent retirements or transfer events', async () => {
    mockRetirementRepo.find.mockResolvedValue([]);
    mockEventRepo.find.mockResolvedValue([]);

    await service.detectWashTrades();

    expect(mockCreditRepo.find).not.toHaveBeenCalled();
    expect(service.getSuspiciousCreditIds()).toEqual([]);
  });

  it('does not flag legitimate single-owner self-retirements as wash trades', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockRetirementRepo.find.mockResolvedValue([
      {
        id: 'ret-self-1',
        creditId: 'credit-self',
        buyer: 'OWNER_A',
        retiredAt: nowSec - 120,
      },
      {
        id: 'ret-self-2',
        creditId: 'credit-self',
        buyer: 'OWNER_A',
        retiredAt: nowSec - 60,
      },
    ]);
    mockCreditRepo.find.mockResolvedValue([
      { id: 'credit-self', owner: 'OWNER_A' },
    ]);

    await service.detectWashTrades();

    expect(service.isSuspicious('credit-self')).toBe(false);
    expect(service.getSuspiciousCreditIds()).toEqual([]);
  });

  it('flags true 2-party wash loops (A -> B -> A) via retirement counterparties', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockRetirementRepo.find.mockResolvedValue([
      {
        id: 'ret-1',
        creditId: 'credit-wash-2',
        buyer: 'PARTY_B',
        retiredAt: nowSec - 300,
      },
      {
        id: 'ret-2',
        creditId: 'credit-wash-2',
        buyer: 'PARTY_A',
        retiredAt: nowSec - 100,
      },
    ]);
    mockCreditRepo.find.mockResolvedValue([
      { id: 'credit-wash-2', owner: 'PARTY_A' },
    ]);

    await service.detectWashTrades();

    expect(service.isSuspicious('credit-wash-2')).toBe(true);
    expect(service.getSuspiciousCreditIds()).toEqual(['credit-wash-2']);
  });

  it('flags true 2-party wash loops detected from EventEntity transfer history', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockEventRepo.find.mockResolvedValue([
      {
        id: 'ev-1',
        eventType: 'CreditTransferred',
        timestamp: nowSec - 200,
        data: { creditId: 'credit-ev-loop', from: 'PARTY_A', to: 'PARTY_B' },
      },
      {
        id: 'ev-2',
        eventType: 'CreditTransferred',
        timestamp: nowSec - 100,
        data: { creditId: 'credit-ev-loop', from: 'PARTY_B', to: 'PARTY_A' },
      },
    ]);
    mockCreditRepo.find.mockResolvedValue([
      { id: 'credit-ev-loop', owner: 'PARTY_A' },
    ]);

    await service.detectWashTrades();

    expect(service.isSuspicious('credit-ev-loop')).toBe(true);
  });
});
