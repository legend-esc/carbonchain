import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { signal } from '@angular/core';
import { CreditDetailComponent } from './credit-detail.component';
import { ApiService } from '../core/services/api.service';
import { AuthService } from '../core/services/auth.service';
import { StellarWalletService } from '../core/services/stellar-wallet.service';
import { CreditStore } from '../core/store/credit.store';
import { CreditStatus } from '@shared';

const MOCK_CREDIT = {
  id: 'abc123',
  project_id: 'proj_1',
  issuer: 'GABC',
  owner: 'GABC',
  vintage_year: 2024,
  methodology: 'VCS',
  geography: 'NG',
  tonnes: '1000000',
  ipfs_hash: 'bafybei',
  status: CreditStatus.Active,
  issued_at: 1700000000,
};

const MOCK_PROVENANCE = [
  { action: 'submitted', actor: 'GABC', timestamp: 1700000001 },
  { action: 'approved', actor: 'GVER', timestamp: 1700000100, detail: 'VCS review passed' },
];

const MOCK_MRV_HISTORY = [
  {
    measurement_date: 1700000000000,
    tonnes_sequestered: '500000',
    oracle: 'GORACLE123456789',
    anomaly_flag: false,
  },
];

describe('CreditDetailComponent', () => {
  let fixture: ComponentFixture<CreditDetailComponent>;
  let component: CreditDetailComponent;
  let getCredit: ReturnType<typeof vi.fn>;
  let getCreditProvenance: ReturnType<typeof vi.fn>;
  let getOracleHistory: ReturnType<typeof vi.fn>;
  let storeCredits: ReturnType<typeof signal<(typeof MOCK_CREDIT)[]>>;
  let loadByProject: ReturnType<typeof vi.fn>;
  let navigate: ReturnType<typeof vi.fn>;
  let publicKey: ReturnType<typeof signal<string | null>>;

  beforeEach(async () => {
    getCredit = vi.fn().mockReturnValue(of(MOCK_CREDIT));
    getCreditProvenance = vi.fn().mockReturnValue(of(MOCK_PROVENANCE));
    getOracleHistory = vi
      .fn()
      .mockReturnValue(of({ data: MOCK_MRV_HISTORY, total: 1, page: 1, pageSize: 20 }));
    storeCredits = signal<(typeof MOCK_CREDIT)[]>([]);
    loadByProject = vi.fn().mockResolvedValue(undefined);
    navigate = vi.fn();
    publicKey = signal<string | null>('GABC');

    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [CreditDetailComponent],
      providers: [
        { provide: ApiService, useValue: { getCredit, getCreditProvenance, getOracleHistory } },
        { provide: Router, useValue: { navigate } },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => 'abc123' } } } },
        { provide: AuthService, useValue: { isAuthenticated: signal(true), token: signal('tok') } },
        { provide: StellarWalletService, useValue: { publicKey } },
        { provide: CreditStore, useValue: { credits: storeCredits, loadByProject } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(CreditDetailComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('should load and display credit metadata', () => {
    expect(component.credit()).toEqual(MOCK_CREDIT);
    expect(component.loading()).toBe(false);
    expect(component.error()).toBeNull();
  });

  it('should load provenance events', () => {
    expect(getCreditProvenance).toHaveBeenCalledWith('abc123');
    expect(component.provenance()).toEqual(MOCK_PROVENANCE);
    expect(component.provenanceLoading()).toBe(false);
    expect(component.provenanceError()).toBeNull();
  });

  it('should set provenanceError on provenance API failure', async () => {
    getCreditProvenance.mockReturnValue(throwError(() => new Error('provenance unavailable')));
    component['provenance'].set([]);
    component['provenanceError'].set(null);
    await component['loadProvenance']('abc123');
    expect(component.provenanceError()).toBe('provenance unavailable');
  });

  it('should show retire and sell buttons for owner', () => {
    expect(component.isOwner()).toBe(true);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.btn-danger')).toBeTruthy();
    expect(el.querySelector('.btn-primary')).toBeTruthy();
  });

  it('should not show owner buttons when not owner', () => {
    publicKey.set('GOTHER');
    fixture.detectChanges();
    expect(component.isOwner()).toBe(false);
  });

  it('should set error on API failure', async () => {
    getCredit.mockReturnValue(throwError(() => new Error('not found')));
    component['loading'].set(true);
    component['error'].set(null);
    component['credit'].set(null);
    await component.ngOnInit();
    expect(component.error()).toBe('not found');
  });

  it('should navigate to /retire with creditId on retire()', () => {
    component.retire();
    expect(navigate).toHaveBeenCalledWith(['/retire'], { queryParams: { creditId: 'abc123' } });
  });

  it('should navigate to /marketplace with sell param on sell()', () => {
    component.sell();
    expect(navigate).toHaveBeenCalledWith(['/marketplace'], { queryParams: { sell: 'abc123' } });
  });

  it('formatTonnes should convert units correctly', () => {
    expect(component.formatTonnes('1000000')).toBe('1 t');
  });

  it('should load and render MRV history for the credit project', () => {
    expect(getOracleHistory).toHaveBeenCalledWith('proj_1');
    expect(component.mrvHistory()).toEqual(MOCK_MRV_HISTORY);
    const el: HTMLElement = fixture.nativeElement;
    const rows = el.querySelectorAll('.mrv-table tbody tr');
    expect(rows.length).toBe(1);
    expect(el.textContent).toContain('0.5 t');
  });

  it('should render issued_at in the actual year rather than 1970', () => {
    const el: HTMLElement = fixture.nativeElement;
    expect(el.textContent).toContain('2023');
    expect(el.textContent).not.toContain('1970');
  });

  it('should compute maxSplitTonnes without going negative for credits under 1.1 t', () => {
    component.credit.set({ ...MOCK_CREDIT, tonnes: '500000' });
    expect(component.maxSplitTonnes()).toBe(0.4);

    component.credit.set({ ...MOCK_CREDIT, tonnes: '50000' });
    expect(component.maxSplitTonnes()).toBe(0);
  });

  it('should filter eligibleCredits to only credits owned by the same owner', () => {
    storeCredits.set([
      MOCK_CREDIT,
      { ...MOCK_CREDIT, id: 'same-owner', owner: 'GABC' },
      { ...MOCK_CREDIT, id: 'other-owner', owner: 'GOTHER' },
    ]);
    expect(component.eligibleCredits().map((c) => c.id)).toEqual(['same-owner']);
  });
});
