/**
 * OutboxStore — monotonic retry-budget tests.
 *
 * The retry budget is a duration: `now - firstFailedAt >= retryWindowMs`. The
 * store used to read both ends from `Date.now()`, so an NTP correction or a VM
 * migration stepping the clock backwards made the subtraction negative. The
 * comparison then stayed false forever; because the pipeline keeps the head of
 * the FIFO pending and waits for it, the whole queue for that target stalled
 * instead of parking one change in the dead-letter queue.
 *
 * These cases inject a real epoch source into `createMonotonicClock` and drive
 * the real store on a real LMDB directory. None sleeps, and none mocks
 * `Date.now`: a passing case is evidence of the clamp itself.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutboxStore, type OutboxStoreConfig } from './OutboxStore';
import type { OutboxEntry } from '../interfaces/outbox/OutboxEntry';
import { createMonotonicClock, type MonotonicClock } from '../core/MonotonicClock';
import { makeHLC } from '../hlc/HLC';

const T0 = Date.parse('2026-05-01T00:00:00.000Z');

let dir: string;
let store: OutboxStore | undefined;

afterEach(() => {
  store?.close();
  store = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outbox-monotonic-'));
});

/** A plain variable is used deliberately: it compiles with or without the seam. */
function open(config: Partial<OutboxStoreConfig> & { clock?: MonotonicClock } = {}): OutboxStore {
  store = new OutboxStore({
    dataDir: dir,
    retryWindowMs: 200,
    retryBackoffMaxMs: 100,
    ...config,
  });
  return store;
}

function entry(msgId: string) {
  return {
    msgId,
    targetPeerIds: ['dc-b'],
    payload: new TextEncoder().encode('{}'),
    timestamp: makeHLC(1n, 0, 'n1'),
    type: 'cdc_event' as const,
  };
}

/** The stored record, as the pump would read it back. */
function stored(id: string): OutboxEntry {
  return store!['mainDb'].get(id) as OutboxEntry;
}

describe('OutboxStore — monotonic retry budget', () => {
  it('MONO.1 — a backwards step cannot un-spend the retry window', async () => {
    let t = T0;
    const s = open({ clock: createMonotonicClock(() => t) });
    const a = await s.add(entry('mono/1:1'));
    const b = await s.add(entry('mono/1:2'));

    t = T0 + 100;
    expect(s.markFailed(a.id, 'first refusal')).toBe(false);
    expect(stored(a.id).firstFailedAt).toBe(T0 + 100);

    // A real later observation pins the watermark above the first failure.
    t = T0 + 400;
    expect(s.markFailed(b.id, 'still away')).toBe(false);

    // NTP steps back to before either failure. Under a raw Date.now() the
    // budget reads as unspent and the head of the queue stalls forever.
    t = T0 - 10_000;
    expect(s.markFailed(a.id, 'gave up')).toBe(true);

    const dead = s.getDeadLetterEntries()[0]!;
    expect(dead.id).toBe(a.id);
    expect(dead.firstFailedAt).toBe(T0 + 100);
    // Exact: the park time is the clamped watermark, not the stepped-back
    // source and not the host epoch a raw read would publish.
    expect(dead.deadAt).toBe(T0 + 400);
    expect(dead.attemptCount).toBe(2);
    expect(dead.lastError).toBe('gave up');
    expect(await s.getPendingCount()).toBe(1);
  });

  it('MONO.2 — even an injected source is wrapped, so it cannot bypass the clamp', async () => {
    let t = T0;
    // Deliberately non-monotonic: a caller's raw clock must still be clamped.
    const raw: MonotonicClock = { now: () => t };
    const s = open({ clock: raw });
    const a = await s.add(entry('mono/2:1'));
    const b = await s.add(entry('mono/2:2'));

    t = T0 + 100;
    s.markFailed(a.id, 'first refusal');
    t = T0 + 400;
    s.markFailed(b.id, 'observation');
    t = T0 - 10_000;

    expect(s.markFailed(a.id, 'gave up')).toBe(true);
    expect(s.getDeadLetterEntries()[0]!.deadAt).toBe(T0 + 400);
  });

  it('MONO.3 — without an injected clock the store keeps reading the host clock', async () => {
    const s = open();
    const a = await s.add(entry('mono/3:1'));

    const before = Date.now();
    s.markFailed(a.id, 'first refusal');
    const after = Date.now();

    // Epoch milliseconds, in the host's domain — not a relative or fake time.
    expect(stored(a.id).firstFailedAt).toBeGreaterThanOrEqual(before);
    expect(stored(a.id).firstFailedAt).toBeLessThanOrEqual(after);
  });
});

/** A future epoch: raw host time is behind it, as after a backward clock step. */
const FUTURE0 = Date.now() + 60_000;

describe('OutboxStore — monotonic housekeeping', () => {
  it('MONO.4 — dead letters expire in the domain their deadAt was stamped in', async () => {
    let t = FUTURE0;
    const s = open({
      clock: { now: () => t },
      retryWindowMs: 0,
      deadLetterTtlMs: 1_000,
    });
    const a = await s.add(entry('mono/4:1'));

    expect(s.markFailed(a.id, 'gave up')).toBe(true);
    expect(s.getDeadLetterEntries()[0]!.deadAt).toBe(FUTURE0);

    // The host clock never caught up with the source that stamped deadAt.
    t = FUTURE0 + 1_001;
    expect(s.housekeeping()).toEqual({ delivered: 0, deadLettered: 1 });
    expect(s.getDeadLetterEntries()).toHaveLength(0);
  });

  it('MONO.5 — markDelivered markers expire in the clamped domain', async () => {
    let t = FUTURE0;
    const s = open({ clock: { now: () => t }, ttlMs: 1_000 });
    const a = await s.add(entry('mono/5:1'));

    await s.markDelivered(a.id);
    expect(s.isDelivered(a.id)).toBe(true);

    t = FUTURE0 + 1_001;
    expect(s.housekeeping()).toEqual({ delivered: 1, deadLettered: 0 });
    expect(s.isDelivered(a.id)).toBe(false);
  });

  it('MONO.6 — fetchAndFlush markers expire in the clamped domain', async () => {
    let t = FUTURE0;
    const s = open({ clock: { now: () => t }, ttlMs: 1_000 });
    await s.add(entry('mono/6:1'));

    expect(s.fetchAndFlush(1)).toHaveLength(1);
    t = FUTURE0 + 1_001;
    expect(s.housekeeping()).toEqual({ delivered: 1, deadLettered: 0 });
  });
});
