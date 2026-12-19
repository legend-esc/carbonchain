import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { NetworkIndicatorComponent } from './network-indicator.component';
import { StellarWalletService } from '../services/stellar-wallet.service';

function createWalletStub(
  network: 'testnet' | 'mainnet' | null,
  mismatch: boolean,
  expectedNetwork: 'testnet' | 'mainnet' = 'testnet',
  isConnected = network !== null,
) {
  return {
    network: signal(network),
    networkMismatch: signal(mismatch),
    expectedNetwork: signal(expectedNetwork).asReadonly(),
    isConnected: signal(isConnected),
    checkNetworkMatch: vi.fn().mockResolvedValue(true),
  } as unknown as StellarWalletService;
}

describe('NetworkIndicatorComponent', () => {
  let fixture: ComponentFixture<NetworkIndicatorComponent>;

  async function setup(walletStub: StellarWalletService) {
    await TestBed.configureTestingModule({
      imports: [NetworkIndicatorComponent],
      providers: [{ provide: StellarWalletService, useValue: walletStub }],
    }).compileComponents();

    fixture = TestBed.createComponent(NetworkIndicatorComponent);
    fixture.detectChanges();
  }

  it('renders no badge when no network is known', async () => {
    await setup(createWalletStub(null, false));
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.network-badge')).toBeNull();
  });

  it('renders a Testnet badge', async () => {
    await setup(createWalletStub('testnet', false));
    const el: HTMLElement = fixture.nativeElement;
    const badge = el.querySelector('.network-badge');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toContain('Testnet');
    expect(badge!.classList.contains('testnet')).toBe(true);
  });

  it('renders a Mainnet badge', async () => {
    await setup(createWalletStub('mainnet', false));
    const el: HTMLElement = fixture.nativeElement;
    const badge = el.querySelector('.network-badge');
    expect(badge!.textContent).toContain('Mainnet');
    expect(badge!.classList.contains('mainnet')).toBe(true);
  });

  it('does not show the mismatch modal when networks agree', async () => {
    await setup(createWalletStub('testnet', false));
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.network-modal-backdrop')).toBeNull();
  });

  it('shows distinct current and expected network labels during a mismatch', async () => {
    await setup(createWalletStub('mainnet', true, 'testnet'));
    const el: HTMLElement = fixture.nativeElement;
    const modal = el.querySelector('.network-modal-backdrop');
    expect(modal).not.toBeNull();
    const text = modal!.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    expect(text).toContain('Your wallet is on Mainnet but the app expects Testnet.');
    expect(text).toContain('Please switch to Testnet in Freighter.');
  });

  it('shows expected Mainnet when wallet is on Testnet during a mismatch', async () => {
    await setup(createWalletStub('testnet', true, 'mainnet'));
    const el: HTMLElement = fixture.nativeElement;
    const modal = el.querySelector('.network-modal-backdrop');
    expect(modal).not.toBeNull();
    const text = modal!.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    expect(text).toContain('Your wallet is on Testnet but the app expects Mainnet.');
    expect(text).toContain('Please switch to Mainnet in Freighter.');
  });

  it('debounces focus and visibilitychange re-checks when connected', async () => {
    vi.useFakeTimers();
    try {
      const stub = createWalletStub('testnet', false, 'testnet', true);
      await setup(stub);

      window.dispatchEvent(new Event('focus'));
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));

      expect(stub.checkNetworkMatch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(250);
      expect(stub.checkNetworkMatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not re-check on focus when wallet is disconnected', async () => {
    vi.useFakeTimers();
    try {
      const stub = createWalletStub(null, false, 'testnet', false);
      await setup(stub);

      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(300);
      expect(stub.checkNetworkMatch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
