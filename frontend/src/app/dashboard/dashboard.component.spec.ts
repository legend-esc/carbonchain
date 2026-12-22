import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { DashboardComponent } from './dashboard.component';
import { CreditStore } from '../core/store/credit.store';
import { StellarWalletService } from '../core/services/stellar-wallet.service';
import { ApiService } from '../core/services/api.service';
import { CreditMetadata, CreditStatus, RetirementRecord } from '@shared';
import { signal } from '@angular/core';

const mockCredit: CreditMetadata = {
  id: 'credit-001',
  project_id: 'proj-001',
  issuer: 'GISSUER',
  owner: 'GISSUER',
  vintage_year: 2023,
  methodology: 'VCS',
  geography: 'BR',
  tonnes: '2000000',
  ipfs_hash: 'bafybei123',
  status: CreditStatus.Active,
  issued_at: 1700000000,
};

const mockRetirement: RetirementRecord = {
  id: 'ret-001',
  credit_id: 'credit-001',
  buyer: 'GBUYER',
  tonnes_retired: '1000000',
  reason: '2024 Scope 3',
  retired_at: 1700100000,
  tx_hash: 'txhash123456',
};

describe('DashboardComponent', () => {
  let fixture: ComponentFixture<DashboardComponent>;
  let component: DashboardComponent;
  let storeSpy: ReturnType<typeof createStoreSpy>;
  let walletSpy: ReturnType<typeof createWalletSpy>;
  let apiSpy: ReturnType<typeof createApiSpy>;

  function createStoreSpy() {
    return {
      loadByProject: vi.fn().mockReturnValue(Promise.resolve()),
      loadByOwner: vi.fn().mockReturnValue(Promise.resolve()),
      select: vi.fn(),
      credits: signal([mockCredit]),
      activeCredits: signal([mockCredit]),
      retiredCredits: signal<(typeof mockCredit)[]>([]),
      isLoading: signal(false),
      error: signal(null),
      selectedId: signal(null),
      selected: signal(null),
      totalTonnes: signal(BigInt(2000000)),
    };
  }

  function createWalletSpy() {
    return {
      connect: vi.fn(),
      isConnected: vi.fn().mockReturnValue(true),
      publicKey: vi.fn().mockReturnValue('GPUBKEY123'),
      state: vi.fn().mockReturnValue('connected'),
      error: vi.fn().mockReturnValue(null),
    };
  }

  function createApiSpy() {
    return { getRetirement: vi.fn().mockReturnValue(of(mockRetirement)) };
  }

  beforeEach(async () => {
    storeSpy = createStoreSpy();
    walletSpy = createWalletSpy();
    apiSpy = createApiSpy();

    await TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        provideRouter([]),
        { provide: CreditStore, useValue: storeSpy },
        { provide: StellarWalletService, useValue: walletSpy },
        { provide: ApiService, useValue: apiSpy },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(DashboardComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('renders portfolio summary stats', () => {
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('dashboard.totalCredits');
    expect(text).toContain('dashboard.active');
    expect(text).toContain('dashboard.retired');
    expect(text).toContain('dashboard.totalTonnes');
  });

  it('renders credit table rows', () => {
    const rows = fixture.nativeElement.querySelectorAll('.credits-table__row') as NodeList;
    expect(rows.length).toBeGreaterThan(0);
  });

  it('shows retirement history section', () => {
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Retirement History');
  });

  it('shows "No retirements yet" when list is empty', () => {
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('No retirements yet');
  });

  it('formatTonnes converts correctly', () => {
    expect(component.formatTonnes('2000000')).toBe('2 t');
  });

  it('formatDate converts unix timestamp', () => {
    const result = component.formatDate(1700000000);
    expect(result).toBeTruthy();
    expect(typeof result).toBe('string');
  });

  it('selectCredit calls store.select', () => {
    component.selectCredit('credit-001');
    expect(storeSpy.select).toHaveBeenCalledWith('credit-001');
  });

  // #339 — skeleton loader visibility tests
  describe('skeleton loader visibility', () => {
    it('shows loading indicator while store.isLoading() is true', async () => {
      storeSpy.isLoading = signal(true);

      const localFixture = TestBed.createComponent(DashboardComponent);
      localFixture.detectChanges();
      await localFixture.whenStable();
      localFixture.detectChanges();

      const el = localFixture.nativeElement.querySelector('.status-msg') as HTMLElement | null;
      expect(el).not.toBeNull();
      expect(el!.textContent).toContain('dashboard.loading');
    });

    it('hides loading indicator after data loads (store.isLoading() is false)', async () => {
      storeSpy.isLoading = signal(false);

      const localFixture = TestBed.createComponent(DashboardComponent);
      localFixture.detectChanges();
      await localFixture.whenStable();
      localFixture.detectChanges();

      const loadingEls = localFixture.nativeElement.querySelectorAll('.status-msg') as NodeList;
      const hasLoadingMsg = Array.from(loadingEls).some((el) =>
        (el as HTMLElement).textContent?.includes('dashboard.loading'),
      );
      expect(hasLoadingMsg).toBeFalsy();
    });
  });

  describe('#1571 fixes', () => {
    it('formats Total Tonnes stat card instead of rendering raw micro-tonnes', () => {
      const statCards = fixture.nativeElement.querySelectorAll('.stat-card__value');
      const totalTonnesText = statCards[3]?.textContent?.trim();
      expect(totalTonnesText).toBe('2 t');
    });

    it('supports keyboard focus and Enter/Space activation on credit rows', () => {
      const row = fixture.nativeElement.querySelector('tbody .credits-table__row') as HTMLElement;
      expect(row.getAttribute('tabindex')).toBe('0');

      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      expect(storeSpy.select).toHaveBeenCalledWith('credit-001');

      storeSpy.select.mockClear();
      row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
      expect(storeSpy.select).toHaveBeenCalledWith('credit-001');
    });

    it('tolerates individual retirement lookup failures via Promise.allSettled', async () => {
      const retired1 = { ...mockCredit, id: 'ret-c1', status: CreditStatus.Retired };
      const retired2 = { ...mockCredit, id: 'ret-c2', status: CreditStatus.Retired };
      storeSpy.retiredCredits.set([retired1, retired2]);
      apiSpy.getRetirement.mockImplementation((id: string) =>
        id === 'ret-c1'
          ? throwError(() => new Error('404 Not Found'))
          : of({ ...mockRetirement, id: 'ret-002', credit_id: 'ret-c2' }),
      );

      await (component as any).init('GPUBKEY123');
      fixture.detectChanges();

      expect((component as any).retirements().length).toBe(1);
      expect((component as any).retirementsError()).toBeNull();
    });

    it('reloads dashboard data when wallet.publicKey() changes', async () => {
      const pkSignal = signal<string | null>('GPUBKEY_A');
      TestBed.resetTestingModule();
      const localStoreSpy = createStoreSpy();
      const localWalletSpy = {
        connect: vi.fn(),
        isConnected: () => pkSignal() !== null,
        publicKey: pkSignal,
        state: () => 'connected',
        error: () => null,
      };

      await TestBed.configureTestingModule({
        imports: [DashboardComponent],
        providers: [
          { provide: CreditStore, useValue: localStoreSpy },
          { provide: StellarWalletService, useValue: localWalletSpy },
          { provide: ApiService, useValue: apiSpy },
        ],
      }).compileComponents();

      const localFixture = TestBed.createComponent(DashboardComponent);
      localFixture.detectChanges();
      await localFixture.whenStable();
      expect(localStoreSpy.loadByOwner).toHaveBeenCalledWith('GPUBKEY_A');

      pkSignal.set('GPUBKEY_B');
      localFixture.detectChanges();
      await localFixture.whenStable();
      expect(localStoreSpy.loadByOwner).toHaveBeenCalledWith('GPUBKEY_B');
    });
  });
});
