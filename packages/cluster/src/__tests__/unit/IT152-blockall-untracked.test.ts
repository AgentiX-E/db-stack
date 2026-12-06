/**
 * IT-152 — block_all forbids every write, including on an untracked shard.
 *
 * The checkWriteAllowed comment states that "'block_all' forbids every write
 * on this node, even when the shard is still unfenced (e.g., during a
 * decommissioning/shutdown transition)." The guard was gated on the shard being
 * present in the tracking map, so a shard that had never sent a heartbeat — or
 * one already removed — fell through to the token path and a writer with no
 * token was admitted. That reopens the exact write window block_all exists to
 * close during a decommission.
 */

import { describe, it, expect } from 'vitest';
import { FencingManager } from '../../consensus/fencing/FencingManager';

describe('IT-152: block_all covers untracked shards', () => {
  it('blocks a write on an untracked shard when action is block_all', () => {
    const fm = new FencingManager({ action: 'block_all' });
    // No heartbeat sent: shard 7 is not in the tracking map.
    const verdict = fm.checkWriteAllowed(7);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain('block_all');
  });

  it('blocks a write on a removed shard when action is block_all', () => {
    const fm = new FencingManager({ action: 'block_all' });
    fm.receiveHeartbeat(3, 1, '1');
    fm.removeShard(3);
    expect(fm.checkWriteAllowed(3).allowed).toBe(false);
  });

  it('CONTROL: the default action still allows an untracked shard', () => {
    const fm = new FencingManager();
    expect(fm.checkWriteAllowed(999).allowed).toBe(true);
  });

  it('CONTROL: a tracked unfenced shard is still blocked by block_all', () => {
    const fm = new FencingManager({ action: 'block_all' });
    fm.receiveHeartbeat(0, 1, '1');
    expect(fm.checkWriteAllowed(0).allowed).toBe(false);
  });
});
