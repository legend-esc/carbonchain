import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { MrvWebhookDto } from './mrv-webhook.dto';

describe('MrvWebhookDto Validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const validPayload = {
    oraclePublicKey: 'GCRZUKNU2J5GLSYTZR4OLO7OBJJVHSMVBGG7IVUZU5FXMFHUDCLDGQJX',
    projectId: 'PROJ-001',
    tonnesSequestered: '1000000',
    timestamp: 1735689600,
    nonce: 'a1b2c3d4',
    signature:
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
  };

  it('accepts a valid MRV webhook payload', async () => {
    const result = await pipe.transform(validPayload, {
      type: 'body',
      metatype: MrvWebhookDto,
    });
    expect(result).toBeInstanceOf(MrvWebhookDto);
    expect(result.projectId).toBe('PROJ-001');
  });

  it('rejects unknown/non-whitelisted properties', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, extraField: 'unexpected' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects empty oraclePublicKey', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, oraclePublicKey: '' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects empty projectId', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, projectId: '' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects non-numeric or negative tonnesSequestered', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, tonnesSequestered: 'abc' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { ...validPayload, tonnesSequestered: '-100' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects non-integer or non-positive timestamp', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, timestamp: 'not-a-number' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { ...validPayload, timestamp: 0 },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects empty nonce', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, nonce: '' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects non-hexadecimal signature', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, signature: 'not-valid-hex!' },
        { type: 'body', metatype: MrvWebhookDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
