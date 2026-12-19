import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { of } from 'rxjs';
import { PortfolioComponent } from './portfolio.component';
import { CreditStore } from '../core/store/credit.store';
import { StellarWalletService } from '../core/services/stellar-wallet.service';
import { ApiService } from '../core/services/api.service';
import { CreditMetadata, CreditStatus, RetirementRecord } from '@shared';

const makeCredit = (overrides: Partial<CreditMetadata> = {}): CreditMetadata => ({
  id: 'credit-1',
  project_id: 'proj-1',
  issuer: 'GISSUER',
  owner: 'GPUBKEY123',
  vintage_year: 2024,
  methodology: 'VCS',
  geography: 'BR',
  tonnes: '2000000',
  ipfs_hash: 'bafy123',
  status: CreditStatus.Active,
  issued_at: 1700000000,
  ...overrides,
});

const makeRetirement = (overrides: Partial<RetirementRecord> = {}): RetirementRecord => ({
  id: 'ret-1',
  credit_id: 'credit-retired-1',
  buyer: 'GPUBKEY123',
  tonnes_retired: '8000000',
  reason: 'Net zero',
  retired_at: 1700100000,
  tx_hash: 'tx123',
  ...overrides,
});

describe('PortfolioComponent', () => {
  let fixture: ComponentFixture<PortfolioComponent>;
  let component: PortfolioComponent;
  let storeSpy: {
    loadByOwner: ReturnType<typeof vi.fn>;
    credits: ReturnType<typeof signal<CreditMetadata[]>>;
    activeCredits: ReturnType<typeof signal<CreditMetadata[]>>;
    retiredCredits: ReturnType<typeof signal<CreditMetadata[]>>;
  };
  let walletSpy: {
    publicKey: ReturnType<typeof signal<string | null>>;
  };
  let apiSpy: {
    getRetirement: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    const active = makeCredit({ id: 'c-active', tonnes: '2000000', status: CreditStatus.Active });
    const retired = makeCredit({
      id: 'c-retired',
      tonnes: '8000000',
      status: CreditStatus.Retired,
    });

    storeSpy = {
      loadByOwner: vi.fn().mockResolvedValue(undefined),
      credits: signal([active, retired]),
      activeCredits: signal([active]),
      retiredCredits: signal([retired]),
    };

    walletSpy = {
      publicKey: signal<string | null>('GPUBKEY123'),
    };

    apiSpy = {
      getRetirement: vi.fn().mockReturnValue(of(makeRetirement({ credit_id: 'c-retired' }))),
    };

    await TestBed.configureTestingModule({
      imports: [PortfolioComponent],
      providers: [
        provideRouter([]),
        { provide: CreditStore, useValue: storeSpy },
        { provide: StellarWalletService, useValue: walletSpy },
        { provide: ApiService, useValue: apiSpy },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PortfolioComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('fetches portfolio data only once on component initialization', () => {
    expect(storeSpy.loadByOwner).toHaveBeenCalledTimes(1);
    expect(storeSpy.loadByOwner).toHaveBeenCalledWith('GPUBKEY123');
    expect(apiSpy.getRetirement).toHaveBeenCalledTimes(1);
  });

  it('computes non-negative netBalanceTonnes even when retired exceeds active holdings', () => {
    expect(component.totalHoldingsTonnes()).toBe(2);
    expect(component.totalRetiredTonnes()).toBe(8);
    expect(component.netBalanceTonnes()).toBe(10);
    expect(component.netBalanceTonnes()).toBeGreaterThanOrEqual(0);
  });

  it('reloads portfolio data when wallet.publicKey() changes', async () => {
    walletSpy.publicKey.set('GPUBKEY_NEW');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(storeSpy.loadByOwner).toHaveBeenCalledTimes(2);
    expect(storeSpy.loadByOwner).toHaveBeenLastCalledWith('GPUBKEY_NEW');
  });
});
