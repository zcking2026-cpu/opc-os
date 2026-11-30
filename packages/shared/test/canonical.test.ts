import { describe, expect, it } from 'vitest';
import { canonicalizeJson, computeCommandDigest } from '../src/canonical.js';
import { OpcError } from '../src/errors.js';

describe('RFC 8785 canonical JSON and command digest', () => {
  it('sorts object keys by UTF-16 code units and normalizes -0 to 0', () => {
    const a = canonicalizeJson({ b: 1, a: -0, nested: { z: true, a: [2, 1] } });
    const b = canonicalizeJson({ nested: { a: [2, 1], z: true }, a: 0, b: 1 });
    expect(a).toBe('{"a":0,"b":1,"nested":{"a":[2,1],"z":true}}');
    expect(a).toBe(b);

    // RFC 8785 Section 3.2.3: '\uD83D\uDE00' (0xD83D) sorts before '\uE000' (0xE000) in UTF-16 code units
    const utf16Ordered = canonicalizeJson({ '\uE000': 2, '\uD83D\uDE00': 1 });
    expect(utf16Ordered).toBe('{"😀":1,"\uE000":2}');
  });

  it('rejects NaN, Infinity, unsafe integers, and lone UTF-16 surrogates', () => {
    expect(() => canonicalizeJson({ x: Number.NaN })).toThrow(OpcError);
    expect(() => canonicalizeJson({ x: Number.POSITIVE_INFINITY })).toThrow(OpcError);
    expect(() => canonicalizeJson({ x: Number.NEGATIVE_INFINITY })).toThrow(OpcError);
    expect(() => canonicalizeJson({ x: Number.MAX_SAFE_INTEGER + 1 })).toThrow(OpcError);
    expect(() => canonicalizeJson({ x: Number.MIN_SAFE_INTEGER - 1 })).toThrow(OpcError);
    expect(() => canonicalizeJson({ s: '\uD800' })).toThrow(OpcError);
    expect(() => canonicalizeJson({ s: '\uDC00' })).toThrow(OpcError);
    expect(() => canonicalizeJson({ ['\uD800']: 1 })).toThrow(OpcError);
  });

  it('rejects BigInt, undefined, function, symbol, and non-plain objects', () => {
    expect(() => canonicalizeJson({ amt: 10n })).toThrow(OpcError);
    expect(() => canonicalizeJson(undefined)).toThrow(OpcError);
    expect(() => canonicalizeJson({ a: undefined })).toThrow(OpcError);
    expect(() => canonicalizeJson([undefined])).toThrow(OpcError);
    expect(() => canonicalizeJson({ fn: () => 1 })).toThrow(OpcError);
    expect(() => canonicalizeJson({ sym: Symbol('x') })).toThrow(OpcError);
    expect(() => canonicalizeJson({ d: new Date('2026-01-01T00:00:00Z') })).toThrow(OpcError);
  });

  it('rejects sparse arrays with VALIDATION_ERROR instead of emitting invalid JSON', () => {
    const assertValidationError = (input: unknown): void => {
      let caught: unknown;
      try {
        canonicalizeJson(input);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OpcError);
      expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
    };

    // eslint-disable-next-line no-sparse-arrays
    const sparseArray = [1, , 3];
    assertValidationError(sparseArray);
    assertValidationError(new Array<unknown>(2));
    assertValidationError({ items: sparseArray });
  });

  it('enforces maximum recursion depth of 64', () => {
    let valid: unknown = 'leaf';
    for (let i = 0; i < 64; i++) {
      valid = { n: valid };
    }
    expect(() => canonicalizeJson(valid)).not.toThrow();

    const tooDeep = { n: valid };
    expect(() => canonicalizeJson(tooDeep)).toThrow(OpcError);
  });

  it('produces stable 64-hex SHA-256 command digest sensitive to operation, companyId, principalId, and payload', () => {
    const d1 = computeCommandDigest({
      operation: 'CreateTask',
      companyId: '00000000-0000-4000-8000-000000000001',
      principalId: '00000000-0000-4000-8000-000000000002',
      payload: { b: 2, a: 1 },
    });
    const d2 = computeCommandDigest({
      operation: 'CreateTask',
      companyId: '00000000-0000-4000-8000-000000000001',
      principalId: '00000000-0000-4000-8000-000000000002',
      payload: { a: 1, b: 2 },
    });
    const d3 = computeCommandDigest({
      operation: 'TransitionTask',
      companyId: '00000000-0000-4000-8000-000000000001',
      principalId: '00000000-0000-4000-8000-000000000002',
      payload: { a: 1, b: 2 },
    });
    const d4 = computeCommandDigest({
      operation: 'CreateTask',
      companyId: '00000000-0000-4000-8000-000000000099',
      principalId: '00000000-0000-4000-8000-000000000002',
      payload: { a: 1, b: 2 },
    });
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
    expect(d1).not.toBe(d4);
  });
});
