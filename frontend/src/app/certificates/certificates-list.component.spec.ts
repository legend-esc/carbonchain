import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { CreditStatus, RetirementRecord } from '@shared';
import { ApiService } from '../core/services/api.service';
import { StellarWalletService } from '../core/services/stellar-wallet.service';
import { CreditStore } from '../core/store/credit.store';
import { CertificatesListComponent } from './certificates-list.component';

describe('CertificatesListComponent', () => {
  let fixture: ComponentFixture<CertificatesListComponent>;

  const mockRetirement: RetirementRecord = {
    id: 'RET-2026-001',
    credit_id: 'CRED-001',
    buyer: 'GABC1234567890',
    tonnes_retired: '5000000',
    reason: 'Annual ESG offset',
    retired_at: 1715000000,
    tx_hash: 'tx_hash_001',
    certificate_ipfs_hash: 'bafycert001',
  };

  let mockWallet: { publicKey: ReturnType<typeof signal<string | null>> };
  let mockStore: {
    loadByOwner: ReturnType<typeof vi.fn>;
    retiredCredits: ReturnType<typeof signal<{ id: string; status: CreditStatus }[]>>;
  };
  let mockApi: { getRetirement: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    mockWallet = { publicKey: signal<string | null>('GABC1234567890') };
    mockStore = {
      loadByOwner: vi.fn().mockResolvedValue(undefined),
      retiredCredits: signal([{ id: 'CRED-001', status: CreditStatus.Retired }]),
    };
    mockApi = {
      getRetirement: vi.fn().mockReturnValue(of(mockRetirement)),
    };

    await TestBed.configureTestingModule({
      imports: [CertificatesListComponent],
      providers: [
        provideRouter([]),
        { provide: StellarWalletService, useValue: mockWallet },
        { provide: CreditStore, useValue: mockStore },
        { provide: ApiService, useValue: mockApi },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(CertificatesListComponent);
  });

  it('renders retirement certificates list for connected wallet', async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(mockStore.loadByOwner).toHaveBeenCalledWith('GABC1234567890');
    expect(mockApi.getRetirement).toHaveBeenCalledWith('CRED-001');

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('h1')?.textContent).toContain('Retirement Certificates');
    expect(el.textContent).toContain('RET-2026-001');
    expect(el.textContent).toContain('Annual ESG offset');
    expect(el.querySelector('a[href="/certificates/RET-2026-001"]')).toBeTruthy();
  });

  it('renders empty state when wallet has no retired credits', async () => {
    mockStore.retiredCredits.set([]);

    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('No retirement certificates yet.');
  });

  it('prompts wallet connection when no public key is present', async () => {
    mockWallet.publicKey.set(null);

    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Connect your wallet to view your retirement certificates.');
    expect(mockStore.loadByOwner).not.toHaveBeenCalled();
  });
});
