/**
 * IT-157 — The salt bounds are refused at construction, not deferred to unwrap.
 *
 * docs/security/api/production.md:50 publishes MIN_SALT_BYTES / MAX_SALT_BYTES
 * (16 / 64) and says "Both ends are refused". The KeyManager JSDoc promises to
 * "Refuse a configuration that cannot produce the key it promises, at
 * construction". The constructor checks masterSecret, keyLength and iterations
 * but skipped salt: a manager built with an 8-byte salt minted wrapped keys that
 * its own unwrapKey() refused — a key that cannot be recovered once written.
 */

import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { KeyManager, MIN_SALT_BYTES, MAX_SALT_BYTES } from '../impl/KeyManager.js';

describe('IT-157: constructor refuses an out-of-range salt', () => {
  it('rejects a salt shorter than MIN_SALT_BYTES at construction', () => {
    expect(
      () =>
        new KeyManager({
          masterSecret: 'it157-secret',
          salt: crypto.randomBytes(MIN_SALT_BYTES - 1),
          iterations: 1000,
        }),
    ).toThrow(/salt/);
  });

  it('rejects a salt longer than MAX_SALT_BYTES at construction', () => {
    expect(
      () =>
        new KeyManager({
          masterSecret: 'it157-secret',
          salt: crypto.randomBytes(MAX_SALT_BYTES + 1),
          iterations: 1000,
        }),
    ).toThrow(/salt/);
  });

  it('keeps salts at both legal bounds constructible', () => {
    expect(
      () => new KeyManager({ masterSecret: 'it157-secret', salt: crypto.randomBytes(MIN_SALT_BYTES) }),
    ).not.toThrow();
    expect(
      () => new KeyManager({ masterSecret: 'it157-secret', salt: crypto.randomBytes(MAX_SALT_BYTES) }),
    ).not.toThrow();
  });

  it('a legal salt produces a wrapped key the same manager can unwrap', async () => {
    const km = new KeyManager({ masterSecret: 'it157-secret', salt: crypto.randomBytes(16), iterations: 1000 });
    const wrapped = await km.generateKey();
    await expect(km.unwrapKey(wrapped)).resolves.toBeDefined();
  });
});
