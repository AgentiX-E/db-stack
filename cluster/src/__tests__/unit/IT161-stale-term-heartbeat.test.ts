/**
 * IT-161 — a lower-term heartbeat must not rewind or renew a shard lease.
 *
 * Contract (FencingManager.ts:202-204): "A heartbeat with a NEW term (higher than
 * previously recorded) RECOVERS a fenced shard" and (:234-235) "Don't recover
 * from fenced on same-term heartbeat — the old leader shouldn't be trusted."
 * Only a strictly higher term may advance state. The implementation let any
 * term <= current fall into the refresh branch, writing `currentTerm = term`
 * (rewinding it) and renewing lastHeartbeatTs, so a stale leader's heartbeat
 * kept a lease alive and a still-lower term could later look like an advance.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { FencingManager } from '../../consensus/fencing/FencingManager';

describe('IT-161: stale-term heartbeats are ignored', () => {
  let fm: FencingManager | null = null;

  afterEach(() => {
    fm?.stop();
    vi.useRealTimers();
  });

  it('a lower-term heartbeat does not rewind the term or renew the lease', () => {
    vi.useFakeTimers();
    fm = new FencingManager();
    fm.receiveHeartbeat(7, 5, 'n5');
    const before = fm.getStatus().shards[0]!;
    expect(before.currentTerm).toBe(5);

    vi.advanceTimersByTime(100);
    fm.receiveHeartbeat(7, 3, 'n3'); // stale leader from an older term
    const after = fm.getStatus().shards[0]!;

    expect(after.currentTerm).toBe(5);
    expect(after.leaderId).toBe('n5');
    // The stale heartbeat did not move the lease timestamp forward.
    expect(after.lastHeartbeatMs).toBe(before.lastHeartbeatMs);
  });

  it('a higher-term heartbeat still advances and renews (CONTROL)', () => {
    vi.useFakeTimers();
    fm = new FencingManager();
    fm.receiveHeartbeat(7, 5, 'n5');
    vi.advanceTimersByTime(100);
    fm.receiveHeartbeat(7, 6, 'n6');

    const s = fm.getStatus().shards[0]!;
    expect(s.currentTerm).toBe(6);
    expect(s.leaderId).toBe('n6');
  });
});
