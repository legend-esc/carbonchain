import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterOutlet } from '@angular/router';
import { routes } from './app.routes';
import { AuthService } from './core/services/auth.service';
import { ApiService } from './core/services/api.service';
import { StellarWalletService } from './core/services/stellar-wallet.service';
import { CreditStore } from './core/store/credit.store';

@Component({
  selector: 'app-test-host',
  standalone: true,
  imports: [RouterOutlet],
  template: '<router-outlet />',
})
class TestHostComponent {}

describe('App Routes', () => {
  let router: Router;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TestHostComponent],
      providers: [
        provideRouter(routes),
        {
          provide: AuthService,
          useValue: {
            isAuthenticated: () => true,
            token: signal('test-token'),
          },
        },
        {
          provide: StellarWalletService,
          useValue: {
            publicKey: signal<string | null>(null),
          },
        },
        {
          provide: CreditStore,
          useValue: {
            loadByOwner: vi.fn().mockResolvedValue(undefined),
            retiredCredits: signal([]),
          },
        },
        {
          provide: ApiService,
          useValue: {
            getRetirement: vi.fn(),
          },
        },
      ],
    }).compileComponents();

    router = TestBed.inject(Router);
  });

  it('renders NotFoundComponent for unknown wildcard URLs without NG04002', async () => {
    const fixture = TestBed.createComponent(TestHostComponent);
    const navigated = await router.navigateByUrl('/unknown-nonexistent-page');
    expect(navigated).toBe(true);

    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-not-found')).toBeTruthy();
    expect(el.textContent).toContain('Page Not Found');
  });

  it('renders CertificatesListComponent on /certificates index route', async () => {
    const fixture = TestBed.createComponent(TestHostComponent);
    const navigated = await router.navigateByUrl('/certificates');
    expect(navigated).toBe(true);

    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-certificates-list')).toBeTruthy();
    expect(el.querySelector('h1')?.textContent).toContain('Retirement Certificates');
  });
});
