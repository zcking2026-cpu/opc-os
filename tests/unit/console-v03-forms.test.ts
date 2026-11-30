import { describe, expect, it } from 'vitest';
import { formatMicroUsdString } from '../../apps/console/src/api.js';
import {
  formatBpsPercent,
  parseOptionalUuidInput,
  parseRequiredMicroUsdInput,
  parseSha256HexInput,
  splitCsvInput,
} from '../../apps/console/src/form-utils.js';

describe('Founder Console v0.3 form validation & exact formatting helpers', () => {
  it('validates required Micro-USD integer strings strictly', () => {
    expect(parseRequiredMicroUsdInput('0', 'Cost Cap')).toEqual({ ok: true, value: '0' });
    expect(parseRequiredMicroUsdInput('500000', 'Cost Cap')).toEqual({ ok: true, value: '500000' });

    expect(parseRequiredMicroUsdInput('', 'Cost Cap').ok).toBe(false);
    expect(parseRequiredMicroUsdInput('12.50', 'Cost Cap').ok).toBe(false);
    expect(parseRequiredMicroUsdInput('-100', 'Cost Cap').ok).toBe(false);
  });

  it('validates 64-character lowercase SHA-256 hex digests and optional UUIDs', () => {
    const validSha = 'a'.repeat(64);
    expect(parseSha256HexInput(validSha, 'baselineHash')).toEqual({ ok: true, value: validSha });
    expect(parseSha256HexInput('A'.repeat(64), 'baselineHash').ok).toBe(false);
    expect(parseSha256HexInput('deadbeef', 'baselineHash').ok).toBe(false);

    expect(parseOptionalUuidInput('', 'Memory ID')).toEqual({ ok: true });
    expect(
      parseOptionalUuidInput('11111111-2222-4333-8444-555555555555', 'Memory ID'),
    ).toEqual({
      ok: true,
      value: '11111111-2222-4333-8444-555555555555',
    });
    expect(parseOptionalUuidInput('not-a-uuid', 'Memory ID').ok).toBe(false);
  });

  it('formats basis points and micro-USD amounts using exact BigInt math', () => {
    expect(formatBpsPercent('10000')).toBe('100.00%');
    expect(formatBpsPercent('9450')).toBe('94.50%');
    expect(formatBpsPercent('-5000')).toBe('-50.00%');
    expect(formatBpsPercent(0)).toBe('0.00%');

    expect(formatMicroUsdString('1250000')).toBe('$1.250000');
    expect(formatMicroUsdString('-250000')).toBe('-$0.250000');
  });

  it('splits CSV touched paths cleanly', () => {
    expect(splitCsvInput(' tools/a.py , skills/b.py ,, ')).toEqual(['tools/a.py', 'skills/b.py']);
  });
});
