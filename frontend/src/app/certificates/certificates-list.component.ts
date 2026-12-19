import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { RetirementRecord, TONNES_SCALE } from '@shared';
import { ApiService } from '../core/services/api.service';
import { StellarWalletService } from '../core/services/stellar-wallet.service';
import { CreditStore } from '../core/store/credit.store';

/**
 * Index view for `/certificates`, listing the connected user's retirement
 * certificates with links to individual certificate details.
 */
@Component({
  selector: 'app-certificates-list',
  standalone: true,
  imports: [CommonModule, RouterLink],
  template: `
    <main class="certificates-index" aria-labelledby="certificates-title">
      <header class="page-header">
        <h1 id="certificates-title">Retirement Certificates</h1>
        <p class="subtitle">View and verify your on-chain carbon credit retirement certificates.</p>
      </header>

      @if (loading()) {
        <p class="status" role="status">Loading certificates…</p>
      } @else if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      } @else if (certificates().length === 0) {
        <section class="empty-state" aria-label="No certificates">
          <p>No retirement certificates found for this account yet.</p>
          <a class="btn-primary" routerLink="/retire">Retire Carbon Credits</a>
        </section>
      } @else {
        <ul class="cert-list">
          @for (cert of certificates(); track cert.id) {
            <li class="cert-card">
              <div class="cert-info">
                <strong class="mono">{{ cert.id }}</strong>
                <span class="meta">
                  {{ formatTonnes(cert.tonnes_retired) }} tonnes &middot;
                  {{ cert.retired_at | date: 'mediumDate' }}
                </span>
                @if (cert.reason) {
                  <span class="reason">{{ cert.reason }}</span>
                }
              </div>
              <a class="btn-view" [routerLink]="['/certificates', cert.id]">View Certificate</a>
            </li>
          }
        </ul>
      }
    </main>
  `,
  styles: [
    `
      .certificates-index {
        max-width: 800px;
        margin: 2rem auto;
        padding: 0 1.5rem;
      }
      .page-header {
        margin-bottom: 1.5rem;
      }
      .subtitle {
        color: #555;
        margin: 0.25rem 0 0;
      }
      .status {
        color: #666;
      }
      .error {
        color: #c62828;
      }
      .empty-state {
        padding: 2rem;
        border: 1px dashed #ccc;
        border-radius: 8px;
        text-align: center;
      }
      .btn-primary,
      .btn-view {
        display: inline-block;
        padding: 0.5rem 1rem;
        border-radius: 6px;
        text-decoration: none;
        font-weight: 500;
      }
      .btn-primary {
        background: #2e7d32;
        color: #fff;
        margin-top: 0.75rem;
      }
      .btn-view {
        border: 1px solid #2e7d32;
        color: #2e7d32;
      }
      .cert-list {
        list-style: none;
        padding: 0;
        margin: 0;
        display: grid;
        gap: 0.75rem;
      }
      .cert-card {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 1rem;
        padding: 1rem 1.25rem;
        border: 1px solid #e0e0e0;
        border-radius: 8px;
        background: #fff;
      }
      .cert-info {
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
      }
      .mono {
        font-family: monospace;
      }
      .meta,
      .reason {
        font-size: 0.875rem;
        color: #555;
      }
    `,
  ],
})
export class CertificatesListComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly wallet = inject(StellarWalletService);
  private readonly store = inject(CreditStore);

  readonly certificates = signal<RetirementRecord[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  async ngOnInit(): Promise<void> {
    const owner = this.wallet.publicKey();
    if (!owner) {
      return;
    }

    this.loading.set(true);
    this.error.set(null);
    try {
      await this.store.loadByOwner(owner);
      const retiredCredits = this.store.retiredCredits();
      if (retiredCredits.length === 0) {
        this.certificates.set([]);
        return;
      }
      const records = await Promise.all(
        retiredCredits.map((c) => firstValueFrom(this.api.getRetirement(c.id)).catch(() => null)),
      );
      this.certificates.set(records.filter((r): r is RetirementRecord => r !== null));
    } catch {
      this.error.set('Failed to load retirement certificates.');
    } finally {
      this.loading.set(false);
    }
  }

  formatTonnes(raw: string): string {
    try {
      return (BigInt(raw) / TONNES_SCALE).toString();
    } catch {
      return '0';
    }
  }
}
