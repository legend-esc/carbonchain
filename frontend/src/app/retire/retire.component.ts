import { Component, inject, signal, computed, OnInit, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  AbstractControl,
  ValidationErrors,
  ValidatorFn,
  FormsModule,
  ReactiveFormsModule,
  FormControl,
  Validators,
} from '@angular/forms';
import { Router, ActivatedRoute } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { CreditMetadata, CreditStatus } from '@shared';
import { AuthService } from '../core/services/auth.service';
import { StellarWalletService } from '../core/services/stellar-wallet.service';
import { ApiService } from '../core/services/api.service';
import { CreditStore } from '../core/store/credit.store';
import { ToastService } from '../core/services/toast.service';

import { TranslatePipe } from '../core/pipes/translate.pipe';
import { TranslationService } from '../core/services/translation.service';
import { RetireDraftStore, WizardStep } from './retire.store';
import { WalletError, normalizeWalletError } from '../core/services/wallet-errors';

/** Validates that a tonnes value is a positive multiple of 100,000. */
export function multipleOf100kValidator(): ValidatorFn {
  return (control: AbstractControl): ValidationErrors | null => {
    const v = Number(control.value);
    if (!Number.isFinite(v) || v <= 0 || v % 100_000 !== 0) {
      return { multipleOf100k: true };
    }
    return null;
  };
}

@Component({
  selector: 'app-retire',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule, TranslatePipe],
  template: `
    <div class="retire-wizard">
      <nav aria-label="Retirement wizard">
        <h1>{{ 'retire.title' | translate }}</h1>
        <ol class="wizard-steps">
          <li [class.active]="currentStep() === 1" [class.done]="currentStep() > 1">
            1. {{ stepLabel(1) }}
          </li>
          <li [class.active]="currentStep() === 2" [class.done]="currentStep() > 2">
            2. {{ stepLabel(2) }}
          </li>
          <li [class.active]="currentStep() === 3">3. {{ stepLabel(3) }}</li>
        </ol>
      </nav>

      <span class="sr-only" aria-live="polite" role="status">{{ stepAnnouncement() }}</span>

      @if (draftNotice()) {
        <div class="notice notice--warning" role="status">
          <span>{{ draftNotice() }}</span>
          <button type="button" class="btn-link" (click)="draftNotice.set(null)">Dismiss</button>
        </div>
      }

      @if (draftRestored()) {
        <div class="notice notice--info" role="status">
          <span>Your previous retirement draft was restored.</span>
          <button type="button" class="btn-link" (click)="discardDraft()">Discard draft</button>
        </div>
      }

      @if (wallet.networkMismatch()) {
        <div class="notice notice--error" role="alert">
          Your wallet is on a different network than {{ expectedNetwork }}. Please switch networks
          in Freighter before retiring.
        </div>
      }

      @if (signingError()) {
        <p class="error-banner" role="alert">{{ signingError() }}</p>
      }

      @if (statusMessage()) {
        <p class="status-banner" role="status">{{ statusMessage() }}</p>
      }

      @if (currentStep() === 1) {
        <section class="step-panel" aria-labelledby="wizard-title">
          <h2 id="wizard-title">{{ stepLabel(1) }}</h2>

          @if (store.isLoading()) {
            <p class="status">Loading your credits…</p>
          } @else {
            <table class="credit-table">
              <caption>
                Credit selection
              </caption>
              <thead>
                <tr>
                  <th>
                    <label class="select-all">
                      <input
                        type="checkbox"
                        [checked]="allSelected()"
                        [disabled]="activeCredits().length === 0"
                        (change)="toggleSelectAll()"
                        aria-label="Select all active credits"
                      />
                      Select all
                    </label>
                  </th>
                  <th>Vintage</th>
                  <th>Methodology</th>
                  <th>Amount</th>
                </tr>
              </thead>
              <tbody>
                @for (credit of activeCredits(); track credit.id) {
                  <tr>
                    <td>
                      <label>
                        <input
                          type="checkbox"
                          [checked]="isSelected(credit)"
                          (change)="toggleCredit(credit)"
                          [attr.aria-label]="'Select credit ' + credit.id"
                        />
                        <span class="mono">{{ credit.id }}</span>
                      </label>
                    </td>
                    <td>{{ credit.vintage_year }}</td>
                    <td>{{ credit.methodology }}</td>
                    <td>{{ formatTonnes(credit.tonnes) }}</td>
                  </tr>
                } @empty {
                  <tr>
                    <td colspan="4" class="status">
                      No active credits available to retire in your connected wallet.
                    </td>
                  </tr>
                }
              </tbody>
            </table>

            @if (activeCredits().length > 0) {
              <div class="selection-summary">
                Selected: <strong>{{ selectedCredits().length }}</strong> credit(s) —
                <strong>{{ formatTonnes(totalSelectedTonnes()) }}</strong>
              </div>
            }
          }

          <div class="step-actions">
            <button
              class="btn btn-primary"
              type="button"
              (click)="nextStep(2)"
              [disabled]="selectedCredits().length === 0"
            >
              Next
            </button>
          </div>
        </section>
      }

      @if (currentStep() === 2) {
        <section class="step-panel" aria-labelledby="wizard-title">
          <h2 id="wizard-title">{{ stepLabel(2) }}</h2>

          <div class="form-field">
            <label for="retire-reason">Retirement Reason</label>
            <textarea
              id="retire-reason"
              rows="3"
              [formControl]="reasonControl"
              placeholder="e.g. 2024 Scope 3 emissions offset"
              [attr.aria-invalid]="reasonControl.invalid && reasonControl.touched ? 'true' : null"
            ></textarea>
            @if (reasonControl.invalid && reasonControl.touched) {
              <span class="field-error" role="alert">A retirement reason is required.</span>
            }
          </div>

          <div class="step-actions">
            <button class="btn btn-outline" type="button" (click)="nextStep(1)">Back</button>
            <button
              class="btn btn-primary"
              type="button"
              (click)="nextStep(3)"
              [disabled]="reasonControl.invalid"
            >
              Next
            </button>
          </div>
        </section>
      }

      @if (currentStep() === 3) {
        <section class="step-panel" aria-labelledby="wizard-title">
          <h2 id="wizard-title">{{ stepLabel(3) }}</h2>

          <dl class="confirm-summary">
            <dt>Credits</dt>
            <dd>{{ selectedCredits().length }} credit(s)</dd>
            <dt>Total Tonnes</dt>
            <dd>{{ formatTonnes(totalSelectedTonnes()) }}</dd>
            <dt>Reason</dt>
            <dd>{{ reasonControl.value }}</dd>
          </dl>

          <div class="step-actions">
            <button class="btn btn-outline" type="button" (click)="nextStep(2)">Back</button>
            <button class="btn btn-outline" type="button" (click)="reset()">Reset</button>
            <button
              class="btn btn-primary"
              type="button"
              (click)="submit()"
              [disabled]="submitting() || !canSubmit()"
            >
              {{ submitting() ? 'Submitting…' : 'Retire Credits' }}
            </button>
          </div>
        </section>
      }
    </div>
  `,
  styles: [
    `
      .retire-wizard {
        max-width: 700px;
        margin: 0 auto;
        padding: 1.5rem 1rem;
      }
      h1 {
        margin-bottom: 1rem;
      }
      .wizard-steps {
        display: flex;
        gap: 1rem;
        list-style: none;
        padding: 0;
        margin: 0 0 1.5rem;
        font-size: 0.875rem;
        color: var(--text-muted, #666);
      }
      .wizard-steps li.active {
        font-weight: 700;
        color: var(--accent, #2e7d32);
      }
      .wizard-steps li.done {
        color: var(--text, #1a1a2e);
      }
      .step-panel {
        background: var(--surface, #f9f9f9);
        border: 1px solid var(--border, #ddd);
        border-radius: 8px;
        padding: 1.5rem;
      }
      .credit-table {
        width: 100%;
        border-collapse: collapse;
        margin-bottom: 1rem;
      }
      .credit-table th,
      .credit-table td {
        text-align: left;
        padding: 0.5rem;
        border-bottom: 1px solid var(--border, #e0e0e0);
      }
      .form-field {
        display: flex;
        flex-direction: column;
        gap: 0.4rem;
        margin-bottom: 1rem;
      }
      .form-field textarea {
        padding: 0.6rem;
        border: 1px solid var(--border, #ccc);
        border-radius: 6px;
        font-size: 0.95rem;
      }
      .confirm-summary {
        display: grid;
        grid-template-columns: max-content 1fr;
        gap: 0.4rem 1rem;
        margin-bottom: 1.25rem;
      }
      .confirm-summary dt {
        font-weight: 600;
      }
      .confirm-summary dd {
        margin: 0;
      }
      .step-actions {
        display: flex;
        gap: 0.75rem;
        justify-content: flex-end;
        margin-top: 1.25rem;
      }
      .notice {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 0.65rem 0.9rem;
        border-radius: 6px;
        margin-bottom: 1rem;
        font-size: 0.875rem;
      }
      .notice--info {
        background: #e3f2fd;
        color: #0d47a1;
      }
      .notice--warning {
        background: #fff3e0;
        color: #e65100;
      }
      .notice--error,
      .error-banner {
        background: #ffebee;
        color: #c62828;
        padding: 0.65rem 0.9rem;
        border-radius: 6px;
      }
      .field-error {
        color: #c62828;
        font-size: 0.8rem;
      }
      .btn {
        padding: 0.55rem 1.2rem;
        border-radius: 6px;
        cursor: pointer;
        font-weight: 600;
        border: 1px solid transparent;
      }
      .btn-primary {
        background: var(--accent, #4caf50);
        color: #fff;
      }
      .btn-primary:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }
      .btn-outline {
        background: transparent;
        border-color: var(--border, #ccc);
      }
      .btn-link {
        background: none;
        border: none;
        color: inherit;
        text-decoration: underline;
        cursor: pointer;
      }
      .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip: rect(0, 0, 0, 0);
        white-space: nowrap;
      }
    `,
  ],
})
export class RetireComponent implements OnInit {
  protected readonly auth = inject(AuthService);
  protected readonly wallet = inject(StellarWalletService);
  private readonly api = inject(ApiService);
  protected readonly store = inject(CreditStore);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute, { optional: true });
  protected readonly draftStore = inject(RetireDraftStore);
  private readonly i18n = inject(TranslationService);

  readonly currentStep = signal<WizardStep>(1);
  readonly selectedCredits = signal<CreditMetadata[]>([]);
  readonly submitting = signal(false);
  readonly signingError = signal<string | null>(null);
  readonly draftNotice = signal<string | null>(null);
  readonly draftRestored = signal(false);
  readonly statusMessage = signal<string | null>(null);

  readonly reasonControl = new FormControl<string>('', { validators: [Validators.required] });
  readonly tonnesControl = new FormControl<number | null>(null, {
    validators: [Validators.required, multipleOf100kValidator()],
  });

  readonly activeCredits = computed(() => {
    const owner = this.wallet.publicKey();
    return this.store
      .credits()
      .filter((c) => c.status === CreditStatus.Active && c.owner === owner);
  });

  readonly allSelected = computed(
    () =>
      this.activeCredits().length > 0 &&
      this.selectedCredits().length === this.activeCredits().length,
  );

  readonly totalSelectedTonnes = computed(() =>
    this.selectedCredits()
      .reduce((sum, c) => sum + BigInt(c.tonnes), 0n)
      .toString(),
  );

  readonly canSubmit = computed(() => this.wallet.isConnected() && !this.wallet.networkMismatch());

  get expectedNetwork(): string {
    return this.wallet.expectedNetwork();
  }

  get tonnesError(): boolean {
    const v = this.tonnes;
    return !v || v <= 0 || v % 100_000 !== 0;
  }

  private get tonnes(): number {
    return Number(this.selectedCredits()[0]?.tonnes ?? 1_000_000);
  }

  async ngOnInit(): Promise<void> {
    const pk = this.wallet.publicKey();
    if (pk && this.auth.isAuthenticated()) {
      await this.store.loadByOwner(pk);
    }
    this.restoreDraft();
    this.applyQueryParams();
  }

  private applyQueryParams(): void {
    const params = this.route?.snapshot?.queryParamMap;
    if (!params) return;

    const creditId = params.get('creditId');
    const tonnesParam = params.get('tonnes');

    if (creditId) {
      const match = this.activeCredits().find((c) => c.id === creditId);
      if (match) {
        this.selectedCredits.set([match]);
        this.tonnesControl.setValue(Number(match.tonnes));
      }
    }

    if (tonnesParam) {
      const parsed = Number(tonnesParam);
      if (Number.isFinite(parsed) && parsed > 0) {
        const microTonnes = parsed < 100_000 ? Math.round(parsed * 1_000_000) : parsed;
        this.tonnesControl.setValue(microTonnes);
        if (!creditId && this.selectedCredits().length === 0 && this.activeCredits().length > 0) {
          const exact = this.activeCredits().find((c) => Number(c.tonnes) === microTonnes);
          this.selectedCredits.set([exact ?? this.activeCredits()[0]]);
        }
      }
    }
  }

  stepLabel(step: WizardStep): string {
    switch (step) {
      case 1:
        return this.i18n.t('retire.step.selectCredits');
      case 2:
        return this.i18n.t('retire.step.reason');
      case 3:
        return this.i18n.t('retire.step.confirm');
      default:
        return '';
    }
  }

  stepAnnouncement(): string {
    const step = this.currentStep();
    const label = this.stepLabel(step);
    return step === 3
      ? 'Step 3 of 3, ' + label + '. Review and submit your retirement.'
      : 'Step ' + step + ' of 3, ' + label + '.';
  }

  isSelected(credit: CreditMetadata): boolean {
    return this.selectedCredits().some((c) => c.id === credit.id);
  }

  constructor() {
    effect(() => {
      const credits = this.selectedCredits();
      this.currentStep();
      if (credits.length === 0) return;
      this.persistDraft();
    });
    this.reasonControl.valueChanges.subscribe(() => this.persistDraft());
  }

  toggleCredit(credit: CreditMetadata): void {
    this.selectedCredits.update((list) => {
      const idx = list.findIndex((c) => c.id === credit.id);
      return idx >= 0 ? [...list.slice(0, idx), ...list.slice(idx + 1)] : [...list, credit];
    });
  }

  toggleSelectAll(): void {
    if (this.allSelected()) {
      this.selectedCredits.set([]);
    } else {
      this.selectedCredits.set([...this.activeCredits()]);
    }
  }

  async nextStep(step: WizardStep): Promise<void> {
    if (step === 2 && this.selectedCredits().length === 0) return;
    if (step === 3 && (this.selectedCredits().length === 0 || this.reasonControl.invalid)) return;
    this.currentStep.set(step);
  }

  private persistDraft(): void {
    const credits = this.selectedCredits();
    if (credits.length === 0) return;
    this.draftStore.save({
      step: this.currentStep(),
      credits,
      tonnes:
        credits.length === 1
          ? credits[0].tonnes
          : String(this.tonnesControl.value || this.totalSelectedTonnes()),
      reason: this.reasonControl.value ?? '',
    });
  }

  private restoreDraft(): void {
    const draft = this.draftStore.restore(this.activeCredits());
    if (!draft) {
      const reason = this.draftStore.notice();
      if (reason) {
        this.draftNotice.set(
          reason === 'expired'
            ? 'Your saved retirement draft expired and was cleared.'
            : 'Your saved retirement draft was out of date and was cleared.',
        );
      }
      return;
    }
    this.selectedCredits.set(this.draftStore.resolve(this.activeCredits()));
    this.reasonControl.setValue(draft.reason);
    this.tonnesControl.setValue(Number(draft.tonnes));
    this.currentStep.set(draft.step);
    this.draftRestored.set(true);
  }

  discardDraft(): void {
    this.draftStore.discard();
    this.draftNotice.set(null);
    this.draftRestored.set(false);
    this.reset();
  }

  async submit(): Promise<void> {
    const credits = this.selectedCredits();
    const reason = this.reasonControl.value;
    const pk = this.wallet.publicKey();

    if (credits.length === 0 || !pk) return;

    this.tonnesControl.setValue(Number(this.totalSelectedTonnes()));
    if (this.tonnesControl.invalid) {
      this.signingError.set('Total tonnes must be a positive multiple of 100,000.');
      this.currentStep.set(3);
      return;
    }

    this.submitting.set(true);
    this.signingError.set(null);
    this.statusMessage.set('Submitting your retirement...');

    try {
      const token = this.auth.token()!;

      if (credits.length === 1) {
        const credit = credits[0];

        const attemptRetire = async (): Promise<{ retirementId: string }> => {
          return await firstValueFrom(
            this.api.retireCredit(
              {
                buyerPublicKey: pk!,
                creditId: credit.id,
                tonnes: credit.tonnes,
                reason: reason ?? '',
              },
              token,
            ),
          );
        };

        let retirementId: string;
        try {
          retirementId = (await attemptRetire()).retirementId;
        } catch (err) {
          const walletError = normalizeWalletError(err);
          if (walletError.type === 'staleEnvelope') {
            // Retry once with a fresh envelope
            retirementId = (await attemptRetire()).retirementId;
          } else {
            throw err;
          }
        }
        this.store.loadOne(credit.id).catch(() => {});
        this.clearDraft();
        await this.router.navigate(['/certificates', retirementId]);
        return;
      }

      const { succeeded, failed } = await firstValueFrom(
        this.api.batchRetire(
          {
            buyerPublicKey: pk!,
            creditIds: credits.map((c) => c.id),
            tonnes: credits.map((c) => c.tonnes),
            reason: reason ?? '',
          },
          token,
        ),
      );

      for (const c of credits) {
        this.store.loadOne(c.id).catch(() => {});
      }

      if (failed.length > 0) {
        this.signingError.set(
          failed.length + ' credit(s) failed: ' + failed.map((f) => f.reason).join(', '),
        );
      }

      if (succeeded.length > 0) {
        this.toast.showSuccess(succeeded.length + ' credit(s) retired successfully');
        this.clearDraft();
        await this.router.navigate(['/certificates', succeeded[0]]);
      }
    } catch (err) {
      const walletError = normalizeWalletError(err);
      this.signingError.set(walletError.displayMessage);
      this.statusMessage.set(null);
      this.currentStep.set(3);
    } finally {
      this.submitting.set(false);
    }
  }

  private clearDraft(): void {
    this.draftStore.discard();
    this.draftRestored.set(false);
  }

  formatTonnes(raw: string): string {
    return (Number(raw) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 4 }) + ' t';
  }

  private reportWalletError(err: WalletError | unknown): void {
    const walletError = normalizeWalletError(err);
    this.signingError.set(walletError.displayMessage);
    this.statusMessage.set(null);
    this.currentStep.set(3);
  }

  reset(): void {
    this.currentStep.set(1);
    this.selectedCredits.set([]);
    this.reasonControl.reset('');
    this.signingError.set(null);
    this.statusMessage.set(null);
  }
}
