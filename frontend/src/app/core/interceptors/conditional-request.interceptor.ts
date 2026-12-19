import {
  HttpErrorResponse,
  HttpInterceptorFn,
  HttpRequest,
  HttpHandlerFn,
  HttpEvent,
  HttpResponse,
} from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';
import { onScopeChange } from '../store/wallet-scope';

/**
 * Issue #966 / #1557 — Conditional GET / 304 interceptor.
 *
 * Caches successful GET responses keyed by `req.urlWithParams` with TTL expiry
 * and a bounded LRU entry cap, reuses the cached body when the server responds
 * with 304 Not Modified (driven by If-None-Match), preserves non-HttpResponse
 * events (e.g. progress events), and clears the cache on wallet scope changes.
 *
 * Scope: only GET requests to `/api/portfolio*`, `/api/marketplace*`,
 * and `/api/retirement*` are cached to avoid over-caching mutable state.
 */
export const CACHE_TTL_MS = 5 * 60 * 1000;
export const MAX_CACHE_ENTRIES = 100;

interface CacheEntry {
  body: unknown;
  etag: string | null;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Clear the in-memory cache. Called on logout, wallet switch, and in tests. */
export function clearCache(): void {
  cache.clear();
}

// Evict cached responses whenever the active (network, address) scope changes.
onScopeChange(() => {
  clearCache();
});

function getValidCacheEntry(key: string): CacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  // Refresh LRU recency
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function setCacheEntry(key: string, entry: CacheEntry): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, entry);
}

function isCacheable(req: HttpRequest<unknown>): boolean {
  if (req.method !== 'GET') return false;
  const url = req.url;
  return url.includes('/portfolio') || url.includes('/marketplace') || url.includes('/retirement');
}

export const conditionalRequestInterceptor: HttpInterceptorFn = (
  req: HttpRequest<unknown>,
  next: HttpHandlerFn,
): Observable<HttpEvent<unknown>> => {
  if (!isCacheable(req)) {
    return next(req);
  }

  const cacheKey = req.urlWithParams;
  const cached = getValidCacheEntry(cacheKey);
  const cloned = cached?.etag
    ? req.clone({
        setHeaders: {
          ...req.headers.keys().reduce<Record<string, string>>((acc, key) => {
            acc[key] = req.headers.get(key) || '';
            return acc;
          }, {}),
          'If-None-Match': cached.etag,
        },
      })
    : req;

  return next(cloned).pipe(
    catchError((err: unknown) => {
      if (err instanceof HttpErrorResponse && err.status === 304 && cached) {
        setCacheEntry(cacheKey, { ...cached, expiresAt: Date.now() + CACHE_TTL_MS });
        return of(
          new HttpResponse({
            body: cached.body,
            headers: err.headers,
            status: 200,
            statusText: 'OK (cached)',
            url: err.url ?? cacheKey,
          }),
        );
      }
      return throwError(() => err);
    }),
    tap((event) => {
      if (!(event instanceof HttpResponse)) return;
      if (event.status === 304 && cached) {
        setCacheEntry(cacheKey, { ...cached, expiresAt: Date.now() + CACHE_TTL_MS });
      } else if (event.status === 200) {
        const etag = event.headers.get('ETag') ?? event.headers.get('etag');
        setCacheEntry(cacheKey, {
          body: event.body,
          etag,
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
      }
    }),
    map((event) => {
      if (!(event instanceof HttpResponse)) return event;
      if (event.status === 304 && cached) {
        return new HttpResponse({
          ...event,
          body: cached.body,
          status: 200,
          statusText: 'OK (cached)',
          url: event.url ?? '',
        });
      }
      return event;
    }),
  );
};
