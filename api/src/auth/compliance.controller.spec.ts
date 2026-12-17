import { ConfigService } from '@nestjs/config';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { ComplianceController } from './compliance.controller';
import { ComplianceService } from './compliance.service';

describe('ComplianceController security', () => {
  const secret = 'test-webhook-secret';
  const payload = Buffer.from(
    JSON.stringify({ userId: 'GUSER', status: 'VERIFIED', tier: 3 }),
  );
  const service = {
    verifyWebhookSignature: jest.fn(),
    updateKycStatus: jest.fn().mockResolvedValue({ userId: 'GUSER' }),
    getKycRecord: jest.fn().mockResolvedValue({ userId: 'GUSER' }),
  };
  const config = { get: jest.fn().mockReturnValue(secret) };
  const controller = new ComplianceController(
    service as unknown as ComplianceService,
    config as unknown as ConfigService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    config.get.mockReturnValue(secret);
  });

  it.each([
    ['missing secret', '', 'sig'],
    ['missing signature', secret, ''],
  ])('rejects webhook with %s', async (_name, configuredSecret, signature) => {
    config.get.mockReturnValue(configuredSecret);
    await expect(
      controller.receiveKycWebhook({ rawBody: payload } as never, signature),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(service.updateKycStatus).not.toHaveBeenCalled();
  });

  it('rejects a bad signature and never updates KYC', async () => {
    service.verifyWebhookSignature.mockReturnValue(false);
    await expect(
      controller.receiveKycWebhook(
        { rawBody: payload } as never,
        '0'.repeat(64),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(service.updateKycStatus).not.toHaveBeenCalled();
  });

  it('accepts valid HMAC and updates KYC', async () => {
    const signature = createHmac('sha256', secret)
      .update(payload)
      .digest('hex');
    service.verifyWebhookSignature.mockReturnValue(true);
    await controller.receiveKycWebhook(
      { rawBody: payload } as never,
      signature,
    );
    expect(service.verifyWebhookSignature).toHaveBeenCalledWith(
      payload,
      signature,
      secret,
    );
    expect(service.updateKycStatus).toHaveBeenCalledWith(
      'GUSER',
      'VERIFIED',
      3,
    );
  });

  it('requires webhook raw body to be present', async () => {
    await expect(
      controller.receiveKycWebhook({} as never, 'signature'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('allows users to read their own KYC and forbids cross-user reads', async () => {
    await expect(
      controller.getKycRecord('GUSER', { user: { account: 'GUSER' } } as never),
    ).resolves.toEqual({ userId: 'GUSER' });
    await expect(
      controller.getKycRecord('GOTHER', {
        user: { account: 'GUSER' },
      } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('denies KYC reads when no authenticated user is attached', async () => {
    await expect(
      controller.getKycRecord('GUSER', {} as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.getKycRecord).not.toHaveBeenCalled();
  });

  it('allows admins to read another user KYC record', async () => {
    await expect(
      controller.getKycRecord('GUSER', {
        user: { account: 'GADMIN', role: 'admin' },
      } as never),
    ).resolves.toEqual({ userId: 'GUSER' });
  });
});
