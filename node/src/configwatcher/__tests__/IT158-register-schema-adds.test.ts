/**
 * IT-158 — registerSchema adds fields to the existing schema.
 *
 * docs/configwatcher/api/config-watching.md:34: "registerSchema(schema) |
 * Adds fields. Registering a key twice replaces its definition."
 *
 * The implementation did `this.schema = { ...schema }`, replacing the whole
 * schema. A second call registering a new field silently dropped every field
 * registered before it, including required constraints — a config key that was
 * validated one moment was no longer known the next. A repeated *key* must
 * replace that key's definition; distinct keys must accumulate.
 */

import { describe, it, expect } from 'vitest';
import { ConfigWatcher } from '../impl/ConfigWatcher.js';

describe('IT-158: registerSchema adds fields', () => {
  it('keeps fields registered by an earlier call', () => {
    const w = new ConfigWatcher();
    w.registerSchema({ 'pool.size': { type: 'integer', required: true } });
    w.registerSchema({ 'pool.timeoutMs': { type: 'integer' } });

    // pool.size is still registered: an invalid value must be rejected and a
    // required-but-absent key must still be reported by validateAll().
    expect(w.validateKey('pool.size', 'not-an-integer').valid).toBe(false);
    expect(w.validateKey('pool.timeoutMs', 5000).valid).toBe(true);
    expect(w.validateAll().errors.some((e) => e.key === 'pool.size')).toBe(true);
  });

  it('replaces the definition when the same key is registered twice', () => {
    const w = new ConfigWatcher();
    w.registerSchema({ k: { type: 'string' } });
    w.registerSchema({ k: { type: 'integer' } });

    expect(w.validateKey('k', 5).valid).toBe(true);
    expect(w.validateKey('k', 'now-a-string').valid).toBe(false);
  });
});
