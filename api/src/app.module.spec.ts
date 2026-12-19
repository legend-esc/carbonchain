import { ConfigService } from '@nestjs/config';
import {
  buildDataSourceOptions,
  buildTypeOrmOptions,
  DEFAULT_DATABASE_URL,
  parseReplicaUrls,
} from './typeorm.config';

interface ReplicationShape {
  master?: { url: string };
  slaves?: Array<{ url: string }>;
  defaultMode?: string;
}

function replicationOf(
  options: ReturnType<typeof buildDataSourceOptions>,
): ReplicationShape | undefined {
  return (options as { replication?: ReplicationShape }).replication;
}

describe('AppModule TypeORM configuration', () => {
  it('preserves single-node configuration when replicas are not configured', () => {
    const config = new ConfigService({
      DATABASE_URL: 'postgresql://primary:5432/carbonchain',
      NODE_ENV: 'production',
    });

    const options = buildTypeOrmOptions(config);

    expect(options.type).toBe('postgres');
    expect(options.url).toBe('postgresql://primary:5432/carbonchain');
    expect(replicationOf(options)).toBeUndefined();
    expect(options.logging).toBe(false);
    expect(options.poolSize).toBe(20);
    expect(options.extra).toEqual({
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 2000,
    });
  });

  it('configures master and slave connections when DATABASE_REPLICA_URLS is set', () => {
    const config = new ConfigService({
      DATABASE_URL: 'postgresql://primary:5432/carbonchain',
      DATABASE_REPLICA_URLS:
        'postgresql://replica-1:5432/carbonchain, postgresql://replica-2:5432/carbonchain ',
      NODE_ENV: 'production',
    });

    const options = buildTypeOrmOptions(config);

    expect(options.url).toBeUndefined();
    expect(replicationOf(options)).toEqual({
      master: { url: 'postgresql://primary:5432/carbonchain' },
      slaves: [
        { url: 'postgresql://replica-1:5432/carbonchain' },
        { url: 'postgresql://replica-2:5432/carbonchain' },
      ],
      defaultMode: 'slave',
    });
  });

  it('treats an empty replica list as single-node mode', () => {
    const config = new ConfigService({
      DATABASE_URL: 'postgresql://primary:5432/carbonchain',
      DATABASE_REPLICA_URLS: '   ',
    });

    const options = buildTypeOrmOptions(config);

    expect(options.url).toBe('postgresql://primary:5432/carbonchain');
    expect(replicationOf(options)).toBeUndefined();
  });

  it('supports the single DATABASE_REPLICA_URL fallback', () => {
    const config = new ConfigService({
      DATABASE_URL: 'postgresql://primary:5432/carbonchain',
      DATABASE_REPLICA_URL: 'postgresql://replica:5432/carbonchain',
    });

    const options = buildTypeOrmOptions(config);

    expect(replicationOf(options)).toEqual({
      master: { url: 'postgresql://primary:5432/carbonchain' },
      slaves: [{ url: 'postgresql://replica:5432/carbonchain' }],
      defaultMode: 'slave',
    });
  });

  it('uses the default database URL when DATABASE_URL is unset', () => {
    const options = buildTypeOrmOptions(new ConfigService({}));

    expect(options.url).toBe(DEFAULT_DATABASE_URL);
    expect(replicationOf(options)).toBeUndefined();
  });

  it('trims and drops blank replica URL entries', () => {
    expect(
      parseReplicaUrls(' , postgresql://one , , postgresql://two '),
    ).toEqual(['postgresql://one', 'postgresql://two']);
  });
});
