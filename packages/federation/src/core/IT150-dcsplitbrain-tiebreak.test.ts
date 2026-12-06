/**
 * IT-150 — split-brain winner must be deterministic on a full HLC tie.
 *
 * `checkDivergence` ranks the causally latest DC with `compareHLC`, whose final
 * tiebreak is nodeId. The code built both sides of the comparison with the
 * *current* dcId, so the nodeId components were always equal and `compareHLC`
 * returned 0 on a wallTime/logical tie — the first DC in iteration order won
 * regardless of its identity. That makes the fence winner depend on heartbeat
 * arrival order rather than on a stable, documented total order. These cases
 * pin the tiebreak while preserving the wallTime/logical precedence.
 */

import { describe, it, expect } from 'vitest';
import { DCSplitBrainDetector, type DCHeartbeat, type SplitBrainEvent } from './DCSplitBrainDetector';
import { HLC } from '../hlc/HLC';

function makeDetector(): DCSplitBrainDetector {
  const d = new DCSplitBrainDetector({
    nodeId: 'dc-0/node-1',
    dcId: 'dc-0',
    hlc: new HLC('dc-0/node-1'),
    heartbeatIntervalMs: 10_000,
    missedHeartbeatThreshold: 2,
    autoRecover: false,
  });
  d.start();
  return d;
}

function heartbeat(dcId: string, wallTime: number, logical: number): DCHeartbeat {
  return {
    dcId,
    nodeId: `${dcId}/node-1`,
    hlc: { wallTime, logical, nodeId: `${dcId}/node-1` },
    appliedCount: 0,
    timestamp: Date.now(),
  };
}

/** Feed a chain of five heartbeats whose tail is exactly (wallTime, logical). */
function feedChain(d: DCSplitBrainDetector, dcId: string, wallTime: number, logical: number): void {
  for (let i = 0; i < 5; i++) {
    d.receiveHeartbeat(heartbeat(dcId, wallTime, logical - (4 - i)));
  }
}

function captureEvents(d: DCSplitBrainDetector): SplitBrainEvent[] {
  const seen: SplitBrainEvent[] = [];
  d.onSplitBrainDetected((e) => seen.push(e));
  return seen;
}

describe('IT-150 — split-brain winner nodeId tiebreak', () => {
  it('breaks a full HLC tie by dcId, not by heartbeat arrival order', () => {
    const d = makeDetector();
    const seen = captureEvents(d);

    // Both tails are exactly (100, 4): wallTime and logical are equal, so the
    // only remaining ordering is the nodeId tiebreak of compareHLC. dc-z is
    // lexicographically greater than dc-a and must win regardless of dc-a
    // having been fed first.
    feedChain(d, 'dc-a', 100, 4);
    feedChain(d, 'dc-z', 100, 4);

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)!.winningDc).toBe('dc-z');
    d.stop();
  });

  it('CONTROL: wallTime still outranks the nodeId tiebreak', () => {
    const d = makeDetector();
    const seen = captureEvents(d);

    // dc-a is causally later (higher wallTime); it must win even though dc-z
    // would win a pure nodeId tiebreak.
    feedChain(d, 'dc-a', 101, 4);
    feedChain(d, 'dc-z', 100, 4);

    expect(seen.at(-1)!.winningDc).toBe('dc-a');
    d.stop();
  });
});
