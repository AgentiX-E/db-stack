/**
 * IT-164 RED: an injected epoch source in DCSplitBrainDetector must be clamped.
 *
 * Written contract (src/core/DCSplitBrainDetector.ts:58-60):
 *   "Defaults to a monotonic clamp over Date.now(), so a backwards wall-clock
 *    step cannot hide a silent datacenter. An engine may inject its own epoch
 *    source; it is clamped too."
 *
 * The injected source was assigned directly (this.clock = config.clock), so a
 * backwards step after a peer's silence made the `now - lastHb > timeout`
 * subtraction negative and the expiry never fired — split-brain fencing stayed
 * invisible. Injects the documented seam with a raw source, no mocks.
 */

import { describe, it, expect } from 'vitest';
import { DCSplitBrainDetector, type DCHeartbeat } from './DCSplitBrainDetector';
import { HLC } from '../hlc/HLC';

function heartbeat(dcId: string, timestamp: number): DCHeartbeat {
  return {
    dcId,
    nodeId: `${dcId}/node-1`,
    hlc: { wallTime: timestamp, logical: 1, nodeId: `${dcId}/node-1` },
    appliedCount: 0,
    timestamp,
  };
}

describe('IT-164 DCSplitBrainDetector clamps an injected epoch source', () => {
  it('still reports a silence crossing a backwards step of the injected source', () => {
    let t = 1_000_000;
    const rawClock = { now: () => t };
    const d = new DCSplitBrainDetector({
      nodeId: 'dc-0/node-1',
      dcId: 'dc-0',
      hlc: new HLC('dc-0/node-1'),
      heartbeatIntervalMs: 100,
      missedHeartbeatThreshold: 2, // 200 ms timeout
      autoRecover: false,
      clock: rawClock,
    });
    d.start();
    const expired: { dcId: string; silenceMs: number }[] = [];
    d.onHeartbeatExpired((e) => expired.push(e));

    d.receiveHeartbeat(heartbeat('dc-2', 1_000_000));

    t = 1_000_500;
    d.generateHeartbeat(); // pins the peak at 1_000_500

    t = 950_000; // host steps back before the heartbeat
    d['broadcastHeartbeat']();

    expect(expired).toHaveLength(1);
    expect(expired[0]!.dcId).toBe('dc-2');
    d.stop();
  });
});
