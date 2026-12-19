import { envValidationSchema } from './env-validation';

/**
 * Issue #46 — Verify that the Joi validation schema rejects missing required env vars.
 * Issue #255 — Verify that JWT_SECRET has minimum length 32 to prevent token forgery.
 * Issue #923 — Verify that ORACLE_WEBHOOK_SECRET is required and has minimum length 16.
 */

describe('Environment Variable Validation (#46, #255, #923)', () => {
  const validEnv = {
    ADMIN_SECRET_KEY:
      'SXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/carbonchain',
    JWT_SECRET: 'supersecret1234567890123456789012',
    ORACLE_WEBHOOK_SECRET: 'supersecretoraclekey123',
    STELLAR_NETWORK: 'testnet',
    STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
    STELLAR_SOROBAN_RPC: 'https://soroban-testnet.stellar.org',
    IPFS_API_KEY: 'test-ipfs-api-key',
    IPFS_SECRET_KEY: 'test-ipfs-secret-key',
  };

  it('passes with all required vars present', () => {
    const { error } = envValidationSchema.validate(validEnv);
    expect(error).toBeUndefined();
  });

  it('fails when ADMIN_SECRET_KEY is missing', () => {
    const { ADMIN_SECRET_KEY: _, ...rest } = validEnv;
    const { error } = envValidationSchema.validate(rest);
    expect(error).toBeDefined();
    expect(error!.message).toContain('ADMIN_SECRET_KEY');
  });

  it('fails when DATABASE_URL is missing', () => {
    const { DATABASE_URL: _, ...rest } = validEnv;
    const { error } = envValidationSchema.validate(rest);
    expect(error).toBeDefined();
    expect(error!.message).toContain('DATABASE_URL');
  });

  it('fails when JWT_SECRET is missing', () => {
    const { JWT_SECRET: _, ...rest } = validEnv;
    const { error } = envValidationSchema.validate(rest);
    expect(error).toBeDefined();
    expect(error!.message).toContain('JWT_SECRET');
  });

  it('fails when JWT_SECRET is shorter than 32 characters', () => {
    const invalidEnv = { ...validEnv, JWT_SECRET: 'short' };
    const { error } = envValidationSchema.validate(invalidEnv);
    expect(error).toBeDefined();
    expect(error!.message).toContain('JWT_SECRET');
  });

  it('fails when ORACLE_WEBHOOK_SECRET is missing', () => {
    const { ORACLE_WEBHOOK_SECRET: _, ...rest } = validEnv;
    const { error } = envValidationSchema.validate(rest);
    expect(error).toBeDefined();
    expect(error!.message).toContain('ORACLE_WEBHOOK_SECRET');
  });

  it('applies default PORT of 3000 when not set', () => {
    const { value } = envValidationSchema.validate(validEnv);
    expect(value.PORT).toBe(3000);
  });

  it('applies default STELLAR_NETWORK of testnet when not set', () => {
    const { STELLAR_NETWORK: _, ...rest } = validEnv;
    const { value } = envValidationSchema.validate(rest);
    expect(value.STELLAR_NETWORK).toBe('testnet');
  });

  it('accepts STELLAR_NETWORK of "mainnet"', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      STELLAR_NETWORK: 'mainnet',
    });
    expect(error).toBeUndefined();
  });

  it('accepts STELLAR_NETWORK of "public"', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      STELLAR_NETWORK: 'public',
    });
    expect(error).toBeUndefined();
  });

  it('accepts STELLAR_NETWORK of "futurenet"', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      STELLAR_NETWORK: 'futurenet',
    });
    expect(error).toBeUndefined();
  });

  it('rejects an unrecognised STELLAR_NETWORK value', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      STELLAR_NETWORK: 'staging-private',
    });
    expect(error).toBeDefined();
    expect(error!.message).toContain('STELLAR_NETWORK');
  });

  it('applies default LOG_LEVEL of info when not set', () => {
    const { value } = envValidationSchema.validate(validEnv);
    expect(value.LOG_LEVEL).toBe('info');
  });

  it('fails when LOG_LEVEL is not a recognized pino level', () => {
    const invalidEnv = { ...validEnv, LOG_LEVEL: 'verbose' };
    const { error } = envValidationSchema.validate(invalidEnv);
    expect(error).toBeDefined();
    expect(error!.message).toContain('LOG_LEVEL');
  });

  it('fails when IPFS_API_KEY is missing', () => {
    const { IPFS_API_KEY: _, ...rest } = validEnv;
    const { error } = envValidationSchema.validate(rest);
    expect(error).toBeDefined();
    expect(error!.message).toContain('IPFS_API_KEY');
  });

  it('fails when IPFS_SECRET_KEY is missing', () => {
    const { IPFS_SECRET_KEY: _, ...rest } = validEnv;
    const { error } = envValidationSchema.validate(rest);
    expect(error).toBeDefined();
    expect(error!.message).toContain('IPFS_SECRET_KEY');
  });

  // ── #923: ORACLE_WEBHOOK_SECRET ─────────────────────────────────────────

  it('fails when ORACLE_WEBHOOK_SECRET is missing', () => {
    const { ORACLE_WEBHOOK_SECRET: _, ...rest } = validEnv;
    const { error } = envValidationSchema.validate(rest);
    expect(error).toBeDefined();
    expect(error!.message).toContain('ORACLE_WEBHOOK_SECRET');
  });

  it('fails when ORACLE_WEBHOOK_SECRET is shorter than 16 characters', () => {
    const invalidEnv = { ...validEnv, ORACLE_WEBHOOK_SECRET: 'tooshort' };
    const { error } = envValidationSchema.validate(invalidEnv);
    expect(error).toBeDefined();
    expect(error!.message).toContain('ORACLE_WEBHOOK_SECRET');
  });

  it('passes when ORACLE_WEBHOOK_SECRET is exactly 16 characters', () => {
    const env = { ...validEnv, ORACLE_WEBHOOK_SECRET: 'exactly16charss!' };
    const { error } = envValidationSchema.validate(env);
    expect(error).toBeUndefined();
  });

  // ── #1516: ADMIN_SECRET_KEY format, CORS_ORIGINS, contract IDs, KYC secret ──

  const validContractId = 'C' + 'A'.repeat(55);

  it('rejects ADMIN_SECRET_KEY that is not a valid Stellar secret key', () => {
    for (const bad of [
      'not-a-secret',
      'G' + 'A'.repeat(55),
      'S' + 'A'.repeat(54),
      'S' + 'a'.repeat(55),
    ]) {
      const { error } = envValidationSchema.validate({
        ...validEnv,
        ADMIN_SECRET_KEY: bad,
      });
      expect(error).toBeDefined();
      expect(error!.message).toContain('ADMIN_SECRET_KEY');
    }
  });

  it('accepts CORS_ORIGINS as a comma-separated list of URIs', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      CORS_ORIGINS: 'https://app.example.com, http://localhost:4200',
    });
    expect(error).toBeUndefined();
  });

  it('allows CORS_ORIGINS to be omitted or empty', () => {
    const { CORS_ORIGINS: _ignored, ...withoutCors } = validEnv;
    expect(envValidationSchema.validate(withoutCors).error).toBeUndefined();
    expect(
      envValidationSchema.validate({ ...validEnv, CORS_ORIGINS: '' }).error,
    ).toBeUndefined();
  });

  it('rejects CORS_ORIGINS containing an invalid origin', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      CORS_ORIGINS: 'https://app.example.com,not-a-url',
    });
    expect(error).toBeDefined();
    expect(error!.message).toContain('CORS_ORIGINS');
  });

  it.each([
    'CREDIT_REGISTRY_CONTRACT_ID',
    'MARKETPLACE_CONTRACT_ID',
    'RETIREMENT_CONTRACT_ID',
    'MRV_ORACLE_CONTRACT_ID',
  ])('accepts a valid %s', (key) => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      [key]: validContractId,
    });
    expect(error).toBeUndefined();
  });

  it.each([
    'CREDIT_REGISTRY_CONTRACT_ID',
    'MARKETPLACE_CONTRACT_ID',
    'RETIREMENT_CONTRACT_ID',
    'MRV_ORACLE_CONTRACT_ID',
  ])('rejects a malformed %s', (key) => {
    for (const bad of ['C123', 'G' + 'A'.repeat(55), 'C' + 'a'.repeat(55)]) {
      const { error } = envValidationSchema.validate({
        ...validEnv,
        [key]: bad,
      });
      expect(error).toBeDefined();
      expect(error!.message).toContain(key);
    }
  });

  it('accepts KYC_WEBHOOK_SECRET of at least 16 characters', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      KYC_WEBHOOK_SECRET: 'supersecretkyckey123',
    });
    expect(error).toBeUndefined();
  });

  it('allows KYC_WEBHOOK_SECRET to be omitted', () => {
    const { error } = envValidationSchema.validate(validEnv);
    expect(error).toBeUndefined();
  });

  it('rejects KYC_WEBHOOK_SECRET shorter than 16 characters when set', () => {
    const { error } = envValidationSchema.validate({
      ...validEnv,
      KYC_WEBHOOK_SECRET: 'tooshort',
    });
    expect(error).toBeDefined();
    expect(error!.message).toContain('KYC_WEBHOOK_SECRET');
  });
});
