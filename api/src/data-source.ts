import 'reflect-metadata';
import { DataSource } from 'typeorm';
import * as dotenv from 'dotenv';
import { buildDataSourceOptions, parseReplicaUrls } from './typeorm.config';

dotenv.config();

const masterUrl =
  process.env['DATABASE_URL'] ??
  'postgresql://postgres:postgres@localhost:5432/carbonchain';

// #559 / #1371 — comma-separated replica connection strings (or single
// DATABASE_REPLICA_URL). When present, TypeORM routes SELECT queries across
// `slaves` (round-robin) and everything else (INSERT/UPDATE/DELETE,
// transactions) to `master`. Empty/unset means no replicas are configured —
// all traffic goes to the master.
const replicaUrls = parseReplicaUrls(
  process.env['DATABASE_REPLICA_URLS'] ?? process.env['DATABASE_REPLICA_URL'],
);

/**
 * TypeORM DataSource used by the migration CLI.
 *
 * Usage:
 *   npx typeorm migration:run   -d src/data-source.ts
 *   npx typeorm migration:revert -d src/data-source.ts
 *   npx typeorm migration:show  -d src/data-source.ts
 */
export const AppDataSource = new DataSource(
  // Migrations always run against the master directly — `replication` only
  // affects query routing for a running application, not the CLI.
  buildDataSourceOptions({
    databaseUrl: masterUrl,
    replicaUrls,
    nodeEnvironment: process.env['NODE_ENV'],
  }),
);
