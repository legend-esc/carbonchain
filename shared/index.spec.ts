/**
 * Unit tests for shared/index.ts — the single source of truth for
 * stroop/XLM conversions and tonne scaling used by api/ and frontend/.
 *
 * Included in the API's Jest roots, so `cd api && npm test` runs it.
 */
import {
  STROOPS_PER_XLM,
  TONNES_SCALE,
  stroopsToXlm,
  xlmToStroops,
  formatXlm,
} from './index';

describe('constants', () => {
  it('STROOPS_PER_XLM equals 10_000_000n (1 XLM = 10^7 stroops)', () => {
    expect(STROOPS_PER_XLM).toBe(10_000_000n);
  });

  it('TONNES_SCALE equals 1_000_000n (0.1 tonne resolution = 100_000 units)', () => {
    expect(TONNES_SCALE).toBe(1_000_000n);
    expect(TONNES_SCALE / 10n).toBe(100_000n);
  });
});

describe('stroopsToXlm', () => {
  it('converts whole XLM amounts', () => {
    expect(stroopsToXlm(0n)).toBe('0');
    expect(stroopsToXlm(10_000_000n)).toBe('1');
    expect(stroopsToXlm('20000000')).toBe('2');
    expect(stroopsToXlm(10_000_000)).toBe('1');
  });

  it('converts fractional amounts with trailing zeros stripped', () => {
    expect(stroopsToXlm(25_000_000n)).toBe('2.5');
    expect(stroopsToXlm(10_500_000n)).toBe('1.05');
    expect(stroopsToXlm(1n)).toBe('0.0000001');
    expect(stroopsToXlm(100n)).toBe('0.00001');
  });

  it('handles values beyond Number.MAX_SAFE_INTEGER', () => {
    expect(stroopsToXlm(123_456_789_012_345_678n)).toBe('12345678901.2345678');
  });

  it('throws RangeError on negative input', () => {
    expect(() => stroopsToXlm(-1n)).toThrow(RangeError);
  });
});

describe('xlmToStroops', () => {
  it('converts whole and fractional XLM amounts', () => {
    expect(xlmToStroops('0')).toBe(0n);
    expect(xlmToStroops('1')).toBe(10_000_000n);
    expect(xlmToStroops('2.5')).toBe(25_000_000n);
    expect(xlmToStroops(0.0000001)).toBe(1n);
  });

  it('truncates precision beyond 7 decimal places', () => {
    expect(xlmToStroops('1.00000019')).toBe(10_000_001n);
  });

  it('throws on negative and unparseable input', () => {
    expect(() => xlmToStroops('-1')).toThrow(RangeError);
    expect(() => xlmToStroops('not-a-number')).toThrow(TypeError);
  });
});

describe('formatXlm', () => {
  it('is an alias of stroopsToXlm', () => {
    expect(formatXlm).toBe(stroopsToXlm);
    expect(formatXlm(25_000_000n)).toBe('2.5');
  });
});

describe('round-trip', () => {
  it('xlmToStroops(stroopsToXlm(x)) === x', () => {
    for (const stroops of [0n, 1n, 100n, 10_000_000n, 25_000_000n, 999_999_999n]) {
      expect(xlmToStroops(stroopsToXlm(stroops))).toBe(stroops);
    }
  });
});
