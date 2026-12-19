/**
 * IT-375 — the retention derivation's refusals and the verifier's stream error.
 *
 * `retentionWindows.ts` arrived at 83.82 % targeted mutation (57 killed, 11 live)
 * and `BackupVerifier.ts` at 98.33 % (51 killed, 8 timeouts, 1 live). The
 * retention survivors were all strings: every refusal names the numbers it read
 * and the consequence an operator is avoiding, and no case pinned more than the
 * rule id. Two more were conditional spreads whose absent fields `toEqual` did
 * not distinguish from fields carrying `undefined`. The verifier survivor was
 * the stream mismatch sentence, whose expected and computed halves were asserted
 * only as a prefix.
 */

import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { BackupVerifier } from '../impl/BackupVerifier.js';
import { RetentionWindowError, deriveRetentionWindows, type RetentionWindowInput } from '../impl/retentionWindows.js';

function refusalOf(input: RetentionWindowInput): RetentionWindowError {
  try {
    deriveRetentionWindows(input);
  } catch (err) {
    if (err instanceof RetentionWindowError) return err;
    throw err;
  }
  throw new Error('deriveRetentionWindows accepted an illegal window');
}

describe('IT-375 — every retention refusal names its numbers and its consequence', () => {
  it('names the class so a caller can branch without importing the module', () => {
    const error = refusalOf({ keepRecentMs: 0 });
    expect(error.name).toBe('RetentionWindowError');
    expect(error).toBeInstanceOf(Error);
  });

  it('explains a non-positive keepRecent with both clauses', () => {
    const error = refusalOf({ keepRecentMs: 0 });
    expect(error.rule).toBe('keep-recent-not-positive');
    expect(error.message).toBe(
      'keepRecent must be a positive duration, got 0 ms — ' +
        'a window of nothing keeps nothing, and retention would delete every backup it has',
    );
  });

  it('explains a non-positive snapshot interval', () => {
    const error = refusalOf({ keepRecentMs: 10, snapshotIntervalMs: 0 });
    expect(error.rule).toBe('snapshot-interval-not-positive');
    expect(error.message).toBe('snapshotInterval must be a positive duration, got 0 ms');
  });

  it('explains an interval longer than the window with the failure it allows', () => {
    const error = refusalOf({ keepRecentMs: 10, snapshotIntervalMs: 100 });
    expect(error.rule).toBe('snapshot-interval-exceeds-keep-recent');
    expect(error.message).toBe(
      'snapshotInterval 100 ms is longer than keepRecent 10 ms: ' +
        'the window can expire between two snapshots, so a retention pass may delete the only ' +
        'restore there is',
    );
  });

  it('explains a non-positive log horizon with what the engine may answer instead', () => {
    const error = refusalOf({ keepRecentMs: 10, logHorizonMs: 0 });
    expect(error.rule).toBe('log-horizon-not-positive');
    expect(error.message).toBe(
      'the engine reports a log horizon of 0 ms — a positive number, or null when it keeps no log',
    );
  });

  it('explains a window longer than the log horizon', () => {
    const error = refusalOf({ keepRecentMs: 100, logHorizonMs: 50 });
    expect(error.rule).toBe('keep-recent-exceeds-log-horizon');
    expect(error.message).toBe(
      "keepRecent 100 ms is longer than the engine's log horizon 50 ms: " +
        'backups older than the horizon restore to their snapshot and cannot be replayed forward',
    );
  });

  it('omits the optional fields entirely rather than carrying them as undefined', () => {
    const bare = deriveRetentionWindows({ keepRecentMs: 100 });
    expect(Object.hasOwn(bare, 'snapshotIntervalMs')).toBe(false);
    expect(Object.hasOwn(bare, 'logHorizonMs')).toBe(false);
    expect(Object.keys(bare).sort()).toEqual(['keepRecentMs', 'replayWindowMs']);
  });

  it('includes the optional fields when the caller supplied them', () => {
    const full = deriveRetentionWindows({
      keepRecentMs: 100,
      snapshotIntervalMs: 50,
      logHorizonMs: 200,
    });
    expect(Object.hasOwn(full, 'snapshotIntervalMs')).toBe(true);
    expect(Object.hasOwn(full, 'logHorizonMs')).toBe(true);
    expect(full).toEqual({
      keepRecentMs: 100,
      snapshotIntervalMs: 50,
      logHorizonMs: 200,
      replayWindowMs: 100,
    });
  });
});

describe('IT-375 — the verifier stream names both checksums on a mismatch', () => {
  it('reports the expected and the computed digest in the error sentence', async () => {
    const verifier = new BackupVerifier();
    const payload = Buffer.from('streamed backup payload');
    const computed = crypto.createHash('sha256').update(payload).digest('hex');
    const expected = 'f'.repeat(64);

    const result = await verifier.verifyStream(
      (async function* () {
        yield payload.subarray(0, 8);
        yield payload.subarray(8);
      })(),
      { expectedChecksum: expected },
    );

    expect(result.valid).toBe(false);
    expect(result.computedChecksum).toBe(computed);
    expect(result.error).toBe(`Checksum mismatch in stream: expected ${expected}, got ${computed}`);
  });
});
