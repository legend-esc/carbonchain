import { Injectable, inject, signal, computed } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { StellarWalletService, WalletProvider } from './stellar-wallet.service';
import { ApiService } from './api.service';
import { decodeJwtPayload, isJwtExpired } from '../utils/jwt';
import { clearCache } from '../interceptors/conditional-request.interceptor';

export type AuthState = 'unauthenticated' | 'authenticating' | 'authenticated' | 'error';

const SESSION_KEY = 'cc_jwt';

function loadValidSessionToken(): string | null {
  if (typeof sessionStorage === 'undefined') return null;
  const token = sessionStorage.getItem(SESSION_KEY);
  if (!token) return null;
  if (isJwtExpired(token)) {
    sessionStorage.removeItem(SESSION_KEY);
    return null;
  }
  return token;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly wallet = inject(StellarWalletService);
  private readonly api = inject(ApiService);

  private readonly initialToken = loadValidSessionToken();
  private readonly _token = signal<string | null>(this.initialToken);
  private readonly _authState = signal<AuthState>(
    this.initialToken ? 'authenticated' : 'unauthenticated',
  );
  private readonly _authError = signal<string | null>(null);

  readonly token = this._token.asReadonly();
  readonly authState = this._authState.asReadonly();
  readonly authError = this._authError.asReadonly();
  readonly isAuthenticated = computed(() => this._authState() === 'authenticated');
  readonly isAdmin = computed(() => {
    const t = this._token();
    if (!t) return false;
    return decodeJwtPayload(t)?.role === 'admin';
  });

  /**
   * Full SEP-10 handshake:
   * 1. Connect the selected wallet provider (defaulting to Freighter) and obtain the public key.
   * 2. Request a challenge transaction from POST /auth/challenge.
   * 3. Present the challenge XDR to the active wallet for signing.
   * 4. Exchange the signed envelope for a JWT via POST /auth/verify.
   * 5. Persist the JWT in sessionStorage (not localStorage).
   */
  async connect(provider?: WalletProvider): Promise<void> {
    this._authState.set('authenticating');
    this._authError.set(null);

    try {
      // Step 1 — connect wallet and retrieve public key
      const publicKey = provider
        ? await this.wallet.connectWithProvider(provider)
        : await this.wallet.connect();

      // Step 2 — request SEP-10 challenge
      const { transaction, network_passphrase } = await firstValueFrom(
        this.api.getChallenge(publicKey),
      );

      // Step 3 — sign challenge with Freighter
      const signedXdr = await this.wallet.signTransaction(transaction, network_passphrase);

      // Step 4 — exchange signed XDR for JWT
      const { access_token } = await firstValueFrom(this.api.getToken(signedXdr));

      // Step 5 — persist JWT in sessionStorage
      sessionStorage.setItem(SESSION_KEY, access_token);
      this._token.set(access_token);
      this._authState.set('authenticated');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Authentication failed.';
      this._authError.set(msg);
      this._authState.set('error');
      throw err;
    }
  }

  /**
   * Alias for connect() — kept for backward compatibility with existing templates
   * that call `auth.login()`.
   */
  async login(provider?: WalletProvider): Promise<void> {
    return this.connect(provider);
  }

  /** Clears session storage, resets all auth state, and disconnects the wallet. */
  disconnect(): void {
    sessionStorage.removeItem(SESSION_KEY);
    clearCache();
    this._token.set(null);
    this._authState.set('unauthenticated');
    this._authError.set(null);
    this.wallet.disconnect();
  }

  /**
   * Alias for disconnect() — kept for backward compatibility with existing templates
   * that call `auth.logout()`.
   */
  logout(): void {
    this.disconnect();
  }

  /** Called by AuthInterceptor when a 401 is received mid-session. */
  clearSession(): void {
    sessionStorage.removeItem(SESSION_KEY);
    clearCache();
    this._token.set(null);
    this._authState.set('unauthenticated');
    this._authError.set(null);
  }
}
