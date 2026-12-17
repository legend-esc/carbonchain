import { ConfigService } from '@nestjs/config';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { DataSourceOptions } from 'typeorm';

export const DEFAULT_DATABASE_URL =
  'postgresql://postgres:postgres@localhost:5432/carbonchain';

export function parseReplicaUrls(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
}

interface DatabaseConnectionSettings {
  databaseUrl: string;
  replicaUrls: string[];
  nodeEnvironment?: string;
}

export function buildDataSourceOptions(
  settings: DatabaseConnectionSettings,
): DataSourceOptions {
  const { databaseUrl, replicaUrls, nodeEnvironment } = settings;
  const shared = {
    type: 'postgres' as const,
    synchronize: false,
    logging: nodeEnvironment !== 'production',
    entities: [__dirname + '/**/*.entity{.ts,.js}'],
    migrations: [__dirname + '/migrations/*{.ts,.js}'],
    migrationsTableName: 'typeorm_migrations',
    poolSize: 20,
    extra: {
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 2000,
    },
  };

  if (replicaUrls.length === 0) {
    return { ...shared, url: databaseUrl };
  }

  return {
    ...shared,
    replication: {
      master: { url: databaseUrl },
      slaves: replicaUrls.map((url) => ({ url })),
      defaultMode: 'slave',
    },
  };
}

export function buildTypeOrmOptions(
  config: ConfigService,
): TypeOrmModuleOptions {
  const databaseUrl = config.get<string>('DATABASE_URL', DEFAULT_DATABASE_URL);
  const replicaUrls = parseReplicaUrls(
    config.get<string>('DATABASE_REPLICA_URLS') ??
      config.get<string>('DATABASE_REPLICA_URL'),
  );

  return buildDataSourceOptions({
    databaseUrl,
    replicaUrls,
    nodeEnvironment: config.get<string>('NODE_ENV'),
  });
}
