import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { ToastService } from '../services/toast.service';

/**
 * Redirects unauthenticated users to '/connect-wallet' with returnUrl and a toast message.
 * Authenticated users are allowed through.
 */
export const authGuard: CanActivateFn = (_route, state) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  const toast = inject(ToastService);

  if (auth.isAuthenticated()) {
    return true;
  }

  toast.show('Please connect your wallet to continue', 'info');
  return router.createUrlTree(['/connect-wallet'], {
    queryParams: { returnUrl: state?.url || '/dashboard' },
  });
};
