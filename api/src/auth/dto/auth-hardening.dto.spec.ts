import { validate } from 'class-validator';
import { CheckRevocationsDto } from './check-revocations.dto';
import { RefreshTokenDto } from './refresh-token.dto';
import { UnlockAccountDto } from './unlock-account.dto';

describe('auth hardening DTOs', () => {
  it('accepts a nonempty string refresh token and rejects malformed values', async () => {
    const valid = Object.assign(new RefreshTokenDto(), {
      refresh_token: 'token',
    });
    const invalid = Object.assign(new RefreshTokenDto(), { refresh_token: 12 });
    expect(await validate(valid)).toHaveLength(0);
    expect(await validate(invalid)).not.toHaveLength(0);
    expect(await validate(new RefreshTokenDto())).not.toHaveLength(0);
    expect(
      await validate(
        Object.assign(new RefreshTokenDto(), { refresh_token: '' }),
      ),
    ).not.toHaveLength(0);
    expect(
      await validate(
        Object.assign(new RefreshTokenDto(), { refresh_token: null }),
      ),
    ).not.toHaveLength(0);
  });

  it('requires revocation JTIs to be an array of strings', async () => {
    expect(
      await validate(
        Object.assign(new CheckRevocationsDto(), { jtis: ['a', 'b'] }),
      ),
    ).toHaveLength(0);
    expect(
      await validate(Object.assign(new CheckRevocationsDto(), { jtis: 'a' })),
    ).not.toHaveLength(0);
    expect(
      await validate(Object.assign(new CheckRevocationsDto(), { jtis: [1] })),
    ).not.toHaveLength(0);
    expect(await validate(new CheckRevocationsDto())).not.toHaveLength(0);
  });

  it('requires unlock account to be a nonempty string', async () => {
    expect(
      await validate(
        Object.assign(new UnlockAccountDto(), { account: 'GACCOUNT' }),
      ),
    ).toHaveLength(0);
    expect(
      await validate(Object.assign(new UnlockAccountDto(), { account: {} })),
    ).not.toHaveLength(0);
    expect(await validate(new UnlockAccountDto())).not.toHaveLength(0);
  });
});
