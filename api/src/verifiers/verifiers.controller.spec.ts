import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import request from 'supertest';
import { CacheService } from '../common/cache.service';
import { StellarService } from '../stellar/stellar.service';
import { VerifiersController } from './verifiers.controller';
import { VerifiersService } from './verifiers.service';
import { VerifierMetricsService } from './verifier-metrics.service';
import { DepositStakeDto, WithdrawStakeDto } from './dto/stake.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../admin/admin.guard';
import { VerifierReputation } from '../../../shared';

// ── Minimal mock for VerifiersService ─────────────────────────────────────────
const VALID_ADDRESS =
  'GBCI2DH7MEKQUTCXZ7YLEVOZHDMBWPCMB6V46ZQHOUN2BHBWRWYY2JRP';
const UNKNOWN_ADDRESS =
  'GAGMTFWZSEDGZ6GQWDDA3QOW54BQE3GEIVSIVZHY6KOHQ4WY26F7VOL7';
const INVALID_ADDRESS = 'not-a-stellar-address';

const VALID_CONTRACT_ID =
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

const mockVerifiersService = {
  listVerifiers: jest.fn(),
  getVerifier: jest.fn(),
  getPendingCredits: jest.fn(),
  getApprovalHistory: jest.fn(),
  approveCredit: jest.fn(),
  getReputation: jest.fn(),
  depositStake: jest.fn(),
  withdrawStake: jest.fn(),
};

const mockVerifierMetricsService = {
  getMetrics: jest.fn(),
};

const mockConfigService = {
  get: jest.fn((key: string) => {
    if (key === 'STELLAR_NETWORK') return 'testnet';
    if (key === 'JWT_SECRET') return 'test-secret';
    return undefined;
  }),
};

const mockStellarService = {
  readContract: jest.fn(),
  invokeContract: jest.fn(),
};

const mockCacheService = {
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
};

describe('VerifiersController', () => {
  let controller: VerifiersController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [VerifiersController],
      providers: [
        { provide: VerifiersService, useValue: mockVerifiersService },
        {
          provide: VerifierMetricsService,
          useValue: mockVerifierMetricsService,
        },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: StellarService, useValue: mockStellarService },
        { provide: CacheService, useValue: mockCacheService },
      ],
    }).compile();

    controller = module.get<VerifiersController>(VerifiersController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ── GET :address/reputation ───────────────────────────────────────────────

  describe('getReputation', () => {
    it('returns HTTP 200 with reputation for a known verifier', async () => {
      const reputation: VerifierReputation = {
        address: VALID_ADDRESS,
        approvalCount: 5,
        disputeCount: 1,
      };
      mockVerifiersService.getReputation.mockResolvedValueOnce(reputation);

      const result = await controller.getReputation(VALID_ADDRESS);

      expect(mockVerifiersService.getReputation).toHaveBeenCalledWith(
        VALID_ADDRESS,
      );
      expect(result).toEqual(reputation);
    });

    it('returns HTTP 400 (BadRequestException) for an invalid Stellar address', async () => {
      await expect(controller.getReputation(INVALID_ADDRESS)).rejects.toThrow(
        BadRequestException,
      );
      // Service must NOT be called — the guard should fire first
      expect(mockVerifiersService.getReputation).not.toHaveBeenCalled();
    });

    it('returns HTTP 400 for an empty string address', async () => {
      await expect(controller.getReputation('')).rejects.toThrow(
        BadRequestException,
      );
      expect(mockVerifiersService.getReputation).not.toHaveBeenCalled();
    });

    it('propagates HTTP 404 from the service for an unknown verifier', async () => {
      mockVerifiersService.getReputation.mockRejectedValueOnce(
        new NotFoundException(`Verifier ${UNKNOWN_ADDRESS} not found`),
      );

      await expect(controller.getReputation(UNKNOWN_ADDRESS)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('includes the address in the response payload', async () => {
      const reputation: VerifierReputation = {
        address: VALID_ADDRESS,
        approvalCount: 10,
        disputeCount: 0,
      };
      mockVerifiersService.getReputation.mockResolvedValueOnce(reputation);

      const result = await controller.getReputation(VALID_ADDRESS);
      expect(result.address).toBe(VALID_ADDRESS);
      expect(result.approvalCount).toBe(10);
      expect(result.disputeCount).toBe(0);
    });
  });

  // ── #1537 — DepositStakeDto / WithdrawStakeDto & StellarAddressPipe ───────

  describe('DepositStakeDto validation (#1537)', () => {
    it('accepts a valid Stellar contract ID, positive amount, and non-negative nonce', async () => {
      const dto = plainToInstance(DepositStakeDto, {
        tokenId: VALID_CONTRACT_ID,
        amount: '100000000',
        nonce: '0',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it('rejects a G... public key as tokenId (expects C... contract ID)', async () => {
      const dto = plainToInstance(DepositStakeDto, {
        tokenId: VALID_ADDRESS,
        amount: '100000000',
        nonce: '0',
      });
      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'tokenId')).toBe(true);
    });

    it('rejects zero, negative, and non-numeric amounts', async () => {
      for (const amount of ['0', '-100', 'abc', '12.5', '']) {
        const dto = plainToInstance(DepositStakeDto, {
          tokenId: VALID_CONTRACT_ID,
          amount,
          nonce: '1',
        });
        const errors = await validate(dto);
        expect(errors.some((e) => e.property === 'amount')).toBe(true);
      }
    });

    it('rejects negative and non-numeric nonces', async () => {
      for (const nonce of ['-1', 'abc', '']) {
        const dto = plainToInstance(DepositStakeDto, {
          tokenId: VALID_CONTRACT_ID,
          amount: '100',
          nonce,
        });
        const errors = await validate(dto);
        expect(errors.some((e) => e.property === 'nonce')).toBe(true);
      }
    });
  });

  describe('WithdrawStakeDto validation (#1537)', () => {
    it('accepts a valid Stellar contract ID and non-negative nonce', async () => {
      const dto = plainToInstance(WithdrawStakeDto, {
        tokenId: VALID_CONTRACT_ID,
        nonce: '5',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it('rejects invalid tokenId and invalid nonce', async () => {
      const dto = plainToInstance(WithdrawStakeDto, {
        tokenId: 'invalid-contract',
        nonce: '-5',
      });
      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'tokenId')).toBe(true);
      expect(errors.some((e) => e.property === 'nonce')).toBe(true);
    });
  });

  describe('HTTP ValidationPipe & StellarAddressPipe (#1537)', () => {
    it('rejects invalid Stellar address on GET /verifiers/:address with 400', async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [VerifiersController],
        providers: [
          { provide: VerifiersService, useValue: mockVerifiersService },
          {
            provide: VerifierMetricsService,
            useValue: mockVerifierMetricsService,
          },
          { provide: ConfigService, useValue: mockConfigService },
          { provide: StellarService, useValue: mockStellarService },
          { provide: CacheService, useValue: mockCacheService },
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(AdminGuard)
        .useValue({ canActivate: () => true })
        .compile();

      const app = moduleRef.createNestApplication();
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
      );
      await app.init();

      await request(app.getHttpServer())
        .get(`/verifiers/${INVALID_ADDRESS}`)
        .expect(400);
      expect(mockVerifiersService.getVerifier).not.toHaveBeenCalled();

      await request(app.getHttpServer())
        .post(`/verifiers/${VALID_ADDRESS}/stake/deposit`)
        .send({
          tokenId: VALID_CONTRACT_ID,
          amount: '100',
          nonce: '0',
          extraField: 'should-fail',
        })
        .expect(400);

      await app.close();
    });
  });
});
