import * as Joi from 'joi';

// Stellar StrKey formats: secret seeds start with S, contract IDs with C,
// each followed by 55 base32 characters ([A-Z2-7]).
const STELLAR_SECRET_KEY_PATTERN = /^S[A-Z2-7]{55}$/;
const STELLAR_CONTRACT_ID_PATTERN = /^C[A-Z2-7]{55}$/;

export const envValidationSchema = Joi.object({
  ADMIN_SECRET_KEY: Joi.string()
    .required()
    .pattern(STELLAR_SECRET_KEY_PATTERN)
    .messages({
      'string.pattern.base':
        'ADMIN_SECRET_KEY must be a 56-character Stellar secret key starting with S',
    }),
  DATABASE_URL: Joi.string().required(),
  // #559 — comma-separated read replica connection strings; optional.
  DATABASE_REPLICA_URLS: Joi.string().optional().allow(''),
  JWT_SECRET: Joi.string().required().min(32),
  ORACLE_WEBHOOK_SECRET: Joi.string().required().min(16),
  STELLAR_NETWORK: Joi.string()
    .valid('testnet', 'mainnet', 'public', 'futurenet')
    .default('testnet'),
  STELLAR_HORIZON_URL: Joi.string().uri().required(),
  STELLAR_SOROBAN_RPC: Joi.string().uri().required(),
  IPFS_API_KEY: Joi.string().required(),
  IPFS_SECRET_KEY: Joi.string().required(),
  PORT: Joi.number().default(3000),
  FRONTEND_URL: Joi.string().uri().optional(),
  // #1516 — comma-separated list of allowed CORS origins.
  CORS_ORIGINS: Joi.string()
    .optional()
    .allow('')
    .custom((value: string, helpers) => {
      const origins = value
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0);
      for (const origin of origins) {
        const { error } = Joi.string().uri().validate(origin);
        if (error) {
          return helpers.error('any.invalid');
        }
      }
      return value;
    })
    .messages({
      'any.invalid':
        'CORS_ORIGINS must be a comma-separated list of valid URIs',
    }),
  REDIS_URL: Joi.string().uri().optional(),
  LOG_LEVEL: Joi.string()
    .valid('fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent')
    .default('info'),
  WEBHOOK_ALLOWED_IPS: Joi.string().optional(),
  /**
   * Issue #945 — Explicit reverse-proxy trust policy for the throttler.
   *
   * TRUST_PROXY: boolean (0 or 1).
   *   0 (default) — no reverse proxy is trusted; the throttler always uses the
   *                 direct socket IP. x-forwarded-for is completely ignored.
   *                 Use in dev / direct-internet deployments.
   *   1           — the API sits behind a trusted reverse proxy (e.g. the nginx
   *                 container in docker-compose). XFF is honoured when the direct
   *                 connection comes from an address in TRUSTED_PROXY_CIDRS.
   *
   * TRUSTED_PROXY_CIDRS: comma-separated IPv4 CIDR list.
   *   Only meaningful when TRUST_PROXY=1. Overrides the default RFC1918 list.
   *   Example: "10.0.0.0/8,172.16.0.0/12"
   *   Set to empty string to trust nothing even when TRUST_PROXY=1.
   */
  TRUST_PROXY: Joi.number().integer().valid(0, 1).default(0),
  TRUSTED_PROXY_CIDRS: Joi.string().optional().allow(''),
  // #1516 — Stellar contract IDs (one per deployed contract).
  CREDIT_REGISTRY_CONTRACT_ID: Joi.string()
    .optional()
    .allow('')
    .pattern(STELLAR_CONTRACT_ID_PATTERN)
    .messages({
      'string.pattern.base':
        'CREDIT_REGISTRY_CONTRACT_ID must be a 56-character Stellar contract ID starting with C',
    }),
  MARKETPLACE_CONTRACT_ID: Joi.string()
    .optional()
    .allow('')
    .pattern(STELLAR_CONTRACT_ID_PATTERN)
    .messages({
      'string.pattern.base':
        'MARKETPLACE_CONTRACT_ID must be a 56-character Stellar contract ID starting with C',
    }),
  RETIREMENT_CONTRACT_ID: Joi.string()
    .optional()
    .allow('')
    .pattern(STELLAR_CONTRACT_ID_PATTERN)
    .messages({
      'string.pattern.base':
        'RETIREMENT_CONTRACT_ID must be a 56-character Stellar contract ID starting with C',
    }),
  MRV_ORACLE_CONTRACT_ID: Joi.string()
    .optional()
    .allow('')
    .pattern(STELLAR_CONTRACT_ID_PATTERN)
    .messages({
      'string.pattern.base':
        'MRV_ORACLE_CONTRACT_ID must be a 56-character Stellar contract ID starting with C',
    }),
  // #1516 — shared secret for the upstream KYC compliance webhook.
  KYC_WEBHOOK_SECRET: Joi.string().optional().min(16).allow(''),
});
