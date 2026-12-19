import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { decodeJwtPayload } from '../utils/jwt';

export const adminGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);

  if (!auth.isAuthenticated()) {
    return router.createUrlTree(['/connect-wallet']);
  }

  const token = auth.token();
  if (token) {
    const payload = decodeJwtPayload(token);
    if (payload?.role === 'admin') return true;
  }

  return router.createUrlTree(['/dashboard']);
};
