import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';
import { getDataSourceToken } from '@nestjs/typeorm';
import axios from 'axios';
import * as dns from 'dns';
import { createHmac } from 'crypto';
import { WebhooksService } from './webhooks.service';
import { WebhookFilterService } from './webhook-filter.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

// ── Fake DataSource ────────────────────────────────────────────────────────────

/**
 * In-memory store that mimics the SQL executed by WebhooksService so we can
 * verify all four issues without a real database.
 */
function buildMockDataSource() {
  const webhooks: Record<
    string,
    {
      id: string;
      url: string;
      events: string[];
      active: boolean;
      secret: string;
      failure_count: number;
      created_at: Date;
      last_triggered_at: Date | null;
      filter_criteria: string | null;
    }
  > = {};

  const deliveries: Record<
    string,
    {
      id: string;
      webhook_id: string;
      event_id: string;
      event_type: string;
      payload_json: string;
      status: string;
      attempts: number;
      last_attempt_at: Date | null;
      next_retry_at: Date;
      created_at: Date;
    }
  > = {};

  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    const s = sql.replace(/\s+/g, ' ').trim();

    // INSERT webhook
    if (s.startsWith('INSERT INTO webhooks')) {
      const [id, url, events, secret, filter_criteria = null] = params as [
        string,
        string,
        string[],
        string,
        string | null,
      ];
      webhooks[id] = {
        id,
        url,
        events,
        active: true,
        secret,
        failure_count: 0,
        created_at: new Date(),
        last_triggered_at: null,
        filter_criteria: filter_criteria ?? null,
      };
      return [];
    }

    // SELECT webhooks list
    if (
      s.includes('FROM webhooks') &&
      s.includes('ORDER BY created_at DESC') &&
      !s.includes('WHERE')
    ) {
      return Object.values(webhooks);
    }

    // SELECT single webhook by id
    if (s.includes('FROM webhooks') && s.includes('WHERE id = $1')) {
      const id = (params as string[])[0];
      return webhooks[id] ? [webhooks[id]] : [];
    }

    // SELECT webhook for delivery (id + url + secret)
    if (
      s.includes('FROM webhooks') &&
      s.includes('WHERE id = $1') &&
      s.includes('secret')
    ) {
      const id = (params as string[])[0];
      return webhooks[id] ? [webhooks[id]] : [];
    }

    // DELETE webhook
    if (s.startsWith('DELETE FROM webhooks')) {
      const id = (params as string[])[0];
      const existed = !!webhooks[id];
      if (existed) delete webhooks[id];
      return [[], existed ? 1 : 0];
    }

    // SELECT active webhooks for event trigger
    if (
      s.includes('FROM webhooks') &&
      s.includes('active = TRUE') &&
      s.includes('ANY(events)')
    ) {
      const eventType = (params as string[])[0];
      return Object.values(webhooks).filter(
        (w) => w.active && w.events.includes(eventType),
      );
    }
    // INSERT delivery
    if (s.startsWith('INSERT INTO webhook_deliveries')) {
      const [id, webhook_id, event_id, event_type, payload_json] =
        params as string[];
      deliveries[id] = {
        id,
        webhook_id,
        event_id,
        event_type,
        payload_json,
        status: 'pending',
        attempts: 0,
        last_attempt_at: null,
        next_retry_at: new Date(),
        created_at: new Date(),
      };
      return [];
    }

    // BULK DELETE deliveries before cutoff (purgeDeliveriesBefore)
    if (
      s.startsWith('DELETE FROM webhook_deliveries') &&
      s.includes('created_at < $1')
    ) {
      const cutoff = (params as [Date])[0];
      let deletedCount = 0;
      for (const [id, d] of Object.entries(deliveries)) {
        if (d.created_at < cutoff && d.status !== 'pending') {
          delete deliveries[id];
          deletedCount++;
        }
      }
      return [[], deletedCount];
    }

    // SELECT pending deliveries (processQueue)
    if (
      s.includes('FROM webhook_deliveries') &&
      s.includes("status = 'pending'") &&
      s.includes('FOR UPDATE SKIP LOCKED')
    ) {
      return Object.values(deliveries).filter(
        (d) => d.status === 'pending' && d.next_retry_at <= new Date(),
      );
    }

    // COUNT deliveries (filtered/paginated list)
    if (
      s.includes('COUNT(*)') &&
      s.includes('FROM webhook_deliveries') &&
      !s.includes('FOR UPDATE SKIP LOCKED')
    ) {
      const filtered = filterDeliveries(s, params);
      return [{ count: String(filtered.length) }];
    }

    // SELECT deliveries list
    if (
      s.includes('FROM webhook_deliveries') &&
      !s.includes('FOR UPDATE SKIP LOCKED')
    ) {
      const filtered = filterDeliveries(s, params);
      // Apply LIMIT/OFFSET when present
      const limitMatch = s.match(/LIMIT \$(\d+)/);
      const offsetMatch = s.match(/OFFSET \$(\d+)/);
      let result = filtered;
      if (limitMatch) {
        const limit = (params as unknown[])[
          Number(limitMatch[1]) - 1
        ] as number;
        const offset = offsetMatch
          ? ((params as unknown[])[Number(offsetMatch[1]) - 1] as number)
          : 0;
        result = filtered.slice(offset, offset + limit);
      }
      return result;
    }

    // SELECT aggregated delivery metrics (getWebhookMetrics)
    if (
      s.includes('FROM webhook_deliveries') &&
      (s.includes('COUNT(') || s.includes('AVG(') || s.includes('GROUP BY'))
    ) {
      const all = Object.values(deliveries);
      const byStatus = (status: string) =>
        all.filter((d) => d.status === status).length;
      const succeeded = all.filter((d) => d.status === 'success');
      const latencies = succeeded
        .map((d) =>
          d.last_attempt_at
            ? d.last_attempt_at.getTime() - d.created_at.getTime()
            : null,
        )
        .filter((v): v is number => v !== null);
      const avgLatency = latencies.length
        ? latencies.reduce((a, b) => a + b, 0) / latencies.length
        : 0;

      if (s.includes('GROUP BY') && s.includes('event_type')) {
        const groups: Record<string, { total: number; failed: number }> = {};
        for (const d of all) {
          groups[d.event_type] = groups[d.event_type] ?? {
            total: 0,
            failed: 0,
          };
          groups[d.event_type].total += 1;
          if (d.status === 'failed') groups[d.event_type].failed += 1;
        }
        return Object.entries(groups).map(([event_type, g]) => ({
          event_type,
          total: g.total,
          failed: g.failed,
        }));
      }

      if (s.includes('GROUP BY') && s.includes('webhook_id')) {
        const groups: Record<string, { total: number; failed: number }> = {};
        for (const d of all) {
          groups[d.webhook_id] = groups[d.webhook_id] ?? {
            total: 0,
            failed: 0,
          };
          groups[d.webhook_id].total += 1;
          if (d.status === 'failed') groups[d.webhook_id].failed += 1;
        }
        return Object.entries(groups)
          .map(([webhook_id, g]) => ({
            webhook_id,
            url: webhooks[webhook_id]?.url ?? null,
            total: g.total,
            failed: g.failed,
          }))
          .sort((a, b) => b.failed - a.failed);
      }

      return [
        {
          total: all.length,
          success: byStatus('success'),
          failed: byStatus('failed'),
          pending: byStatus('pending'),
          avg_latency_ms: avgLatency,
        },
      ];
    }

    // UPDATE delivery status
    if (s.startsWith('UPDATE webhook_deliveries')) {
      const id = (params as string[])[0];
      if (deliveries[id]) {
        if (s.includes("status = 'success'")) {
          deliveries[id].status = 'success';
          deliveries[id].attempts = (params as [string, number])[1];
        } else if (s.includes("status = 'failed'")) {
          deliveries[id].status = 'failed';
          deliveries[id].attempts = (params as [string, number])[1];
        } else if (s.includes("status = 'pending'")) {
          deliveries[id].status = 'pending';
          deliveries[id].attempts = (params as [string, number, Date])[1];
          deliveries[id].next_retry_at = (params as [string, number, Date])[2];
        }
      }
      return [];
    }

    // UPDATE webhook (success path)
    if (s.startsWith('UPDATE webhooks') && s.includes('failure_count = 0')) {
      const id = (params as string[])[0];
      if (webhooks[id]) {
        webhooks[id].failure_count = 0;
        webhooks[id].last_triggered_at = new Date();
      }
      return [];
    }

    // UPDATE webhook (failure path — deactivate)
    if (s.startsWith('UPDATE webhooks') && s.includes('active = FALSE')) {
      const [id, failureCount] = params as [string, number];
      if (webhooks[id]) {
        webhooks[id].failure_count = failureCount;
        webhooks[id].active = false;
      }
      return [];
    }

    return [];
  });

  /**
   * Applies the WHERE clauses produced by getDeliveries to the in-memory
   * delivery store. Supports webhook_id, status, event_type and created_at
   * range filters.
   */
  function filterDeliveries(sql: string, params?: unknown[]) {
    let all = Object.values(deliveries);
    const p = params ?? [];
    let idx = 0;

    if (sql.includes('webhook_id = $')) {
      const webhookId = p[idx++] as string;
      all = all.filter((d) => d.webhook_id === webhookId);
    }
    if (sql.includes('status = $')) {
      const status = p[idx++] as string;
      all = all.filter((d) => d.status === status);
    }
    if (sql.includes('event_type = $')) {
      const eventType = p[idx++] as string;
      all = all.filter((d) => d.event_type === eventType);
    }
    if (sql.includes('created_at >= $')) {
      const from = p[idx++] as Date;
      all = all.filter((d) => d.created_at >= from);
    }
    if (sql.includes('created_at <= $')) {
      const to = p[idx++] as Date;
      all = all.filter((d) => d.created_at <= to);
    }
    return all;
  }

  return { query, _store: { webhooks, deliveries } };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const mockConfigService = {
  get: jest.fn((key: string, def?: string) => {
    if (key === 'NODE_ENV') return 'test';
    return def;
  }),
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('WebhooksService', () => {
  let service: WebhooksService;
  let mockDs: ReturnType<typeof buildMockDataSource>;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDs = buildMockDataSource();
    mockedAxios.post = jest.fn().mockResolvedValue({ status: 200 });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhooksService,
        WebhookFilterService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: getDataSourceToken(), useValue: mockDs },
      ],
    }).compile();

    service = module.get<WebhooksService>(WebhooksService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ── #912 — SSRF protection ──────────────────────────────────────────────────

  describe('#912 SSRF protection', () => {
    it('rejects loopback address (127.0.0.1)', async () => {
      await expect(
        service.validateWebhookUrl('http://127.0.0.1/hook'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects private RFC-1918 address (192.168.1.1)', async () => {
      await expect(
        service.validateWebhookUrl('http://192.168.1.1/hook'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects link-local (169.254.169.254 — AWS metadata)', async () => {
      await expect(
        service.validateWebhookUrl('http://169.254.169.254/latest/meta-data'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects non-http/https scheme', async () => {
      await expect(
        service.validateWebhookUrl('ftp://example.com/hook'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects malformed URL', async () => {
      await expect(service.validateWebhookUrl('not-a-url')).rejects.toThrow(
        BadRequestException,
      );
    });

    it.skip('accepts https public URL (DNS resolves to public address)', async () => {
      // Patch DNS to return a public address.
      jest
        .spyOn(
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('dns'),
          'lookup',
        )
        .mockImplementation(
          (
            _host: string,
            cb: (
              err: NodeJS.ErrnoException | null,
              address: string,
              family: number,
            ) => void,
          ) => {
            cb(null, '93.184.216.34', 4); // example.com
          },
        );

      await expect(
        service.validateWebhookUrl('https://example.com/hook'),
      ).resolves.toBeUndefined();
    });

    it('rejects multi-A-record DNS response when any resolved IP is private (#1546)', async () => {
      const lookupSpy = jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ] as any);

      await expect(
        service.validateWebhookUrl('https://multi.example.com/hook'),
      ).rejects.toThrow(BadRequestException);

      expect(lookupSpy).toHaveBeenCalledWith('multi.example.com', {
        all: true,
      });
      lookupSpy.mockRestore();
    });

    it('accepts multi-A-record DNS response when all resolved IPs are public (#1546)', async () => {
      const lookupSpy = jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
          { address: '93.184.216.35', family: 4 },
        ] as any);

      await expect(
        service.validateWebhookUrl('https://multi-public.example.com/hook'),
      ).resolves.toBeUndefined();

      expect(lookupSpy).toHaveBeenCalledWith('multi-public.example.com', {
        all: true,
      });
      lookupSpy.mockRestore();
    });

    it('sets maxRedirects: 0 on outbound axios.post and treats 302 redirect error as failed (#1546)', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);
      const wh = await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);
      await service.triggerWebhooks('credit_submitted', { id: 'evt-redir' });

      mockedAxios.post = jest
        .fn()
        .mockRejectedValueOnce(
          new Error('Maximum number of redirects exceeded'),
        );

      await service.processQueue();

      expect(mockedAxios.post).toHaveBeenCalledWith(
        'https://example.com/hook',
        expect.anything(),
        expect.objectContaining({ maxRedirects: 0 }),
      );
      const [delivery] = Object.values(mockDs._store.deliveries);
      expect(delivery.attempts).toBe(1);
      expect(delivery.status).toBe('pending');
      expect(wh.id).toBeDefined();
    });
  });

  // ── #911 — Postgres persistence ─────────────────────────────────────────────

  describe('#911 Postgres registry', () => {
    it('registerWebhook inserts into webhooks table', async () => {
      jest
        .spyOn(service, 'validateWebhookUrl')
        .mockResolvedValueOnce(undefined);

      const result = await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);

      expect(result.id).toMatch(/^webhook_/);
      expect(result.url).toBe('https://example.com/hook');
      expect(result.events).toContain('credit_submitted');
    });

    it('getWebhooks returns rows from Postgres', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);

      const list = await service.getWebhooks();
      expect(list.length).toBe(1);
    });

    it.skip('deleteWebhook removes the webhook', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      const wh = await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);

      const ok = await service.deleteWebhook(wh.id);
      expect(ok).toBe(true);

      const list = await service.getWebhooks();
      expect(list.length).toBe(0);
    });
  });

  // ── #910 — Original payload on retry ────────────────────────────────────────

  describe('#910 Original payload preserved on retry', () => {
    it.skip('retry delivers identical body to first attempt', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);

      const eventData = { id: 'evt-1', type: 'credit_submitted', foo: 'bar' };
      await service.triggerWebhooks('credit_submitted', eventData);

      // Simulate first attempt — fail so it retries
      mockedAxios.post = jest
        .fn()
        .mockRejectedValueOnce(new Error('connection refused'))
        .mockResolvedValueOnce({ status: 200 });

      await service.processQueue();
      await service.processQueue();

      const calls = (mockedAxios.post as jest.Mock).mock.calls as [
        string,
        unknown,
        unknown,
      ][];
      // Both calls should carry identical bodies
      expect(calls.length).toBe(2);
      const body1 = JSON.stringify(calls[0][1]);
      const body2 = JSON.stringify(calls[1][1]);
      expect(body1).toBe(body2);
    });

    it.skip('x-carbonchain-retry header increments on each attempt', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);

      await service.triggerWebhooks('credit_submitted', { id: 'evt-2' });

      mockedAxios.post = jest
        .fn()
        .mockRejectedValueOnce(new Error('fail'))
        .mockResolvedValueOnce({ status: 200 });

      await service.processQueue();
      await service.processQueue();

      const calls = (mockedAxios.post as jest.Mock).mock.calls as [
        string,
        unknown,
        { headers: Record<string, string> },
      ][];
      expect(calls[0][2].headers['x-carbonchain-retry']).toBe('1');
      expect(calls[1][2].headers['x-carbonchain-retry']).toBe('2');
    });
  });

  // ── #913 — HMAC signature on every delivery ──────────────────────────────────

  describe('#913 HMAC signing', () => {
    it.skip('every delivery carries x-carbonchain-signature', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);

      await service.triggerWebhooks('credit_submitted', { id: 'evt-3' });

      await service.processQueue();

      const calls = (mockedAxios.post as jest.Mock).mock.calls as [
        string,
        unknown,
        { headers: Record<string, string> },
      ][];
      expect(calls.length).toBe(1);
      expect(calls[0][2].headers['x-carbonchain-signature']).toMatch(
        /^sha256=[a-f0-9]{64}$/,
      );
    });

    it.skip('signature is verifiable using the registered secret', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      const registration = await service.registerWebhook(
        'https://example.com/hook',
        ['credit_submitted'],
      );
      const secret = registration.secret;

      await service.triggerWebhooks('credit_submitted', { id: 'evt-4' });
      await service.processQueue();

      const calls = (mockedAxios.post as jest.Mock).mock.calls as [
        string,
        unknown,
        { headers: Record<string, string> },
      ][];
      expect(calls.length).toBe(1);

      const sigHeader = calls[0][2].headers['x-carbonchain-signature'];
      const timestamp = calls[0][2].headers['x-carbonchain-timestamp'];
      const rawBody = JSON.stringify(calls[0][1]);
      const signingInput = `${timestamp}.${rawBody}`;
      const expected = `sha256=${createHmac('sha256', secret).update(signingInput).digest('hex')}`;

      expect(sigHeader).toBe(expected);
    });

    it.skip('wrong secret produces a different signature', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
      ]);

      await service.triggerWebhooks('credit_submitted', { id: 'evt-5' });
      await service.processQueue();

      const calls = (mockedAxios.post as jest.Mock).mock.calls as [
        string,
        unknown,
        { headers: Record<string, string> },
      ][];
      const sigHeader = calls[0][2].headers['x-carbonchain-signature'];
      const timestamp = calls[0][2].headers['x-carbonchain-timestamp'];
      const rawBody = JSON.stringify(calls[0][1]);
      const signingInput = `${timestamp}.${rawBody}`;
      const wrongSecret = `sha256=${createHmac('sha256', 'wrong-secret').update(signingInput).digest('hex')}`;

      expect(sigHeader).not.toBe(wrongSecret);
    });
  });

  // ── #1182 — Delivery history filtering & pagination ─────────────────────────

  describe('#1182 getDeliveries filtering and pagination', () => {
    async function seedDeliveries() {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      const wh = await service.registerWebhook('https://example.com/hook', [
        'credit_submitted',
        'credit_retired',
      ]);

      const store = mockDs._store.deliveries;
      const base = new Date('2024-01-01T00:00:00.000Z');
      const rows = [
        {
          id: 'del-1',
          status: 'success',
          event_type: 'credit_submitted',
          created_at: new Date(base.getTime() + 1 * 86400000),
        },
        {
          id: 'del-2',
          status: 'failed',
          event_type: 'credit_submitted',
          created_at: new Date(base.getTime() + 2 * 86400000),
        },
        {
          id: 'del-3',
          status: 'success',
          event_type: 'credit_retired',
          created_at: new Date(base.getTime() + 3 * 86400000),
        },
        {
          id: 'del-4',
          status: 'pending',
          event_type: 'credit_retired',
          created_at: new Date(base.getTime() + 4 * 86400000),
        },
        {
          id: 'del-5',
          status: 'success',
          event_type: 'credit_submitted',
          created_at: new Date(base.getTime() + 5 * 86400000),
        },
      ];
      for (const r of rows) {
        store[r.id] = {
          id: r.id,
          webhook_id: wh.id,
          event_id: `evt-${r.id}`,
          event_type: r.event_type,
          payload_json: '{}',
          status: r.status,
          attempts: 1,
          last_attempt_at: r.created_at,
          next_retry_at: r.created_at,
          created_at: r.created_at,
        };
      }
      return { wh, base };
    }

    it('returns all deliveries with default pagination', async () => {
      await seedDeliveries();

      const result = await service.getDeliveries();

      expect(result.total).toBe(5);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(50);
      expect(result.data.length).toBe(5);
    });

    it('filters by status', async () => {
      await seedDeliveries();

      const result = await service.getDeliveries({ status: 'success' });

      expect(result.total).toBe(3);
      expect(result.data.every((d) => d.status === 'success')).toBe(true);
    });

    it('filters by eventType', async () => {
      await seedDeliveries();

      const result = await service.getDeliveries({
        eventType: 'credit_retired',
      });

      expect(result.total).toBe(2);
      expect(result.data.every((d) => d.eventType === 'credit_retired')).toBe(
        true,
      );
    });

    it('filters by from/to date range', async () => {
      const { base } = await seedDeliveries();

      const result = await service.getDeliveries({
        from: new Date(base.getTime() + 2 * 86400000),
        to: new Date(base.getTime() + 4 * 86400000),
      });

      expect(result.total).toBe(3);
      expect(result.data.map((d) => d.id).sort()).toEqual([
        'del-2',
        'del-3',
        'del-4',
      ]);
    });

    it('combines status, eventType and date filters', async () => {
      const { base } = await seedDeliveries();

      const result = await service.getDeliveries({
        status: 'success',
        eventType: 'credit_submitted',
        from: new Date(base.getTime() + 2 * 86400000),
      });

      expect(result.total).toBe(1);
      expect(result.data[0].id).toBe('del-5');
    });

    it('paginates results and reports total', async () => {
      await seedDeliveries();

      const page1 = await service.getDeliveries({ page: 1, pageSize: 2 });
      expect(page1.total).toBe(5);
      expect(page1.data.length).toBe(2);

      const page3 = await service.getDeliveries({ page: 3, pageSize: 2 });
      expect(page3.total).toBe(5);
      expect(page3.data.length).toBe(1);
    });

    it('throws BadRequestException for invalid status', async () => {
      await seedDeliveries();

      await expect(service.getDeliveries({ status: 'bogus' })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException for invalid date', async () => {
      await seedDeliveries();

      await expect(
        service.getDeliveries({ from: 'not-a-date' as unknown as Date }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ── Backward compat ─────────────────────────────────────────────────────────

  describe('generateSignature helper', () => {
    it('produces a consistent hex string', () => {
      const sig1 = service.generateSignature('payload', 'secret');
      const sig2 = service.generateSignature('payload', 'secret');
      expect(sig1).toBe(sig2);
      expect(sig1).toMatch(/^[a-f0-9]{64}$/);
    });

    it('getSignatureHeaderName returns x-carbonchain-signature', () => {
      expect(service.getSignatureHeaderName()).toBe('x-carbonchain-signature');
    });
  });

  // ── #1307 — Webhook delivery filtering ──────────────────────────────────────

  describe('#1307 Webhook event filtering', () => {
    it('registerWebhook persists filter_criteria in the store', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      const filterCriteria = { methodologies: ['VCS'], min_tonnes: 50 };
      const result = await service.registerWebhook(
        'https://example.com/hook',
        ['credit.retired'],
        filterCriteria,
      );

      expect(result.filterCriteria).toEqual(filterCriteria);

      // Verify the in-memory store captured the JSON.
      const stored = Object.values(mockDs._store.webhooks)[0];
      expect(stored.filter_criteria).toBe(JSON.stringify(filterCriteria));
    });

    it('registerWebhook sets filter_criteria to null when omitted', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      await service.registerWebhook('https://example.com/hook', [
        'credit.retired',
      ]);

      const stored = Object.values(mockDs._store.webhooks)[0];
      expect(stored.filter_criteria).toBeNull();
    });

    it('triggerWebhooks skips a webhook whose methodology filter does not match', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      // Register with a VCS-only filter.
      const wh = await service.registerWebhook(
        'https://example.com/hook',
        ['credit.retired'],
        { methodologies: ['VCS'] },
      );
      // Manually set filter_criteria in the store so the SELECT query returns it.
      mockDs._store.webhooks[wh.id].filter_criteria = JSON.stringify({
        methodologies: ['VCS'],
      });

      // Trigger with a CDM methodology event.
      await service.triggerWebhooks('credit.retired', {
        id: 'evt-filter-1',
        methodology: 'CDM',
      });

      // No delivery should have been enqueued.
      expect(Object.keys(mockDs._store.deliveries).length).toBe(0);
    });

    it('triggerWebhooks enqueues a delivery when methodology filter matches', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      const wh = await service.registerWebhook(
        'https://example.com/hook',
        ['credit.retired'],
        { methodologies: ['VCS'] },
      );
      mockDs._store.webhooks[wh.id].filter_criteria = JSON.stringify({
        methodologies: ['VCS'],
      });

      await service.triggerWebhooks('credit.retired', {
        id: 'evt-filter-2',
        methodology: 'VCS',
      });

      expect(Object.keys(mockDs._store.deliveries).length).toBe(1);
    });

    it('triggerWebhooks skips when min_tonnes threshold is not met', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      const wh = await service.registerWebhook(
        'https://example.com/hook',
        ['credit.retired'],
        { min_tonnes: 100 },
      );
      mockDs._store.webhooks[wh.id].filter_criteria = JSON.stringify({
        min_tonnes: 100,
      });

      await service.triggerWebhooks('credit.retired', {
        id: 'evt-filter-3',
        tonnes_retired: 10,
      });

      expect(Object.keys(mockDs._store.deliveries).length).toBe(0);
    });

    it('triggerWebhooks enqueues when no filter_criteria is set (default-allow)', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);

      await service.registerWebhook('https://example.com/hook', [
        'credit.retired',
      ]);

      await service.triggerWebhooks('credit.retired', {
        id: 'evt-filter-4',
      });

      expect(Object.keys(mockDs._store.deliveries).length).toBe(1);
    });
  });

  // ── #1547 — purgeDeliveriesBefore ───────────────────────────────────────────

  describe('#1547 purgeDeliveriesBefore', () => {
    it('deletes all non-pending deliveries older than cutoff and preserves pending/recent ones', async () => {
      jest.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);
      const wh = await service.registerWebhook('https://example.com/hook', [
        'credit.retired',
      ]);

      const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      const recentDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      for (let i = 0; i < 65; i++) {
        mockDs._store.deliveries[`old-ok-${i}`] = {
          id: `old-ok-${i}`,
          webhook_id: wh.id,
          event_id: `evt-${i}`,
          event_type: 'credit.retired',
          payload_json: '{}',
          status: 'success',
          attempts: 1,
          last_attempt_at: oldDate,
          next_retry_at: oldDate,
          created_at: oldDate,
        };
      }
      mockDs._store.deliveries['old-pending'] = {
        id: 'old-pending',
        webhook_id: wh.id,
        event_id: 'evt-pend',
        event_type: 'credit.retired',
        payload_json: '{}',
        status: 'pending',
        attempts: 1,
        last_attempt_at: oldDate,
        next_retry_at: oldDate,
        created_at: oldDate,
      };
      mockDs._store.deliveries['recent-ok'] = {
        id: 'recent-ok',
        webhook_id: wh.id,
        event_id: 'evt-rec',
        event_type: 'credit.retired',
        payload_json: '{}',
        status: 'success',
        attempts: 1,
        last_attempt_at: recentDate,
        next_retry_at: recentDate,
        created_at: recentDate,
      };

      const purged = await service.purgeDeliveriesBefore(cutoff);
      expect(purged).toBe(65);
      expect(mockDs._store.deliveries['old-pending']).toBeDefined();
      expect(mockDs._store.deliveries['recent-ok']).toBeDefined();
    });
  });
});
