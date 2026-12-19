import { ConfigService } from '@nestjs/config';
import { RpcCircuitBreakerService } from './rpc-circuit-breaker.service';

describe('RpcCircuitBreakerService (#1550)', () => {
  const makeConfigService = (
    values: Record<string, string | undefined>,
  ): ConfigService =>
    ({
      get: jest.fn((key: string) => values[key]),
    }) as unknown as ConfigService;

  it('prefers STELLAR_HORIZON_URL over HORIZON_URL when both are set', () => {
    const svc = new RpcCircuitBreakerService(
      makeConfigService({
        STELLAR_HORIZON_URL: 'https://horizon.stellar.org',
        HORIZON_URL: 'https://horizon-testnet.stellar.org',
      }),
    );

    expect(svc.getActiveUrl()).toBe('https://horizon.stellar.org');
  });

  it('falls back to HORIZON_URL when STELLAR_HORIZON_URL is unset', () => {
    const svc = new RpcCircuitBreakerService(
      makeConfigService({
        HORIZON_URL: 'https://legacy-horizon.example.com',
      }),
    );

    expect(svc.getActiveUrl()).toBe('https://legacy-horizon.example.com');
  });

  it('falls back to the default testnet URL when neither env var is set', () => {
    const svc = new RpcCircuitBreakerService(makeConfigService({}));

    expect(svc.getActiveUrl()).toBe('https://horizon-testnet.stellar.org');
  });
});
