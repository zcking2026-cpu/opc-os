import { describe, expect, it } from 'vitest';
import {
  formatBpsPercent,
  formatMinorUnitAmount,
  parseCurrencyCodeInput,
  parseCurrencyExponentInput,
  parseJsonTraceCallsInput,
  parseNonNegativeBigIntInput,
  parseOptionalNonNegSafeIntInput,
  parseOptionalSignedMinorUnitInput,
  parseOptionalUuidInput,
  parsePositiveSafeIntInput,
  parseSha256HexInput,
  parseSignedMinorUnitInput,
  parseSilencePrioritiesInput,
  parseStrictIsoWithTzInput,
  splitCsvInput,
} from '../../apps/console/src/form-utils.js';

describe('Founder Console v1.0 form validation & exact BigInt formatting helpers', () => {
  it('validates signed 64-bit minor-unit integer strings strictly', () => {
    expect(parseSignedMinorUnitInput('0', 'Amount')).toEqual({ ok: true, value: '0' });
    expect(parseSignedMinorUnitInput('125000', 'Amount')).toEqual({ ok: true, value: '125000' });
    expect(parseSignedMinorUnitInput('-4500', 'Amount')).toEqual({ ok: true, value: '-4500' });
    expect(parseSignedMinorUnitInput('9223372036854775807', 'Amount')).toEqual({
      ok: true,
      value: '9223372036854775807',
    });
    expect(parseSignedMinorUnitInput('-9223372036854775808', 'Amount')).toEqual({
      ok: true,
      value: '-9223372036854775808',
    });

    expect(parseSignedMinorUnitInput('', 'Amount').ok).toBe(false);
    expect(parseSignedMinorUnitInput('12.34', 'Amount').ok).toBe(false);
    expect(parseSignedMinorUnitInput('+100', 'Amount').ok).toBe(false);
    expect(parseSignedMinorUnitInput('1e4', 'Amount').ok).toBe(false);
    expect(parseSignedMinorUnitInput('9223372036854775808', 'Amount').ok).toBe(false);
    expect(parseSignedMinorUnitInput('-9223372036854775809', 'Amount').ok).toBe(false);

    expect(parseOptionalSignedMinorUnitInput('', 'Shared Cost')).toEqual({ ok: true });
    expect(parseOptionalSignedMinorUnitInput('-250', 'Shared Cost')).toEqual({
      ok: true,
      value: '-250',
    });
    expect(parseOptionalSignedMinorUnitInput('12.5', 'Shared Cost').ok).toBe(false);
  });

  it('validates ISO currency codes and exponents (0..9) strictly', () => {
    expect(parseCurrencyCodeInput('USD')).toEqual({ ok: true, value: 'USD' });
    expect(parseCurrencyCodeInput('EUR')).toEqual({ ok: true, value: 'EUR' });
    expect(parseCurrencyCodeInput('usd').ok).toBe(false);
    expect(parseCurrencyCodeInput('US').ok).toBe(false);
    expect(parseCurrencyCodeInput('USDD').ok).toBe(false);
    expect(parseCurrencyCodeInput('').ok).toBe(false);

    expect(parseCurrencyExponentInput('0')).toEqual({ ok: true, value: 0 });
    expect(parseCurrencyExponentInput('2')).toEqual({ ok: true, value: 2 });
    expect(parseCurrencyExponentInput('6')).toEqual({ ok: true, value: 6 });
    expect(parseCurrencyExponentInput('9')).toEqual({ ok: true, value: 9 });
    expect(parseCurrencyExponentInput('-1').ok).toBe(false);
    expect(parseCurrencyExponentInput('10').ok).toBe(false);
    expect(parseCurrencyExponentInput('2.5').ok).toBe(false);
  });

  it('formats minor-unit BigInt totals accurately without float rounding', () => {
    expect(formatMinorUnitAmount('123456', 'USD', 2)).toBe('USD 1234.56');
    expect(formatMinorUnitAmount('-5000', 'EUR', 2)).toBe('-EUR 50.00');
    expect(formatMinorUnitAmount('500', 'JPY', 0)).toBe('JPY 500');
    expect(formatMinorUnitAmount('900719925474099301', 'USD', 2)).toBe('USD 9007199254740993.01');
  });

  it('enforces strict ISO-8601 timestamps with timezone', () => {
    expect(parseStrictIsoWithTzInput('2026-12-01T10:00:00Z', 'validFromIso')).toEqual({
      ok: true,
      value: '2026-12-01T10:00:00.000Z',
    });
    expect(parseStrictIsoWithTzInput('2026-12-01T10:00:00+02:00', 'validFromIso')).toEqual({
      ok: true,
      value: '2026-12-01T08:00:00.000Z',
    });
    expect(parseStrictIsoWithTzInput('2026-12-01T10:00:00', 'validFromIso').ok).toBe(false);
    expect(parseStrictIsoWithTzInput('2026-02-30T10:00:00Z', 'validFromIso').ok).toBe(false);
    expect(parseStrictIsoWithTzInput('', 'validFromIso').ok).toBe(false);
  });

  it('enforces P0 critical-alert silence immunity and parses replay fixture JSON safely', () => {
    expect(parseSilencePrioritiesInput(['P3', 'P2'])).toEqual({
      ok: true,
      value: ['P2', 'P3'],
    });
    expect(parseSilencePrioritiesInput(['P0']).ok).toBe(false);
    expect(parseSilencePrioritiesInput(['P0', 'P3']).ok).toBe(false);
    expect(parseSilencePrioritiesInput(['P9']).ok).toBe(false);

    expect(parseJsonTraceCallsInput('', 'Expected Calls')).toEqual({ ok: true });
    expect(
      parseJsonTraceCallsInput(
        JSON.stringify([
          {
            tick: 1,
            key: 'k1',
            operation: 'CreateTask',
            target: 'company-1',
            requestHash: 'a'.repeat(64),
            outcome: 'OBSERVED',
          },
        ]),
        'Expected Calls',
      ).ok,
    ).toBe(true);
    expect(parseJsonTraceCallsInput('{not: "array"}', 'Expected Calls').ok).toBe(false);
    expect(parseJsonTraceCallsInput('not-json', 'Expected Calls').ok).toBe(false);
  });

  it('validates int64 weights, positive/non-neg safe ints, optional UUIDs, SHA-256 digests, CSVs, and bps percents', () => {
    expect(parseNonNegativeBigIntInput('0', 'Weight')).toEqual({ ok: true, value: '0' });
    expect(parseNonNegativeBigIntInput('9223372036854775807', 'Weight')).toEqual({
      ok: true,
      value: '9223372036854775807',
    });
    expect(parseNonNegativeBigIntInput('-1', 'Weight').ok).toBe(false);
    expect(parseNonNegativeBigIntInput('+1', 'Weight').ok).toBe(false);
    expect(parseNonNegativeBigIntInput('1.5', 'Weight').ok).toBe(false);
    expect(parseNonNegativeBigIntInput('9223372036854775808', 'Weight').ok).toBe(false);

    expect(parsePositiveSafeIntInput(' 42 ', 'Version')).toEqual({ ok: true, value: 42 });
    expect(parsePositiveSafeIntInput('0', 'Version').ok).toBe(false);
    expect(parsePositiveSafeIntInput('-1', 'Version').ok).toBe(false);
    expect(parsePositiveSafeIntInput('1.2', 'Version').ok).toBe(false);
    expect(parsePositiveSafeIntInput('9007199254740992', 'Version').ok).toBe(false);

    expect(parseOptionalNonNegSafeIntInput('', 'Minutes')).toEqual({ ok: true, value: 0 });
    expect(parseOptionalNonNegSafeIntInput(' 15 ', 'Minutes')).toEqual({ ok: true, value: 15 });
    expect(parseOptionalNonNegSafeIntInput('-5', 'Minutes').ok).toBe(false);
    expect(parseOptionalNonNegSafeIntInput('1.5', 'Minutes').ok).toBe(false);
    expect(parseOptionalNonNegSafeIntInput('9007199254740992', 'Minutes').ok).toBe(false);

    expect(parseOptionalUuidInput('', 'Order ID')).toEqual({ ok: true });
    expect(
      parseOptionalUuidInput('  11111111-2222-3333-4444-555555555555  ', 'Order ID'),
    ).toEqual({
      ok: true,
      value: '11111111-2222-3333-4444-555555555555',
    });
    expect(parseOptionalUuidInput('not-a-uuid', 'Order ID').ok).toBe(false);

    const validDigest = 'a'.repeat(64);
    expect(parseSha256HexInput(` ${validDigest} `, 'Hash')).toEqual({
      ok: true,
      value: validDigest,
    });
    expect(parseSha256HexInput('A'.repeat(64), 'Hash').ok).toBe(false);
    expect(parseSha256HexInput('a'.repeat(63), 'Hash').ok).toBe(false);

    expect(splitCsvInput(' part-1 , , part-2 ,part-3 ')).toEqual([
      'part-1',
      'part-2',
      'part-3',
    ]);
    expect(splitCsvInput('   ')).toEqual([]);

    expect(formatBpsPercent('10000')).toBe('100.00%');
    expect(formatBpsPercent('-250')).toBe('-2.50%');
    expect(formatBpsPercent('5')).toBe('0.05%');
    expect(formatBpsPercent(1234)).toBe('12.34%');
  });
});
