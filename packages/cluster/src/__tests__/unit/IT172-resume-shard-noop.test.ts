/**
 * IT-172 — resumeShard() must be a silent no-op for a group that was never
 * paused.
 *
 * Contract (RaftGroupManager.ts:580): "Safe to call if the shard was never
 * paused (silent no-op in that case since the Raft node is already running)."
 *
 * The implementation called `group.init()` unconditionally for any registered
 * group, so resuming a never-paused shard reinitialised a running Raft node —
 * restarting its election timers and log replication for no reason. The fix
 * tracks the paused set and only re-inits a group that pauseShard() stopped.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGroups = new Map<number, any>();

vi.mock('../../consensus/core/pgClient', () => ({
  loadPgClientConstructor: () =>
    class FakePgClient {
      on() {}
      connect() {
        return Promise.resolve();
      }
      query() {
        return Promise.resolve({ rows: [] });
      }
      end() {}
    },
}));

vi.mock('../../consensus/core/RaftGroup', () => ({
  RaftGroup: class MockRaftGroup {
    shardId: number;
    _initArgs: any[] = [];
    _stopped = false;
    constructor(shardId: number) {
      this.shardId = shardId;
      mockGroups.set(shardId, this);
    }
    async init(t?: any) {
      this._initArgs.push(t);
    }
    stop() {
      this._stopped = true;
    }
    async isLeader() {
      return false;
    }
    async getLeader() {
      return null;
    }
    async getProgress() {
      return { commit: 1, applied: 1, lastLog: 1 };
    }
    async propose() {
      return { index: '1', term: '1' };
    }
    async getLeaderHealth() {
      return { healthy: true };
    }
    getRaftAdapter() {
      return { flushApplyQueue: vi.fn() };
    }
    setStorage() {}
    setReadHandler() {}
    setEngineHooks() {}
    toString() {
      return `MockRaftGroup(${this.shardId})`;
    }
  },
}));

vi.mock('../../consensus/opt/AdaptiveElectionTimeout', () => ({
  AdaptiveElectionTimeout: class {
    constructor(_cfg: any) {}
    start() {}
    stop() {}
    recordRtt() {}
    getSampleCount() {
      return 0;
    }
    getAvgRtt() {
      return 0;
    }
  },
}));

vi.mock('../../consensus/storage/SqliteStorage', () => ({
  SqliteStorage: class {
    constructor(_cfg: any) {}
    open() {}
    close() {}
  },
}));

class MockReplica {}

describe('IT-172: resumeShard is a no-op for a never-paused group', () => {
  let manager: any;

  beforeEach(async () => {
    mockGroups.clear();
    vi.resetModules();
    (globalThis as any).__pgActions = {};
    const mod = await import('../../consensus/core/RaftGroupManager');
    manager = new mod.RaftGroupManager({}, 100);
  });

  afterEach(async () => {
    delete (globalThis as any).__pgActions;
    await manager?.stop?.().catch(() => {});
  });

  it('does NOT re-init a group that was never paused', async () => {
    manager.registerShardWithReplica(1, new MockReplica(), [{ nodeId: 'n1', raftIndex: 1 }], 1);
    const group = mockGroups.get(1);
    expect(group._initArgs.length).toBe(0);

    await manager.resumeShard(1);
    // A running node must be left alone — no silent reinit.
    expect(group._initArgs.length).toBe(0);
  });

  it('re-inits a group after it was paused', async () => {
    manager.registerShardWithReplica(2, new MockReplica(), [{ nodeId: 'n1', raftIndex: 1 }], 1);
    const group = mockGroups.get(2);

    await manager.pauseShard(2);
    expect(group._stopped).toBe(true);
    await manager.resumeShard(2);
    expect(group._initArgs.length).toBe(1);
  });

  it('a second resume is also a no-op (idempotent)', async () => {
    manager.registerShardWithReplica(3, new MockReplica(), [{ nodeId: 'n1', raftIndex: 1 }], 1);
    const group = mockGroups.get(3);
    await manager.pauseShard(3);
    await manager.resumeShard(3);
    expect(group._initArgs.length).toBe(1);
    await manager.resumeShard(3);
    expect(group._initArgs.length).toBe(1);
  });
});
