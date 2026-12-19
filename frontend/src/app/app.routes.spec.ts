import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { of } from 'rxjs';
import { routes } from './app.routes';
import { NotFoundComponent } from './not-found/not-found.component';
import { CertificatesListComponent } from './certificates/certificates-list.component';
import { AuthService } from './core/services/auth.service';
import { ApiService } from './core/services/api.service';
import { StellarWalletService } from './core/services/stellar-wallet.service';
import { CreditStore } from './core/store/credit.store';

describe('app.routes (Issue #1555)', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        {
          provide: AuthService,
          useValue: {
            isAuthenticated: signal(true),
            token: signal('mock.jwt.token'),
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
            getRetirement: vi.fn().mockReturnValue(of(null)),
          },
        },
      ],
    }).compileComponents();
  });

  it('renders NotFoundComponent for unknown URLs without throwing NG04002', async () => {
    const harness = await RouterTestingHarness.create();
    const component = await harness.navigateByUrl('/unknown/does-not-exist', NotFoundComponent);

    expect(component).toBeInstanceOf(NotFoundComponent);
    const el = harness.routeNativeElement as HTMLElement;
    expect(el.textContent).toContain('Page Not Found');
    const backLink = el.querySelector('a[href="/dashboard"]');
    expect(backLink).not.toBeNull();
  });

  it('renders CertificatesListComponent at /certificates', async () => {
    const harness = await RouterTestingHarness.create();
    const component = await harness.navigateByUrl('/certificates', CertificatesListComponent);

    expect(component).toBeInstanceOf(CertificatesListComponent);
    const el = harness.routeNativeElement as HTMLElement;
    expect(el.querySelector('h1')?.textContent).toContain('Retirement Certificates');
  });
});
