import { Component, DestroyRef, effect, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterOutlet, RouterLink, RouterLinkActive } from '@angular/router';
import { SwUpdate, VersionReadyEvent } from '@angular/service-worker';
import { filter } from 'rxjs';
import { ConnectWalletComponent } from './core/components/connect-wallet.component';
import { NetworkIndicatorComponent } from './core/components/network-indicator.component';
import { LocaleSwitcherComponent } from './core/components/locale-switcher.component';
import { ThemeService } from './core/services/theme.service';
import { TranslatePipe } from './core/pipes/translate.pipe';
import { BreadcrumbsComponent } from './shared/components/breadcrumbs.component';
import { OnlineStatusService } from './core/services/online-status.service';
import { InstallPromptComponent } from './core/components/install-prompt.component';
import { TxStatusModalComponent } from './core/components/tx-status-modal.component';
import { PwaInstallService } from './core/services/pwa-install.service';
import { LiveAnnouncerService } from './a11y/live-announcer.service';
import {
  StellarWalletService,
  type TxStatusStep,
  type WalletState,
} from './core/services/stellar-wallet.service';
import { MarketEventsStore } from './core/store/market-events.store';
// Issue #1333
import { OfflineBannerComponent } from './offline/offline-banner.component';
// Issue #1336
import { ToastContainerComponent } from './core/components/toast-container.component';
// Issue #1334
import { CurrencySelectorComponent } from './shared/components/price-display.component';
import { CurrencyStateService } from './shared/services/currency-state.service';
import { AuthService } from './core/services/auth.service';
import { ToastService } from './core/services/toast.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    ConnectWalletComponent,
    NetworkIndicatorComponent,
    LocaleSwitcherComponent,
    TranslatePipe,
    BreadcrumbsComponent,
    InstallPromptComponent,
    TxStatusModalComponent,
    OfflineBannerComponent,
    ToastContainerComponent,
    CurrencySelectorComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App implements OnInit, OnDestroy {
  readonly theme = inject(ThemeService);
  readonly onlineStatus = inject(OnlineStatusService);
  readonly auth = inject(AuthService);
  readonly mobileMenuOpen = signal(false);
  private readonly swUpdate = inject(SwUpdate, { optional: true });
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly liveAnnouncer = inject(LiveAnnouncerService);
  private readonly wallet = inject(StellarWalletService, { optional: true });
  private readonly marketEvents = inject(MarketEventsStore, { optional: true });
  // Issue #1334 — load exchange rates once at startup
  private readonly currencyState = inject(CurrencyStateService);

  private swUpdateSubscribed = false;

  private prevWalletState: WalletState | null = null;
  private prevTxStep: TxStatusStep = 'idle';
  private seenEventIds = new Set<string>();

  constructor() {
    this.setupLiveAnnouncements();
  }

  ngOnInit(): void {
    this.checkForSwUpdate();
    // Issue #1334 — kick off exchange rate fetch; falls back silently on failure
    void this.currencyState.loadRates();
    if (this.marketEvents) {
      void this.marketEvents.load().then(() => this.marketEvents?.startPolling());
    }
  }

  ngOnDestroy(): void {
    this.marketEvents?.stopPolling();
  }

  private setupLiveAnnouncements(): void {
    if (this.wallet) {
      effect(() => {
        const state = this.wallet!.state();
        const address = this.wallet!.publicKey();
        const network = this.wallet!.network();

        if (this.prevWalletState !== null && state !== this.prevWalletState) {
          this.liveAnnouncer.announceWalletState(state, address, network);
        }
        this.prevWalletState = state;
      });

      effect(() => {
        const tx = this.wallet!.txStatus();
        if (tx.step !== this.prevTxStep && (tx.step === 'confirmed' || tx.step === 'error')) {
          this.liveAnnouncer.announceTxStatus(tx.step, tx.label, tx.txHash, tx.errorMessage);
        }
        this.prevTxStep = tx.step;
      });
    }

    if (this.marketEvents) {
      effect(() => {
        const events = this.marketEvents!.events();
        if (this.seenEventIds.size === 0 && events.length > 0) {
          // Seed initial history without announcing stale past events
          for (const ev of events) {
            this.seenEventIds.add(ev.id);
          }
          return;
        }

        for (const ev of events) {
          if (this.seenEventIds.has(ev.id)) continue;
          this.seenEventIds.add(ev.id);

          if (ev.type === 'OfferFilled') {
            this.liveAnnouncer.announceOrderFill({
              offerId: String(ev.data?.['offer_id'] ?? ev.data?.['offerId'] ?? ev.id),
              tonnes: ev.data?.['tonnes'] as string | number | undefined,
              price: (ev.data?.['price_xlm'] ?? ev.data?.['priceAmount'] ?? ev.data?.['price']) as
                string | number | undefined,
              asset: (ev.data?.['price_asset_code'] ?? ev.data?.['asset'] ?? 'XLM') as string,
            });
          } else if (ev.type === 'OfferPriceChanged') {
            const price = ev.data?.['price_xlm'] ?? ev.data?.['priceAmount'] ?? ev.data?.['price'];
            if (price !== undefined) {
              this.liveAnnouncer.announcePriceChange({
                projectId: ev.data?.['project_id'] as string | undefined,
                offerId: (ev.data?.['offer_id'] ?? ev.data?.['offerId']) as
                  string | number | undefined,
                price: price as string | number,
                asset: (ev.data?.['price_asset_code'] ?? ev.data?.['asset'] ?? 'XLM') as string,
              });
            }
          }
        }
      });
    }
  }

  /**
   * Check for a new service-worker version on application startup and prompt
   * the user to reload when a `VERSION_READY` event arrives.
   *
   * The manual "Refresh" button in the UI can call this method directly to
   * force an immediate update check.
   */
  checkForSwUpdate(): void {
    if (!this.swUpdate?.isEnabled) {
      return;
    }
    if (!this.swUpdateSubscribed && this.swUpdate.versionUpdates) {
      this.swUpdateSubscribed = true;
      this.swUpdate.versionUpdates
        .pipe(
          filter((event): event is VersionReadyEvent => event.type === 'VERSION_READY'),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe(() => {
          this.toast.show('A new version of CarbonChain is available.', 'info', 15000, {
            action: {
              label: 'Reload',
              onClick: () => document.location.reload(),
            },
          });
        });
    }
    this.swUpdate.checkForUpdate().catch(() => {
      // Non-fatal: SW update check failure should not block the app
    });
  }
}
