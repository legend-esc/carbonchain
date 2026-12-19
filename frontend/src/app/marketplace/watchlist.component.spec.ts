import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Offer } from '@shared';

import { WatchlistComponent, STROOPS_PER_XLM } from './watchlist.component';
import { WatchlistStore } from '../core/store/watchlist.store';
import { networkSignal, walletAddressSignal } from '../core/services/wallet-state.signals';
import { publishScopeChange, walletScopeKey } from '../core/store/wallet-scope';

function makeOffer(overrides: Partial<Offer> & { id: string }): Offer {
  return {
    seller: 'GSELLER',
    credit_id: 'credit-1',
    price_xlm: '10000000',
    status: 'open',
    ...overrides,
  } as Offer;
}

describe('WatchlistComponent', () => {
  let fixture: ComponentFixture<WatchlistComponent>;
  let component: WatchlistComponent;
  let store: WatchlistStore;

  beforeEach(async () => {
    localStorage.clear();
    networkSignal.set('testnet');
    walletAddressSignal.set('GADDR1');

    await TestBed.configureTestingModule({
      imports: [WatchlistComponent],
    }).compileComponents();

    store = TestBed.inject(WatchlistStore);
    fixture = TestBed.createComponent(WatchlistComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    networkSignal.set(null);
    walletAddressSignal.set(null);
  });

  it('evaluates alerts automatically via effect() when offers update without NG0600', () => {
    store.watch('credit-1', 'Amazon REDD+', 15_000_000);
    fixture.componentRef.setInput('offers', [
      makeOffer({ id: 'o1', credit_id: 'credit-1', price_amount: '12000000' }),
    ]);
    fixture.detectChanges();

    expect(store.alerts()).toHaveLength(1);
    expect(store.alerts()[0].offer.id).toBe('o1');

    const alertRows = fixture.nativeElement.querySelectorAll('.alert-row');
    expect(alertRows).toHaveLength(1);

    // Updating offers again clears or updates alerts reactively
    fixture.componentRef.setInput('offers', [
      makeOffer({ id: 'o2', credit_id: 'credit-1', price_amount: '20000000' }),
    ]);
    fixture.detectChanges();
    expect(store.alerts()).toHaveLength(0);
  });

  it('converts XLM input to stroops on change and formats stored stroops back to XLM', () => {
    store.watch('credit-1', 'Amazon REDD+', 2 * STROOPS_PER_XLM);
    fixture.detectChanges();

    const input: HTMLInputElement = fixture.nativeElement.querySelector('.entry__target input');
    expect(input.value).toBe('2');

    // User enters 1.5 XLM -> stored as 15_000_000 stroops
    input.value = '1.5';
    input.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(store.entryFor('credit-1')?.targetPrice).toBe(15_000_000);

    // Offer priced at 1.4 XLM (14_000_000 stroops) should now trigger an alert
    fixture.componentRef.setInput('offers', [
      makeOffer({ id: 'o1', credit_id: 'credit-1', price_amount: '14000000' }),
    ]);
    fixture.detectChanges();

    expect(store.alerts()).toHaveLength(1);
    expect(store.alerts()[0].offer.id).toBe('o1');
  });

  it('clears target price when input is emptied', () => {
    store.watch('credit-1', 'Amazon REDD+', 10_000_000);
    fixture.detectChanges();

    const input: HTMLInputElement = fixture.nativeElement.querySelector('.entry__target input');
    input.value = '';
    input.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(store.entryFor('credit-1')?.targetPrice).toBeNull();
  });

  it('scopes watchlist entries by network (testnet vs mainnet/public)', () => {
    store.watch('credit-1', 'Testnet Project', 10_000_000);
    expect(store.entries()).toHaveLength(1);

    // Switch to mainnet
    networkSignal.set('mainnet');
    publishScopeChange(walletScopeKey('mainnet', 'GADDR1'));
    expect(store.entries()).toHaveLength(0);

    store.watch('credit-2', 'Mainnet Project', 20_000_000);
    expect(store.entries()).toHaveLength(1);
    expect(store.entryFor('credit-2')?.label).toBe('Mainnet Project');

    // Switch back to testnet -> original watchlist restored
    networkSignal.set('testnet');
    publishScopeChange(walletScopeKey('testnet', 'GADDR1'));
    expect(store.entries()).toHaveLength(1);
    expect(store.entryFor('credit-1')?.label).toBe('Testnet Project');
    expect(store.entryFor('credit-2')).toBeNull();
  });
});
