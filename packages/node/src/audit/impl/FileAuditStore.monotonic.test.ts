/**
 * FileAuditStore — monotonic-clock regression tests for time-based rotation.
 *
 * `shouldRotate()` measures the age of the active segment as
 * `Date.now() - currentCreatedAt`. That is a duration over a captured past
 * observation, and the host clock is not a duration source: an NTP correction
 * or a VM migration can step it backwards, leaving a negative age. The store
 * then never rotates by time, so the segment grows without a bound and the
 * expiry sweep that runs on rotation never gets a chance to execute.
 *
 * These cases drive a real on-disk store with a real epoch source through an
 * injected clock. No `Date.now` spy and no fake timers: the store itself has to
 * clamp the source, both where it stamps `currentCreatedAt` and where it reads
 * the age. The wall clock is read only once, to place the injected epoch in a
 * realistic domain that a raw `Date.now()` decision would misread.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';
import { FileAuditStore, type FileAuditStoreConfig } from './FileAuditStore.js';

const MAX_AGE_MS = 60_000;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'audit-monotonic-'));
});

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function makeStore(clock: MonotonicClock | undefined, maxAgeMs = MAX_AGE_MS): FileAuditStore {
  const config: FileAuditStoreConfig = {
    dataDir: dir,
    // Size rotation must stay out of the way: every case below is about age.
    maxFileSize: 50 * 1024 * 1024,
    maxAgeMs,
    // Expiry is a separate decision; disabling it keeps the segment count a
    // statement about rotation alone.
    retentionDays: 0,
    ...(clock ? { clock } : {}),
  };
  return new FileAuditStore(config);
}

function segments(): string[] {
  return readdirSync(dir).filter((f) => /\.ndjson(\.gz)?$/.test(f));
}

function textOf(name: string): string {
  const bytes = readFileSync(join(dir, name));
  return (name.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8');
}

const entry = (operation: string) => ({ operation, actor: 'user', resource: '/db', result: 'success' as const });

describe('FileAuditStore wall-clock rollback', () => {
  it('FA.1 still rotates after the source steps back past the pinned creation stamp', async () => {
    // T0 comes from the real clock so an unclamped `Date.now()` read at decision
    // time sees ~0 ms elapsed instead of an epoch-scale difference.
    const T0 = Date.now();
    const PEAK = T0 + MAX_AGE_MS + 1;
    let t = T0;
    const clock = createMonotonicClock(() => t);
    const store = makeStore(clock);
    try {
      // The first append claims a segment and pins currentCreatedAt in the
      // clamped domain at T0.
      await store.write(entry('BEFORE'));
      expect(segments()).toHaveLength(1);

      // Real time passes the rotation threshold and is really observed. Read
      // the clock directly rather than appending: an append at PEAK would
      // legitimately rotate and re-stamp the next segment, which is not the
      // rollback state under test.
      t = PEAK;
      expect(clock.now()).toBe(PEAK);

      // NTP correction / VM migration: the source is back before the stamp.
      t = T0 - 5_000;
      expect(clock.now()).toBe(PEAK);

      // The age is still past maxAgeMs in the clamped domain. Rotation must
      // fire here: a new segment is claimed and BEFORE is closed into the old
      // one. Under raw Date.now() the subtraction is ~0 ms and this line lands
      // in the first segment, so there is no evidence of a rotation.
      await store.write(entry('AFTER'));
      await store.close();

      expect(segments()).toHaveLength(2);
      const active = segments().find((f) => f.endsWith('.ndjson'))!;
      expect(textOf(active)).toContain('AFTER');
      expect(textOf(active)).not.toContain('BEFORE');
    } finally {
      await store.close();
    }
  });

  it('FA.2 rotates on a normal forward clock without a backward step', async () => {
    // Guard: a fix that simply stops rotating by age would satisfy FA.1's
    // opposite and fail here. The default clock and a real elapsed wait keep
    // this case independent of the injected source, so it passes on the old
    // code too.
    const store = makeStore(undefined, 1);
    try {
      await store.write(entry('FIRST'));

      await new Promise((resolve) => setTimeout(resolve, 20));
      await store.write(entry('SECOND'));
      await store.close();

      expect(segments()).toHaveLength(2);
      const active = segments().find((f) => f.endsWith('.ndjson'))!;
      expect(textOf(active)).toContain('SECOND');
      expect(textOf(active)).not.toContain('FIRST');
    } finally {
      await store.close();
    }
  });

  it('FA.3 does not rotate on a clamped reading still before the pinned stamp', async () => {
    // Guard for the stamp side of the domain. The observed epoch starts a day
    // ahead of the host clock: if the store stamped the segment with the host
    // instead of the clamped source, the clamped decision would see a full day
    // of age after the backward step and rotate a segment that is not old.
    const T0 = Date.now() + 86_400_000;
    let t = T0;
    const store = makeStore(createMonotonicClock(() => t));
    try {
      await store.write(entry('BEFORE'));

      t = T0 - 5_000;
      await store.write(entry('AFTER'));
      await store.close();

      expect(segments()).toHaveLength(1);
      const only = segments()[0]!;
      expect(textOf(only)).toContain('BEFORE');
      expect(textOf(only)).toContain('AFTER');
    } finally {
      await store.close();
    }
  });
});
