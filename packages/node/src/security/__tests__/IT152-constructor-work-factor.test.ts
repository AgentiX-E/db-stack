/**
 * IT-152 — The work factor is refused at construction, not deferred to the
 * first derivation.
 *
 * docs/security/api/production.md states that `iterations` must be at most
 * `MAX_DERIVATION_ITERATIONS`, and that "a configuration that asks for more is
 * a denial of service against itself; the constructor refuses it rather than
 * deriving for a minute". The unwrapper enforced the ceiling, but the
 * constructor accepted a multi-million iteration count and left the process to
 * discover the cost on the first `generateKey()` — a self-inflicted denial of
 * service that a config check could have refused up front.
 */

import { describe, it, expect } from 'vitest';
import { KeyManager, MAX_DERIVATION_ITERATIONS } from '../impl/KeyManager.js';

describe('IT-152: constructor refuses an out-of-range work factor', () => {
  it('rejects iterations above MAX_DERIVATION_ITERATIONS at construction', () => {
    expect(
      () =>
        new KeyManager({
          masterSecret: 'it152-secret',
          iterations: MAX_DERIVATION_ITERATIONS + 1,
        }),
    ).toThrow(/MAX_DERIVATION_ITERATIONS/);
  });

  it('keeps a legal work factor constructible', () => {
    expect(() => new KeyManager({ masterSecret: 'it152-secret', iterations: 1_000 })).not.toThrow();
  });

  it('still rejects a zero or fractional work factor at construction', () => {
    expect(() => new KeyManager({ masterSecret: 'it152-secret', iterations: 0 })).toThrow(/positive integer/);
    expect(() => new KeyManager({ masterSecret: 'it152-secret', iterations: 1.5 })).toThrow(/positive integer/);
  });
});
