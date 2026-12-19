import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject } from 'rxjs';
import { SwUpdate, type VersionEvent } from '@angular/service-worker';
import { App } from './app';
import { ToastService } from './core/services/toast.service';

describe('App', () => {
  let versionUpdates$: Subject<VersionEvent>;

  beforeEach(async () => {
    sessionStorage.removeItem('cc_jwt');
    versionUpdates$ = new Subject<VersionEvent>();

    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        {
          provide: SwUpdate,
          useValue: {
            isEnabled: true,
            versionUpdates: versionUpdates$.asObservable(),
            checkForUpdate: async () => false,
          },
        },
      ],
    }).compileComponents();
  });

  afterEach(() => {
    sessionStorage.removeItem('cc_jwt');
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('should render the header logo', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.logo')?.textContent).toContain('CarbonChain');
  });

  it('should render skip-to-main link targeting #main-content and accessible nav links', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;

    const skipLink = compiled.querySelector('a.skip-link') as HTMLAnchorElement | null;
    expect(skipLink).toBeTruthy();
    expect(skipLink?.getAttribute('href')).toBe('#main-content');
    expect(compiled.querySelector('main#main-content')).toBeTruthy();

    const nav = compiled.querySelector('nav');
    expect(nav?.getAttribute('aria-label')).toBeTruthy();

    const links = Array.from(nav?.querySelectorAll('a') ?? []).map((a) => a.getAttribute('href'));
    expect(links).toContain('/dashboard');
    expect(links).toContain('/portfolio');
    expect(links).toContain('/projects');
    expect(links).toContain('/marketplace');
    expect(links).toContain('/retire');
    expect(links).not.toContain('/admin');
  });

  it('should show admin link only when auth.isAdmin() is true', async () => {
    const adminPayload = btoa(JSON.stringify({ role: 'admin' }));
    sessionStorage.setItem('cc_jwt', `header.${adminPayload}.sig`);

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;

    const links = Array.from(compiled.querySelectorAll('nav a')).map((a) => a.getAttribute('href'));
    expect(links).toContain('/admin');
  });

  it('should prompt user to reload on VERSION_READY service worker event', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const toast = TestBed.inject(ToastService);

    versionUpdates$.next({
      type: 'VERSION_READY',
      currentVersion: { hash: 'old' },
      latestVersion: { hash: 'new' },
    });

    const toasts = toast.toasts();
    expect(toasts.length).toBeGreaterThan(0);
    expect(toasts[toasts.length - 1].action?.label).toBe('Reload');
  });
});
