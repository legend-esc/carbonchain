import {
  Controller,
  ForbiddenException,
  Get,
  INestApplication,
  Module,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  buildCorsOptions,
  CORS_ALLOWED_HEADERS,
  CORS_EXPOSED_HEADERS,
} from './cors.config';

function headerList(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(',') : (value ?? '');
  return raw
    .split(',')
    .map((header) => header.trim().toLowerCase())
    .filter((header) => header.length > 0);
}

@Controller()
class CorsProbeController {
  @Get()
  probe(): { ok: boolean } {
    return { ok: true };
  }
}

@Module({ controllers: [CorsProbeController] })
class CorsProbeModule {}

describe('CORS configuration', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [CorsProbeModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.enableCors(buildCorsOptions({ NODE_ENV: 'test' }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('includes the required request headers in allowedHeaders', () => {
    expect(CORS_ALLOWED_HEADERS).toEqual(
      expect.arrayContaining([
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'If-None-Match',
        'X-Request-Id',
        'X-API-Key',
      ]),
    );
  });

  it('includes the required response headers in exposedHeaders', () => {
    expect(CORS_EXPOSED_HEADERS).toEqual(
      expect.arrayContaining([
        'ETag',
        'X-Request-Id',
        'X-RateLimit-Limit',
        'X-RateLimit-Remaining',
        'X-RateLimit-Reset',
        'Retry-After',
      ]),
    );
  });

  it('answers OPTIONS preflight for the API request headers', async () => {
    const res = await request(app.getHttpServer())
      .options('/')
      .set('Origin', 'http://localhost:4200')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', CORS_ALLOWED_HEADERS.join(', '))
      .expect(204);

    expect(res.headers['access-control-allow-origin']).toBe(
      'http://localhost:4200',
    );
    expect(headerList(res.headers['access-control-allow-headers'])).toEqual(
      expect.arrayContaining(
        CORS_ALLOWED_HEADERS.map((header) => header.toLowerCase()),
      ),
    );
  });

  it('exposes API response headers on actual requests', async () => {
    const res = await request(app.getHttpServer())
      .get('/')
      .set('Origin', 'http://localhost:4200')
      .expect(200);

    expect(headerList(res.headers['access-control-expose-headers'])).toEqual(
      expect.arrayContaining(
        CORS_EXPOSED_HEADERS.map((header) => header.toLowerCase()),
      ),
    );
  });

  it('rejects origins that are not whitelisted', () => {
    const options = buildCorsOptions({ NODE_ENV: 'production' });
    const callback = jest.fn<void, [Error | null, boolean | undefined]>();

    options.origin('https://evil.example', callback);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0]).toBeInstanceOf(ForbiddenException);
  });

  it('keeps localhost whitelisted outside production only', () => {
    const devCallback = jest.fn<void, [Error | null, boolean | undefined]>();
    buildCorsOptions({ NODE_ENV: 'test' }).origin(
      'http://localhost:4200',
      devCallback,
    );
    expect(devCallback).toHaveBeenCalledWith(null, true);

    const prodCallback = jest.fn<void, [Error | null, boolean | undefined]>();
    buildCorsOptions({ NODE_ENV: 'production' }).origin(
      'http://localhost:4200',
      prodCallback,
    );
    expect(prodCallback.mock.calls[0][0]).toBeInstanceOf(ForbiddenException);
  });
});
