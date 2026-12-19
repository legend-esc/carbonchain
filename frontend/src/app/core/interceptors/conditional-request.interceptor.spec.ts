import { TestBed } from '@angular/core/testing';
import {
  HttpClient,
  HttpEventType,
  HttpStatusCode,
  provideHttpClient,
  withInterceptors,
} from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  CACHE_TTL_MS,
  MAX_CACHE_ENTRIES,
  conditionalRequestInterceptor,
  clearCache,
} from './conditional-request.interceptor';
import { publishScopeChange } from '../store/wallet-scope';

describe('conditionalRequestInterceptor (Issue #966)', () => {
  let http: HttpClient;
  let controller: HttpTestingController;

  beforeEach(() => {
    clearCache();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([conditionalRequestInterceptor])),
        provideHttpClientTesting(),
      ],
    });

    http = TestBed.inject(HttpClient);
    controller = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    controller.verify();
  });

  it('caches GET /api/portfolio responses and returns cached body on 304', () => {
    http.get('/api/portfolio').subscribe((body: any) => {
      expect(body).toEqual({ holdings: 5 });
    });

    const req1 = controller.expectOne('/api/portfolio');
    req1.flush({ holdings: 5 }, { headers: { ETag: '"abc"' } });

    http.get('/api/portfolio').subscribe((body: any) => {
      expect(body).toEqual({ holdings: 5 });
    });

    const req2 = controller.expectOne('/api/portfolio');
    expect(req2.request.headers.get('If-None-Match')).toBe('"abc"');
    req2.flush(null, { status: HttpStatusCode.NotModified, statusText: 'Not Modified' });
  });

  it('does not cache POST requests', () => {
    http.post('/api/portfolio', {}).subscribe();
    controller.expectOne('/api/portfolio').flush({}, { headers: { ETag: '"x"' } });

    http.get('/api/portfolio').subscribe();
    const req = controller.expectOne('/api/portfolio');
    expect(req.request.headers.get('If-None-Match')).toBeNull();
    req.flush({ ok: true });
  });

  it('does not cache non-cacheable endpoints', () => {
    http.get('/api/credits/ABC').subscribe();
    const req = controller.expectOne('/api/credits/ABC');
    req.flush({ ok: true }, { headers: { ETag: '"x"' } });

    http.get('/api/credits/ABC').subscribe();
    const req2 = controller.expectOne('/api/credits/ABC');
    expect(req2.request.headers.get('If-None-Match')).toBeNull();
    req2.flush({ ok: true });
  });

  it('isolates cache entries by query parameters (urlWithParams)', () => {
    http.get('/api/marketplace', { params: { page: '1' } }).subscribe((body: any) => {
      expect(body).toEqual({ page: 1 });
    });
    controller
      .expectOne('/api/marketplace?page=1')
      .flush({ page: 1 }, { headers: { ETag: '"p1"' } });

    http.get('/api/marketplace', { params: { page: '2' } }).subscribe((body: any) => {
      expect(body).toEqual({ page: 2 });
    });
    const reqPage2 = controller.expectOne('/api/marketplace?page=2');
    expect(reqPage2.request.headers.get('If-None-Match')).toBeNull();
    reqPage2.flush({ page: 2 }, { headers: { ETag: '"p2"' } });

    http.get('/api/marketplace', { params: { page: '1' } }).subscribe((body: any) => {
      expect(body).toEqual({ page: 1 });
    });
    const reqPage1Again = controller.expectOne('/api/marketplace?page=1');
    expect(reqPage1Again.request.headers.get('If-None-Match')).toBe('"p1"');
    reqPage1Again.flush(null, {
      status: HttpStatusCode.NotModified,
      statusText: 'Not Modified',
    });
  });

  it('evicts expired cache entries rather than serving them', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

      http.get('/api/portfolio').subscribe();
      controller
        .expectOne('/api/portfolio')
        .flush({ holdings: 1 }, { headers: { ETag: '"v1"' } });

      // Advance past CACHE_TTL_MS
      vi.setSystemTime(new Date(Date.now() + CACHE_TTL_MS + 1000));

      http.get('/api/portfolio').subscribe((body: any) => {
        expect(body).toEqual({ holdings: 2 });
      });
      const reqAfterExpiry = controller.expectOne('/api/portfolio');
      expect(reqAfterExpiry.request.headers.get('If-None-Match')).toBeNull();
      reqAfterExpiry.flush({ holdings: 2 }, { headers: { ETag: '"v2"' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds cache size with LRU eviction', () => {
    for (let i = 0; i < MAX_CACHE_ENTRIES + 1; i++) {
      http.get(`/api/marketplace?item=${i}`).subscribe();
      controller
        .expectOne(`/api/marketplace?item=${i}`)
        .flush({ item: i }, { headers: { ETag: `"etag-${i}"` } });
    }

    // Oldest entry (item=0) should have been evicted
    http.get('/api/marketplace?item=0').subscribe();
    const evictedReq = controller.expectOne('/api/marketplace?item=0');
    expect(evictedReq.request.headers.get('If-None-Match')).toBeNull();
    evictedReq.flush({ item: 0 });
  });

  it('clears cache when wallet scope changes', () => {
    http.get('/api/portfolio').subscribe();
    controller
      .expectOne('/api/portfolio')
      .flush({ holdings: 10 }, { headers: { ETag: '"acct-a"' } });

    publishScopeChange('testnet:GACCOUNT_B');

    http.get('/api/portfolio').subscribe();
    const reqAfterSwitch = controller.expectOne('/api/portfolio');
    expect(reqAfterSwitch.request.headers.get('If-None-Match')).toBeNull();
    reqAfterSwitch.flush({ holdings: 0 });
  });

  it('preserves non-HttpResponse progress events in the pipeline', () => {
    const events: HttpEventType[] = [];
    http
      .get('/api/portfolio', { observe: 'events', reportProgress: true })
      .subscribe((event) => {
        events.push(event.type);
      });

    const req = controller.expectOne('/api/portfolio');
    req.event({ type: HttpEventType.DownloadProgress, loaded: 50, total: 100 });
    req.flush({ ok: true });

    expect(events).toContain(HttpEventType.Sent);
    expect(events).toContain(HttpEventType.DownloadProgress);
    expect(events).toContain(HttpEventType.Response);
  });
});
