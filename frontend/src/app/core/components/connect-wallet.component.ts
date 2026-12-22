import { Component, inject, input, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { StellarWalletService, WalletProvider } from '../services/stellar-wallet.service';
import { TranslatePipe } from '../pipes/translate.pipe';

@Component({
  selector: 'app-connect-wallet',
  standalone: true,
  imports: [CommonModule, TranslatePipe],
  template: `
    @if (auth.isAuthenticated()) {
      <div class="wallet-info">
        <span class="pubkey" [title]="wallet.publicKey()!">
          {{ wallet.publicKey()! | slice: 0 : 6 }}…{{ wallet.publicKey()! | slice: -4 }}
        </span>

        <span class="balance" aria-live="polite">
          @if (wallet.balanceError()) {
            <span class="balance-error" [title]="wallet.balanceError()!">Balance unavailable</span>
          } @else if (wallet.xlmBalance() !== null) {
            {{ wallet.xlmBalance()! | number: '1.7-7' }} XLM
            @if (wallet.isAccountUnfunded()) {
              <span class="badge badge-unfunded">Unfunded</span>
            }
          } @else {
            <span class="balance-loading">Loading…</span>
          }
        </span>

        <button class="btn btn-outline" (click)="auth.logout()">
          {{ 'wallet.disconnect' | translate }}
        </button>
      </div>
    } @else {
      @if (compact()) {
        <button
          class="btn btn-primary"
          [disabled]="auth.authState() === 'authenticating'"
          (click)="login()"
        >
          @if (auth.authState() === 'authenticating') {
            {{ 'wallet.connecting' | translate }}
          } @else {
            {{ 'wallet.connect' | translate }}
          }
        </button>
      } @else {
        <div class="wallet-page">
          <h2>{{ 'wallet.pageTitle' | translate }}</h2>
          <p class="wallet-desc">{{ 'wallet.pageDescription' | translate }}</p>
          <div class="wallet-grid">
            @for (adapter of adapters; track adapter.id) {
              <div class="wallet-card">
                <div class="wallet-card-header">
                  <span class="wallet-name">{{ adapter.name }}</span>
                  @if (adapter.isInstalled()) {
                    <span class="badge badge-installed">Installed</span>
                  } @else {
                    <span class="badge badge-not-installed">Not Installed</span>
                  }
                </div>
                @if (adapter.isInstalled()) {
                  <button
                    class="btn btn-primary"
                    [disabled]="auth.authState() === 'authenticating'"
                    (click)="login(adapter.id)"
                  >
                    @if (
                      auth.authState() === 'authenticating' &&
                      wallet.selectedProvider() === adapter.id
                    ) {
                      {{ 'wallet.connecting' | translate }}
                    } @else {
                      {{ 'wallet.connect' | translate }}
                    }
                  </button>
                } @else {
                  <a
                    class="btn btn-outline"
                    [href]="adapter.installUrl"
                    target="_blank"
                    rel="noopener"
                  >
                    {{ 'wallet.install' | translate }}
                  </a>
                }
              </div>
            }
          </div>
        </div>
      }

      @if (auth.authError()) {
        <p class="error">{{ auth.authError() }}</p>
      }
    }
  `,
  styles: [
    `
      .wallet-info {
        display: flex;
        align-items: center;
        gap: 0.75rem;
      }
      .pubkey {
        font-family: monospace;
        font-size: 0.85rem;
      }
      .balance {
        font-family: monospace;
        font-size: 0.85rem;
        color: var(--text-muted);
        white-space: nowrap;
      }
      .balance-loading {
        opacity: 0.7;
      }
      .balance-error {
        color: #e53935;
      }
      .badge-unfunded {
        background: #fff3e0;
        color: #e65100;
        margin-left: 0.35rem;
      }

      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0.5rem 1rem;
        border-radius: 8px;
        cursor: pointer;
        border: 1px solid transparent;
        font-size: 0.9rem;
        font-weight: 600;
        text-decoration: none;
        transition:
          background 0.15s ease,
          border-color 0.15s ease,
          transform 0.1s ease;
      }
      .btn-primary {
        background: #15803d;
        color: #fff;
      }
      .btn-primary:hover:not(:disabled) {
        background: #166534;
      }
      .btn-primary:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }
      .btn-outline {
        background: transparent;
        color: var(--text);
        border: 1px solid var(--border);
      }
      .btn-outline:hover {
        background: var(--surface-muted);
      }
      .error {
        color: #dc2626;
        font-size: 0.85rem;
        margin: 0.75rem 0 0;
      }
      .wallet-page {
        max-width: 680px;
        margin: 2.5rem auto;
        padding: 2rem;
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 14px;
        box-shadow: var(--shadow-md);
      }
      .wallet-page h2 {
        margin: 0 0 0.5rem;
        font-size: 1.5rem;
        font-weight: 700;
      }
      .wallet-desc {
        margin: 0 0 1.5rem;
        color: var(--text-muted);
        line-height: 1.6;
      }
      .wallet-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
        gap: 1rem;
      }
      .wallet-card {
        background: var(--surface-muted);
        border: 1px solid var(--border);
        border-radius: 10px;
        padding: 1rem 1.15rem;
        display: flex;
        flex-direction: column;
        gap: 0.85rem;
        transition:
          border-color 0.15s ease,
          box-shadow 0.15s ease;
      }
      .wallet-card:hover {
        border-color: var(--accent);
        box-shadow: var(--shadow-sm);
      }
      .wallet-card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
      }
      .wallet-name {
        font-weight: 600;
        font-size: 1rem;
      }
      .badge {
        font-size: 0.72rem;
        padding: 0.2rem 0.55rem;
        border-radius: 999px;
        font-weight: 600;
      }
      .badge-installed {
        background: #dcfce7;
        color: #166534;
      }
      .badge-not-installed {
        background: #e2e8f0;
        color: #475569;
      }
      @media (max-width: 640px) {
        .wallet-page {
          margin: 1rem auto;
          padding: 1.25rem;
          border-radius: 10px;
        }
        .wallet-page h2 {
          font-size: 1.25rem;
        }
        .wallet-grid {
          grid-template-columns: 1fr;
        }
        .wallet-info {
          flex-wrap: wrap;
          gap: 0.4rem;
        }
      }
    `,
  ],
})
export class ConnectWalletComponent {
  readonly compact = input(false);
  protected readonly auth = inject(AuthService);
  protected readonly wallet = inject(StellarWalletService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  readonly adapters = this.wallet.getAvailableAdapters();

  // Start/stop balance polling automatically based on wallet connection state.
  constructor() {
    effect(() => {
      if (this.wallet.isConnected()) {
        this.wallet.startBalancePolling();
      } else {
        this.wallet.stopBalancePolling();
      }
    });
  }

  async login(provider?: WalletProvider): Promise<void> {
    try {
      await this.auth.login(provider);
      const rawReturnUrl = this.route.snapshot.queryParamMap.get('returnUrl');
      if (rawReturnUrl && rawReturnUrl.startsWith('/') && !rawReturnUrl.startsWith('//')) {
        await this.router.navigateByUrl(rawReturnUrl);
      } else if (!this.compact()) {
        await this.router.navigateByUrl('/dashboard');
      }
    } catch {
      // error already stored in auth.authError signal
    }
  }
}
