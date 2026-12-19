export interface JwtPayload {
  exp?: number;
  role?: string;
  [key: string]: unknown;
}

/**
 * Decodes the payload segment of a JWT, normalizing base64url (`-`, `_`,
 * omitted `=` padding) to standard base64 before calling `atob()`.
 * Returns `null` if the token is malformed or cannot be parsed as JSON.
 */
export function decodeJwtPayload(token: string): JwtPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    return JSON.parse(atob(padded)) as JwtPayload;
  } catch {
    return null;
  }
}

/**
 * Returns `true` when the JWT carries a numeric `exp` claim that is in the past.
 */
export function isJwtExpired(token: string): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') {
    return false;
  }
  return payload.exp * 1000 <= Date.now();
}
