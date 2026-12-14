import { CommonModule } from '@angular/common';
import { Component, inject, OnInit, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { RetirementRecord } from '@shared';
import { ApiService } from '../core/services/api.service';
import { StellarWalletService } from '../core/services/stellar-wallet.service';
import { CreditStore } from '../core/store/credit.store';

@Component({
  selector: 'app-certificates-list',
  standalone: true,
  imports: [CommonModule, RouterLink],
  template: `
    <main class="certificates-list">
      <div class="certificates-list__header">
        <h1>Retirement Certificates</h1>
        <a class="btn btn-primary" routerLink="/retire">Retire Credits</a>
      </div>

      @if (loading()) {
        <p class="status" role="status">Loading certificates…</p>
      } @else if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      } @else if (!wallet.publicKey()) {
        <p class="status">Connect your wallet to view your retirement certificates.</p>
        <a class="btn btn-outline" routerLink="/connect-wallet">Connect Wallet</a>
      } @else if (retirements().length === 0) {
        <p class="status">No retirement certificates yet.</p>
      } @else {
        <table class="certificates-table" aria-label="Retirement certificates">
          <thead>
            <tr>
              <th scope="col">Certificate ID</th>
              <th scope="col">Credit ID</th>
              <th scope="col">Tonnes Retired</th>
              <th scope="col">Reason</th>
              <th scope="col">Retired At</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            @for (cert of retirements(); track cert.id) {
              <tr>
                <td class="mono">{{ cert.id }}</td>
                <td class="mono">{{ cert.credit_id }}</td>
                <td>{{ formatTonnes(cert.tonnes_retired) }}</td>
                <td>{{ cert.reason }}</td>
                <td>{{ cert.retired_at * 1000 | date: 'mediumDate' }}</td>
                <td>
                  <a class="link" [routerLink]="['/certificates', cert.id]">View Certificate</a>
                </td>
              </tr>
            }
          </tbody>
        </table>
      }
    </main>
  `,
  styles: [
    `
      .certificates-list {
        max-width: 960px;
        margin: 0 auto;
        padding: 2rem 1rem;
      }
      .certificates-list__header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 1rem;
        margin-bottom: 1.5rem;
        flex-wrap: wrap;
      }
      h1 {
        margin: 0;
      }
      .status {
        color: #555;
        margin-bottom: 1rem;
      }
      .error {
        color: #c62828;
      }
      .certificates-table {
        width: 100%;
        border-collapse: collapse;
      }
      th,
      td {
        text-align: left;
        padding: 0.75rem 0.5rem;
        border-bottom: 1px solid #e0e0e0;
      }
      th {
        font-weight: 600;
        color: #333;
      }
      .mono {
        font-family: monospace;
        font-size: 0.85rem;
      }
      .link {
        color: #2e7d32;
        font-weight: 500;
        text-decoration: none;
      }
      .link:hover {
        text-decoration: underline;
      }
      .btn {
        display: inline-block;
        padding: 0.5rem 1.25rem;
        border-radius: 6px;
        text-decoration: none;
        font-size: 0.9rem;
        font-weight: 500;
      }
      .btn-primary {
        background: #2e7d32;
        color: #fff;
      }
      .btn-outline {
        border: 1px solid #ccc;
        color: #333;
      }
    `,
  ],
})
export class CertificatesListComponent implements OnInit {
  protected readonly wallet = inject(StellarWalletService);
  private readonly store = inject(CreditStore);
  private readonly api = inject(ApiService);

  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly retirements = signal<RetirementRecord[]>([]);

  async ngOnInit(): Promise<void> {
    const publicKey = this.wallet.publicKey();
    if (!publicKey) return;

    this.loading.set(true);
    this.error.set(null);
    try {
      await this.store.loadByOwner(publicKey);
      const retiredCredits = this.store.retiredCredits();
      if (retiredCredits.length === 0) {
        this.retirements.set([]);
        return;
      }
      const records = await Promise.all(
        retiredCredits.map((c) => firstValueFrom(this.api.getRetirement(c.id)).catch(() => null)),
      );
      this.retirements.set(records.filter((r): r is RetirementRecord => r !== null));
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Failed to load certificates.');
    } finally {
      this.loading.set(false);
    }
  }

  formatTonnes(raw: string): string {
    return (
      (Number(BigInt(raw)) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 4 }) +
      ' t'
    );
  }
}
