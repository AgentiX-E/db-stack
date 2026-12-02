/**
 * IT-145 — four contract violations found by source audit of cluster modules
 * outside the engine-neutral SPI work. Each case is written before its fix.
 *
 *   D1 EventBus: a `once` subscriber whose handler throws is never unsubscribed.
 *   D2 InstallSnapshotHandler: createChunks emits byte offsets while handleChunk
 *      validates chunk sequence numbers, so no multi-chunk snapshot assembles.
 *   D3 LeaderTransferHandler: the documented `enabled` flag is never read.
 *   D4 SessionManager: delete() returns an expired session and loses the
 *      exactly-once expiry callback that get()/extend() would fire.
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventBus, type LeaderElectedEvent } from '../consensus/events/EventBus';
import { InstallSnapshotHandler } from '../consensus/extensions/InstallSnapshotHandler';
import { LeaderTransferHandler } from '../consensus/extensions/LeaderTransferHandler';
import { SessionManager } from '../consensus/session/SessionManager';
import type { InstallSnapshotRequest } from '../interfaces/types';

function leaderEvent(): LeaderElectedEvent {
  return { type: 'leader.elected', timestamp: Date.now(), nodeId: 1, term: 1, leaderId: 1 };
}

describe('IT-145 D1 — once subscriber is unsubscribed even when it throws', () => {
  it('a throwing once handler is invoked exactly once across two emits', () => {
    const bus = new EventBus();
    const handler = vi.fn(() => {
      throw new Error('boom');
    });
    bus.once('leader.elected', handler);

    bus.emit(leaderEvent());
    bus.emit(leaderEvent());

    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('IT-145 D2 — multi-chunk snapshot transfers assemble end to end', () => {
  it('a snapshot split into two chunks installs once with the full content', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it145-snap-'));
    const receiverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'it145-rcv-'));
    try {
      const content = 'A'.repeat(600); // > 512 chunk size, two chunks
      const filePath = path.join(dir, 'snap.dat');
      fs.writeFileSync(filePath, content);
      const meta = { lastIncludedIndex: 10, lastIncludedTerm: 2, nodeId: 1, shardId: 0, timestamp: Date.now() };

      const sender = new InstallSnapshotHandler(dir, 1);
      const chunks: InstallSnapshotRequest[] = [];
      for await (const c of sender.createChunks(filePath, meta, '1', 512)) chunks.push(c);
      expect(chunks.length).toBe(2);

      const receiver = new InstallSnapshotHandler(receiverDir, 2);
      const raft: any = { getTerm: vi.fn().mockResolvedValue(2) };
      const install = vi.fn().mockResolvedValue(undefined);
      let last: { success: boolean } | undefined;
      for (const c of chunks) last = await receiver.handleChunk(c, raft, install);

      expect(last!.success).toBe(true);
      expect(install).toHaveBeenCalledTimes(1);
      const restored = install.mock.calls[0]![0] as Buffer;
      expect(restored.toString()).toBe(content);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(receiverDir, { recursive: true, force: true });
    }
  });
});

describe('IT-145 D3 — LeaderTransferHandler honours enabled=false', () => {
  it('a disabled handler refuses to transfer leadership', async () => {
    const handler = new LeaderTransferHandler({ enabled: false });
    const transferLeadership = vi.fn().mockResolvedValue(undefined);
    const raft: any = {
      transferLeadership,
      getLeader: vi.fn().mockResolvedValue(1),
      getTerm: vi.fn().mockResolvedValue(1),
    };

    const result = await handler.transfer(
      raft,
      1,
      '2',
      vi.fn().mockResolvedValue({ index: '1', term: '1' }),
      vi.fn().mockResolvedValue(1),
      vi.fn().mockResolvedValue(true),
    );

    expect(result.success).toBe(false);
    expect(transferLeadership).not.toHaveBeenCalled();
  });
});

describe('IT-145 D4 — delete() honours expiry and fires exactly-once callback', () => {
  it('deleting an expired session returns null and fires the expiry callback', () => {
    vi.useFakeTimers();
    try {
      const manager = new SessionManager({ ttlMs: 10, cleanupIntervalMs: 0 });
      const onExpiry = vi.fn();
      manager.onExpiry(onExpiry);
      manager.create('s1');
      vi.advanceTimersByTime(20);

      const removed = manager.delete('s1');

      expect(removed).toBeNull();
      expect(onExpiry).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
