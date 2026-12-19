import { Test, TestingModule } from '@nestjs/testing';
import {
  StreamableFile,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import request from 'supertest';
import { RetirementController } from './retirement.controller';
import { RetirementService } from './retirement.service';
import { CertificateService } from './certificate.service';
import { CertHashReconciler } from './cert-hash-reconciler.service';
import { CalculatorService } from './calculator.service';
import { RetireTxService } from './retire-tx.service';
import { RetirementRecord } from '../../../shared';
import { StellarAddressPipe } from '../common/pipes/stellar-address.pipe';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../admin/admin.guard';

const mockRetirementService = {
  retire: jest.fn(),
  batchRetire: jest.fn(),
  getRetirement: jest.fn(),
  listRetirements: jest.fn(),
  getRetirementsByAccount: jest.fn(),
  verifyCertificate: jest.fn(),
};

const mockCertificateService = {
  generateAndPin: jest.fn(),
  generatePdf: jest.fn(),
};

const mockCertHashReconciler = {
  reconcile: jest.fn(),
  reconcileOne: jest.fn(),
};

// A valid Stellar ed25519 public key (G + 55 base32 chars, 56 total).
const VALID_STELLAR_ADDRESS =
  'GBSOK5REZRYMHX5ZJNDZUPUKLDVSAXTJ6D5OKXWOEENUTLZHOP2TWZDY';

describe('RetirementController', () => {
  let controller: RetirementController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [RetirementController],
      providers: [
        { provide: RetirementService, useValue: mockRetirementService },
        { provide: CertificateService, useValue: mockCertificateService },
        { provide: CertHashReconciler, useValue: mockCertHashReconciler },
        { provide: CalculatorService, useValue: { estimate: jest.fn() } },
        {
          provide: RetireTxService,
          useValue: { buildBatchRetireXdr: jest.fn() },
        },
        StellarAddressPipe,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(AdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<RetirementController>(RetirementController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('downloadCertificate', () => {
    it('should return a StreamableFile with correct type and disposition', async () => {
      const retirementId = 'test-retirement-id';
      const mockRetirement: RetirementRecord = {
        id: retirementId,
        credit_id: 'credit-123',
        buyer: 'buyer-address',
        tonnes_retired: '1000000',
        reason: 'Testing',
        retired_at: 1234567890,
        tx_hash: 'hash-123',
      };
      const mockPdfBuffer = Buffer.from('PDF content');

      mockRetirementService.getRetirement.mockResolvedValueOnce(mockRetirement);
      mockCertificateService.generatePdf.mockResolvedValueOnce(mockPdfBuffer);

      const result = await controller.downloadCertificate(retirementId);

      expect(result).toBeInstanceOf(StreamableFile);
      // Verify the StreamableFile carries the correct metadata.
      const options = result.getHeaders();
      expect(options['type']).toBe('application/pdf');
      expect(options['disposition']).toBe(
        `attachment; filename="retirement-certificate-${retirementId}.pdf"`,
      );
    });

    it('should call generatePdf with the correct CertificateData', async () => {
      const retirementId = 'abc-123';
      const mockRetirement: RetirementRecord = {
        id: retirementId,
        credit_id: 'credit-456',
        buyer: 'GBUYER',
        tonnes_retired: '2000000',
        reason: 'Scope 3',
        retired_at: 9999999,
        tx_hash: 'txhash',
      };
      const mockPdfBuffer = Buffer.from('%PDF-1.4');

      mockRetirementService.getRetirement.mockResolvedValueOnce(mockRetirement);
      mockCertificateService.generatePdf.mockResolvedValueOnce(mockPdfBuffer);

      await controller.downloadCertificate(retirementId);

      expect(mockCertificateService.generatePdf).toHaveBeenCalledWith({
        retirementId,
        creditId: mockRetirement.credit_id,
        buyer: mockRetirement.buyer,
        tonnes: mockRetirement.tonnes_retired,
        reason: mockRetirement.reason,
        timestamp: mockRetirement.retired_at,
      });
    });

    it('should include vintageYear in CertificateData when present on record', async () => {
      const retirementId = 'abc-vintage';
      const mockRetirement: RetirementRecord = {
        id: retirementId,
        credit_id: 'credit-vintage',
        buyer: 'GBUYER',
        tonnes_retired: '500000',
        reason: 'Scope 1',
        retired_at: 1700000000,
        tx_hash: 'txhash-vintage',
        vintage_year: 2025,
      };
      const mockPdfBuffer = Buffer.from('%PDF-1.4');

      mockRetirementService.getRetirement.mockResolvedValueOnce(mockRetirement);
      mockCertificateService.generatePdf.mockResolvedValueOnce(mockPdfBuffer);

      await controller.downloadCertificate(retirementId);

      expect(mockCertificateService.generatePdf).toHaveBeenCalledWith({
        retirementId,
        creditId: mockRetirement.credit_id,
        buyer: mockRetirement.buyer,
        tonnes: mockRetirement.tonnes_retired,
        reason: mockRetirement.reason,
        timestamp: mockRetirement.retired_at,
        vintageYear: 2025,
      });
    });

    it('should throw NotFoundException when retirement is not found', async () => {
      const retirementId = 'non-existent-id';

      // Service returns null to simulate a missing record.
      mockRetirementService.getRetirement.mockResolvedValueOnce(null);

      await expect(
        controller.downloadCertificate(retirementId),
      ).rejects.toThrow(NotFoundException);
      expect(mockRetirementService.getRetirement).toHaveBeenCalledWith(
        retirementId,
      );
      expect(mockCertificateService.generatePdf).not.toHaveBeenCalled();
    });

    it('should propagate errors from generatePdf', async () => {
      const retirementId = 'test-id';
      const mockRetirement: RetirementRecord = {
        id: retirementId,
        credit_id: 'credit-123',
        buyer: 'buyer-address',
        tonnes_retired: '1000000',
        reason: 'Testing',
        retired_at: 1234567890,
        tx_hash: 'hash-123',
      };

      mockRetirementService.getRetirement.mockResolvedValueOnce(mockRetirement);
      mockCertificateService.generatePdf.mockRejectedValueOnce(
        new Error('PDF generation failed'),
      );

      await expect(
        controller.downloadCertificate(retirementId),
      ).rejects.toThrow('PDF generation failed');
    });

    it('should not use @Res() — method signature has no Response parameter', () => {
      // Verify the handler accepts only `certificateId` (no raw Response injection).
      const paramLength = controller.downloadCertificate.length;
      expect(paramLength).toBe(1);
    });
  });

  // === listRetirements — limit clamping

  describe('listRetirements — limit clamping', () => {
    const pageResult = { data: [], total: 0, page: 1, limit: 20 };

    it('passes an in-range limit unchanged', async () => {
      mockRetirementService.listRetirements.mockResolvedValueOnce(pageResult);
      await controller.listRetirements(1, 20);
      expect(mockRetirementService.listRetirements).toHaveBeenCalledWith(1, 20);
    });

    it('clamps limit above 100 down to 100', async () => {
      mockRetirementService.listRetirements.mockResolvedValueOnce(pageResult);
      await controller.listRetirements(1, 9999);
      expect(mockRetirementService.listRetirements).toHaveBeenCalledWith(
        1,
        100,
      );
    });

    it('clamps limit of 0 up to 1', async () => {
      mockRetirementService.listRetirements.mockResolvedValueOnce(pageResult);
      await controller.listRetirements(1, 0);
      expect(mockRetirementService.listRetirements).toHaveBeenCalledWith(1, 1);
    });

    it('clamps a negative limit up to 1', async () => {
      mockRetirementService.listRetirements.mockResolvedValueOnce(pageResult);
      await controller.listRetirements(1, -50);
      expect(mockRetirementService.listRetirements).toHaveBeenCalledWith(1, 1);
    });
  });

  // === getByAccount — limit clamping + Stellar address validation

  describe('getByAccount — limit clamping', () => {
    const pageResult = { data: [], total: 0, page: 1, limit: 20 };

    it('passes an in-range limit unchanged', async () => {
      mockRetirementService.getRetirementsByAccount.mockResolvedValueOnce(
        pageResult,
      );
      await controller.getByAccount(VALID_STELLAR_ADDRESS, 1, 20);
      expect(
        mockRetirementService.getRetirementsByAccount,
      ).toHaveBeenCalledWith(VALID_STELLAR_ADDRESS, 1, 20);
    });

    it('clamps limit above 100 down to 100', async () => {
      mockRetirementService.getRetirementsByAccount.mockResolvedValueOnce(
        pageResult,
      );
      await controller.getByAccount(VALID_STELLAR_ADDRESS, 1, 500);
      expect(
        mockRetirementService.getRetirementsByAccount,
      ).toHaveBeenCalledWith(VALID_STELLAR_ADDRESS, 1, 100);
    });

    it('clamps limit of 0 up to 1', async () => {
      mockRetirementService.getRetirementsByAccount.mockResolvedValueOnce(
        pageResult,
      );
      await controller.getByAccount(VALID_STELLAR_ADDRESS, 1, 0);
      expect(
        mockRetirementService.getRetirementsByAccount,
      ).toHaveBeenCalledWith(VALID_STELLAR_ADDRESS, 1, 1);
    });

    it('clamps a negative limit up to 1', async () => {
      mockRetirementService.getRetirementsByAccount.mockResolvedValueOnce(
        pageResult,
      );
      await controller.getByAccount(VALID_STELLAR_ADDRESS, 1, -10);
      expect(
        mockRetirementService.getRetirementsByAccount,
      ).toHaveBeenCalledWith(VALID_STELLAR_ADDRESS, 1, 1);
    });
  });

  describe('getByAccount — StellarAddressPipe', () => {
    it('accepts a valid Stellar address', async () => {
      mockRetirementService.getRetirementsByAccount.mockResolvedValueOnce({
        data: [],
        total: 0,
        page: 1,
        limit: 20,
      });

      // The pipe runs at the framework level; calling the method directly with
      // a pre-validated value verifies the happy path reaches the service.
      await controller.getByAccount(VALID_STELLAR_ADDRESS, 1, 20);
      expect(
        mockRetirementService.getRetirementsByAccount,
      ).toHaveBeenCalledWith(VALID_STELLAR_ADDRESS, 1, 20);
    });

    it('StellarAddressPipe throws BadRequestException for a junk string', () => {
      const pipe = new StellarAddressPipe();
      expect(() => pipe.transform('not-a-stellar-key')).toThrow(
        BadRequestException,
      );
    });

    it('StellarAddressPipe throws BadRequestException for an empty string', () => {
      const pipe = new StellarAddressPipe();
      expect(() => pipe.transform('')).toThrow(BadRequestException);
    });

    it('StellarAddressPipe accepts a valid key', () => {
      const pipe = new StellarAddressPipe();
      expect(pipe.transform(VALID_STELLAR_ADDRESS)).toBe(VALID_STELLAR_ADDRESS);
    });

    it('StellarAddressPipe rejects an address starting with S (secret key)', () => {
      const pipe = new StellarAddressPipe();
      // Stellar secret keys start with S, not G — must be rejected.
      expect(() =>
        pipe.transform(
          'SCZANGBA5RLKJSZDFNHH36MYQC5B5D53F2LHWKDV7Q4DGZCRDNZNMZW',
        ),
      ).toThrow(BadRequestException);
    });
  });

  // === #1533 — Both downloadCertificate routes registered and return 200 PDF

  describe('downloadCertificate routes (#1533)', () => {
    it('registers both :id/certificate and certificates/:id/download paths', () => {
      const paths = Reflect.getMetadata(
        PATH_METADATA,
        RetirementController.prototype.downloadCertificate,
      );
      expect(paths).toEqual([':id/certificate', 'certificates/:id/download']);
    });

    it('responds with HTTP 200 and application/pdf for both routes', async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [RetirementController],
        providers: [
          { provide: RetirementService, useValue: mockRetirementService },
          { provide: CertificateService, useValue: mockCertificateService },
          { provide: CertHashReconciler, useValue: mockCertHashReconciler },
          { provide: CalculatorService, useValue: { estimate: jest.fn() } },
          {
            provide: RetireTxService,
            useValue: { buildBatchRetireXdr: jest.fn() },
          },
          StellarAddressPipe,
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(AdminGuard)
        .useValue({ canActivate: () => true })
        .compile();

      const app = moduleRef.createNestApplication();
      await app.init();

      const mockRetirement: RetirementRecord = {
        id: 'ret-1',
        credit_id: 'credit-1',
        buyer: VALID_STELLAR_ADDRESS,
        tonnes_retired: '1000000',
        reason: 'Offset',
        retired_at: 1700000000,
        tx_hash: 'tx-1',
      };
      mockRetirementService.getRetirement.mockResolvedValue(mockRetirement);
      mockCertificateService.generatePdf.mockResolvedValue(
        Buffer.from('%PDF-1.4 test'),
      );

      await request(app.getHttpServer())
        .get('/retirement/ret-1/certificate')
        .expect(200)
        .expect('Content-Type', /application\/pdf/);

      await request(app.getHttpServer())
        .get('/retirement/certificates/ret-1/download')
        .expect(200)
        .expect('Content-Type', /application\/pdf/);

      await app.close();
    });
  });

  // === #1535 — reconcileCertHash passes :id to reconcileOne and enforces AdminGuard

  describe('reconcileCertHash (#1535)', () => {
    it('passes :id to certHashReconciler.reconcileOne', async () => {
      mockCertHashReconciler.reconcileOne.mockResolvedValueOnce('onchain');

      const result = await controller.reconcileCertHash('ret-42');

      expect(mockCertHashReconciler.reconcileOne).toHaveBeenCalledWith(
        'ret-42',
      );
      expect(mockCertHashReconciler.reconcile).not.toHaveBeenCalled();
      expect(result).toEqual({ triggered: true, retirementId: 'ret-42' });
    });

    it('propagates NotFoundException when retirement does not exist', async () => {
      mockCertHashReconciler.reconcileOne.mockRejectedValueOnce(
        new NotFoundException('Retirement missing-id not found'),
      );

      await expect(
        controller.reconcileCertHash('missing-id'),
      ).rejects.toThrow(NotFoundException);
    });

    it('applies JwtAuthGuard and AdminGuard on reconcileCertHash', () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        RetirementController.prototype.reconcileCertHash,
      );
      expect(guards).toEqual([JwtAuthGuard, AdminGuard]);
    });

    it('returns 403 Forbidden for non-admin users', async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [RetirementController],
        providers: [
          { provide: RetirementService, useValue: mockRetirementService },
          { provide: CertificateService, useValue: mockCertificateService },
          { provide: CertHashReconciler, useValue: mockCertHashReconciler },
          { provide: CalculatorService, useValue: { estimate: jest.fn() } },
          {
            provide: RetireTxService,
            useValue: { buildBatchRetireXdr: jest.fn() },
          },
          StellarAddressPipe,
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(AdminGuard)
        .useValue({
          canActivate: () => {
            throw new ForbiddenException('Admin access required');
          },
        })
        .compile();

      const app = moduleRef.createNestApplication();
      await app.init();

      await request(app.getHttpServer())
        .post('/retirement/certificates/ret-42/reconcile')
        .expect(403);

      expect(mockCertHashReconciler.reconcileOne).not.toHaveBeenCalled();
      await app.close();
    });
  });
});
