import { ComponentFixture, TestBed } from '@angular/core/testing';
import { IpfsDocumentViewerComponent } from './ipfs-document-viewer.component';

const SAMPLE_TEXT = 'carbonchain-audit-pdf';
// SHA-256 of 'carbonchain-audit-pdf'
const SAMPLE_BYTES = new TextEncoder().encode(SAMPLE_TEXT);

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function makeBlobResponse(contentType = 'application/pdf'): Response {
  const blob = new Blob([SAMPLE_BYTES], { type: contentType });
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType }),
    blob: () => Promise.resolve(blob),
  } as unknown as Response;
}

describe('IpfsDocumentViewerComponent', () => {
  let fixture: ComponentFixture<IpfsDocumentViewerComponent>;
  let component: IpfsDocumentViewerComponent;
  let originalFetch: typeof globalThis.fetch;
  let originalWorker: typeof globalThis.Worker;
  let expectedHex: string;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    originalWorker = globalThis.Worker;
    expectedHex = await sha256Hex(SAMPLE_BYTES);

    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    await TestBed.configureTestingModule({
      imports: [IpfsDocumentViewerComponent],
    }).compileComponents();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.Worker = originalWorker;
    vi.restoreAllMocks();
  });

  function createWithWorkerMock(workerBehavior: 'hash' | 'fallback'): void {
    if (workerBehavior === 'fallback') {
      (globalThis as { Worker?: typeof Worker }).Worker = undefined;
    } else {
      class MockWorker {
        onmessage: ((ev: MessageEvent) => void) | null = null;
        onerror: ((ev: ErrorEvent) => void) | null = null;
        postMessage(buffer: ArrayBuffer): void {
          void sha256Hex(new Uint8Array(buffer)).then((hash) => {
            this.onmessage?.({ data: { hash } } as MessageEvent);
          });
        }
        terminate(): void {}
      }
      globalThis.Worker = MockWorker as unknown as typeof Worker;
    }

    fixture = TestBed.createComponent(IpfsDocumentViewerComponent);
    component = fixture.componentInstance;
  }

  it('transitions to verified state when hash matches using WebWorker', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(makeBlobResponse('application/pdf'));
    createWithWorkerMock('hash');

    fixture.componentRef.setInput('cid', 'bafybeivalid');
    fixture.componentRef.setInput('expectedHash', expectedHex);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(component.status()).toBe('verified');
    expect(component.computedHash()).toBe(expectedHex);
    expect(component.previewUrl()).toBeTruthy();
    expect(fixture.nativeElement.querySelector('.badge--verified')).toBeTruthy();
  });

  it('falls back to main-thread crypto.subtle when WebWorker is unavailable', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(makeBlobResponse('image/png'));
    createWithWorkerMock('fallback');

    fixture.componentRef.setInput('cid', 'bafybeiimage');
    fixture.componentRef.setInput('expectedHash', `0x${expectedHex}`);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(component.status()).toBe('verified');
    expect(component.isImage()).toBe(true);
  });

  it('transitions to mismatch state when computed hash does not match expectedHash', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(makeBlobResponse('application/pdf'));
    createWithWorkerMock('fallback');

    fixture.componentRef.setInput('cid', 'bafybeimismatch');
    fixture.componentRef.setInput('expectedHash', '0'.repeat(64));
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(component.status()).toBe('mismatch');
    expect(component.previewUrl()).toBeNull();
    expect(fixture.nativeElement.querySelector('.alert--mismatch')).toBeTruthy();
  });

  it('falls back to secondary IPFS gateway when primary ipfs.io fails', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipfs.io timeout'))
      .mockResolvedValueOnce(makeBlobResponse('application/pdf'));
    globalThis.fetch = fetchMock;
    createWithWorkerMock('fallback');

    fixture.componentRef.setInput('cid', 'bafybeifallback');
    fixture.componentRef.setInput('expectedHash', expectedHex);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://ipfs.io/ipfs/bafybeifallback');
    expect(fetchMock.mock.calls[1][0]).toBe('https://cloudflare-ipfs.com/ipfs/bafybeifallback');
    expect(component.status()).toBe('verified');
    expect(component.documentUrl()).toBe('https://cloudflare-ipfs.com/ipfs/bafybeifallback');
  });

  it('transitions to error state when both primary and fallback gateways fail', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 504,
      headers: new Headers(),
    } as unknown as Response);
    createWithWorkerMock('fallback');

    fixture.componentRef.setInput('cid', 'bafybeifail');
    fixture.componentRef.setInput('expectedHash', expectedHex);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(component.status()).toBe('error');
    expect(component.errorMessage()).toContain('504');
    expect(fixture.nativeElement.querySelector('.alert--error')).toBeTruthy();
  });
});
