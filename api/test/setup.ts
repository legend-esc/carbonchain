// E2E test environment defaults.
// These are set unconditionally so the Joi validation schema is always
// satisfied regardless of what is (or isn't) in the shell environment.
// Real secrets are never used here — these values are for testing only.
process.env.ADMIN_SECRET_KEY ??=
  'SCI7YTM2J5ZQOQ4SI5L5ZCXZDTXSMONGDFFHGQCPWAP6CCRBPYRCIATS';
process.env.DATABASE_URL ??=
  'postgresql://postgres:postgres@localhost:5432/carbonchain';
process.env.JWT_SECRET ??= 'test-jwt-secret-with-enough-length-for-validation';
const TEST_CONTRACT_ID = 'C' + 'A'.repeat(55);
process.env.CREDIT_REGISTRY_CONTRACT_ID ??= TEST_CONTRACT_ID;
process.env.MARKETPLACE_CONTRACT_ID ??= TEST_CONTRACT_ID;
process.env.RETIREMENT_CONTRACT_ID ??= TEST_CONTRACT_ID;
process.env.MRV_ORACLE_CONTRACT_ID ??= TEST_CONTRACT_ID;
process.env.IPFS_API_KEY ??= 'test-ipfs-api-key';
process.env.IPFS_SECRET_KEY ??= 'test-ipfs-secret-key';
process.env.STELLAR_NETWORK ??= 'testnet';
process.env.STELLAR_HORIZON_URL ??= 'https://horizon-testnet.stellar.org';
process.env.STELLAR_SOROBAN_RPC ??= 'https://soroban-testnet.stellar.org';
process.env.ORACLE_WEBHOOK_SECRET ??= 'test-oracle-webhook-secret-key';
