/**
 * IT-165 RED — deterministic written-contract violations in cluster.
 *
 * 1. ClockCompensator: sampleWindowSize bounds the sample array but the EMA it
 *    never touches, so an old offset survives a window of 1.
 *    Contract (src/ha/ClockCompensator.ts:26): "Sliding window size for offset
 *    samples per peer (default: 10)" + "An exponential moving average is kept".
 * 2. FencingManager.fenceNode: forced fencing changes state but fires no
 *    onFenceTriggered callback, unlike lease-expiry fencing.
 *    Contract (FencingManager.ts:363): "fires when a shard becomes fenced".
 * 3. PITRManager.disable: leaves the compression tally behind after the shard's
 *    checkpoints/WAL/lastCheckpoint are cleared.
 *    Contract (src/pitr/PITRManager.ts:123): "Disable PITR for a shard and clean
 *    up stored data".
 *
 * All use real collaborators, no mocks of the code under test.
 */

import { describe, it, expect, vi } from 'vitest';
import { ClockCompensator } from '../../ha/ClockCompensator';
import { FencingManager } from '../../consensus/fencing/FencingManager';
import { PITRManager } from '../../pitr/PITRManager';

describe('IT-165.1 ClockCompensator window bounds the EMA', () => {
  it('a window of 1 forgets the old offset', () => {
    const comp = new ClockCompensator({ sampleWindowSize: 1, emaAlpha: 0.3 });
    comp.estimateOffsetForPeer('p', 1000, 2000); // offset -500
    comp.estimateOffsetForPeer('p', 1000, 1000); // offset 0
    // With a window of 1 only the newest sample counts -> 0. The unbounded EMA
    // mixes in the previous -500 -> 0.3*0 + 0.7*(-500) = -350.
    expect(comp.getPeerOffset('p')).toBe(0);
  });
});

describe('IT-165.2 fenceNode fires the fence callback', () => {
  it('notifies subscribers when a shard is force-fenced', () => {
    const fm = new FencingManager();
    fm.receiveHeartbeat(0, 1, 'n1');
    const cb = vi.fn();
    fm.onFenceTriggered(cb);

    fm.fenceNode('n1');

    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe('IT-165.3 disable cleans up compression stats', () => {
  it('reports zero compression after disable', () => {
    const pitr = new PITRManager({ compressSnapshots: true });
    const snapshot = Buffer.alloc(64, 0x42);
    pitr.createCheckpoint('s1', 10, 1, snapshot);
    expect(pitr.getCompressionStats('s1').checkpoints).toBe(1);

    pitr.disable('s1');

    expect(pitr.getCompressionStats('s1').checkpoints).toBe(0);
  });
});
