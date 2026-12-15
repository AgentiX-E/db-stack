/**
 * IT-333 — the security residuals: the construction-time work factor and the
 * severity ordering's unknown arm.
 *
 * `KeyManager` must state both the ceiling it refused and the value it received,
 * and must accept the ceiling itself as a legal configuration. `AuditLogManager`
 * sorts an event whose severity is outside the typed set at weight -1, ahead of
 * `debug` (0): the default arm is the forward-compatible bucket for a severity
 * this version does not know yet.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { KeyManager, MAX_DERIVATION_ITERATIONS, MAX_SALT_BYTES, MIN_SALT_BYTES } from '../impl/KeyManager.js';
import { AuditLogManager } from '../impl/AuditLogManager.js';
import type { AuditCategory, AuditEvent, AuditSeverity } from '../interfaces/IAuditLogger.js';

type AuditEventDraft = Omit<AuditEvent, 'id' | 'seq' | 'timestamp' | 'hash' | 'prevHash'>;

function draft(severity: AuditSeverity): AuditEventDraft {
  return {
    category: 'data_access' as AuditCategory,
    severity,
    action: 'SELECT',
    message: 'Query executed',
    actor: { id: 'user-1', ip: '127.0.0.1', sessionId: 'sess-1' },
    resource: { type: 'table', id: 'users', path: '/db/public/users' },
    success: true,
  };
}

describe('IT-333 — security residuals', () => {
  it('names the salt length it received', () => {
    const short = Buffer.alloc(MIN_SALT_BYTES - 1);
    expect(() => new KeyManager({ masterSecret: 'it333', salt: short, iterations: 1_000 })).toThrow(
      `KeyManager: salt must be ${MIN_SALT_BYTES}–${MAX_SALT_BYTES} bytes (got ${MIN_SALT_BYTES - 1})`,
    );
  });

  it('accepts the derivation ceiling and names both bounds when refusing one above it', () => {
    expect(() => new KeyManager({ masterSecret: 'it333', iterations: MAX_DERIVATION_ITERATIONS })).not.toThrow();
    expect(() => new KeyManager({ masterSecret: 'it333', iterations: MAX_DERIVATION_ITERATIONS + 1 })).toThrow(
      `KeyManager: iterations must not exceed MAX_DERIVATION_ITERATIONS ` +
        `(${MAX_DERIVATION_ITERATIONS}) (got ${MAX_DERIVATION_ITERATIONS + 1})`,
    );
  });

  it('orders an unknown severity as the lightest weight, ahead of debug', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'it333-sec-'));
    const logger = new AuditLogManager({ logFilePath: join(dir, 'audit.jsonl'), autoStart: false });
    try {
      const debug = await logger.log(draft('debug'));
      const unknown = await logger.log(draft('mystery' as AuditSeverity));

      const sorted = await logger.query({ sortBy: 'severity', sortDir: 'asc' });
      expect(sorted.map((event) => event.seq)).toEqual([unknown.seq, debug.seq]);
    } finally {
      logger.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
