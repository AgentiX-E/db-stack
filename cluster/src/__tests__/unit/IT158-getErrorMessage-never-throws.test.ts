/**
 * IT-158 — getErrorMessage never throws, even for values JSON cannot encode.
 *
 * consensus/helpers/errorUtils.ts:12: "Never throws — always returns a string."
 *
 * For a thrown object with no `.message`, the helper falls back to
 * `JSON.stringify(err)`. Circular references and BigInt make stringify throw a
 * TypeError — so the error-reporting helper itself crashed, on exactly the
 * malformed values an observer path is most likely to receive.
 */

import { describe, it, expect } from 'vitest';
import { getErrorMessage } from '../../consensus/helpers/errorUtils.js';

describe('IT-158: getErrorMessage never throws', () => {
  it('returns fallback for a circular object with no message', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() => getErrorMessage(circular, 'fallback')).not.toThrow();
    expect(getErrorMessage(circular, 'fallback')).toBe('fallback');
  });

  it('returns fallback for an object holding a BigInt', () => {
    expect(() => getErrorMessage({ n: BigInt(1) }, 'fallback')).not.toThrow();
    expect(getErrorMessage({ n: BigInt(1) }, 'fallback')).toBe('fallback');
  });

  it('still stringifies an ordinary object', () => {
    expect(getErrorMessage({ code: 7 })).toBe(JSON.stringify({ code: 7 }));
  });
});
