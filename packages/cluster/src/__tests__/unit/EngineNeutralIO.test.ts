/**
 * Engine-neutral read and forward seams.
 *
 * The cluster middleware must be usable by a storage engine that has never
 * heard of SQL or PostgreSQL. These cases drive the two seams with opaque
 * bytes and an opaque entry, and assert that the legacy PG path is not
 * consulted once an engine installs its callbacks.
 *
 * RED first: every expectation here fails against the pre-SPI code.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ApplyEntry } from '../../interfaces/IShardReplica';
import type { EntryForwardHandler, LeaderLocalityResolver } from '../../interfaces/EngineIO';

const mockGroups = new Map<number, any>();
const createClient = vi.fn();

vi.mock('../../consensus/core/pgClient', () => ({
  loadPgClientConstructor: () =>
    class FakePgClient {
      private readonly cfg: any;
      constructor(cfg: any) {
        this.cfg = cfg;
        (globalThis as any).__engineIOActions?.onCreate?.(cfg);
      }
      on() {}
      connect() {
        return Promise.resolve();
      }
      query() {
        return Promise.resolve({ rows: [] });
      }
      end() {
        return Promise.resolve();
      }
    },
}));

vi.mock('../../consensus/core/RaftGroup', () => ({
  RaftGroup: class MockRaftGroup {
    public shardId: number;
    public _leader: number | null = null;
    public _proposeCalls: any[] = [];
    public _raftAdapter = { flushApplyQueue: vi.fn() };
    private readonly replica: any;

    constructor(shardId: number, _config: any, replica: any) {
      this.shardId = shardId;
      this.replica = replica;
      mockGroups.set(shardId, this);
    }
    async init() {}
    stop() {}
    async isLeader() {
      return false;
    }
    async getLeader() {
      return this._leader;
    }
    async getProgress() {
      return { commit: 1, applied: 1, lastLog: 1 };
    }
    async propose(entry: any) {
      this._proposeCalls.push(entry);
      return { index: '1', term: '1' };
    }
    async getLeaderHealth() {
      return { healthy: true, lastHeartbeatMs: 1, term: 1, leaderId: '1', leaderMonitorRunning: true };
    }
    getRaftAdapter() {
      return this._raftAdapter;
    }
    setStorage() {}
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

describe('RaftGroupManager engine-neutral forwarding', () => {
  let ManagerCtor: any;
  let manager: any;

  beforeEach(async () => {
    mockGroups.clear();
    createClient.mockClear();
    vi.resetModules();
    (globalThis as any).__engineIOActions = { onCreate: (cfg: any) => createClient(cfg) };
    ManagerCtor = (await import('../../consensus/core/RaftGroupManager')).RaftGroupManager;
    manager = new ManagerCtor({}, 100);
  });

  afterEach(async () => {
    delete (globalThis as any).__engineIOActions;
    await manager?.stop?.().catch(() => {});
  });

  function registerLeader(shardId = 1, raftIndex = 9): any {
    manager.registerShardWithReplica(shardId, new MockReplica(), [{ nodeId: `n${raftIndex}`, raftIndex }], raftIndex);
    const group = mockGroups.get(shardId);
    group._leader = raftIndex;
    return group;
  }

  it('hands the whole entry to the forward callback, including an entry with no SQL', async () => {
    registerLeader(1, 9);
    const forward = vi.fn().mockResolvedValue(undefined);
    manager.setEngineHooks({ forward });

    const entry = { type: 'opaque', data: Buffer.from([1, 2, 3]), msgId: 'm-1' } as unknown as ApplyEntry;
    await manager._execOnLeader(1, entry);

    expect(forward).toHaveBeenCalledWith(1, 9, entry);
    expect(createClient).not.toHaveBeenCalled();
    expect(mockGroups.get(1)._proposeCalls).toHaveLength(0);
  });

  it('does not need a PG port mapping once a locality resolver is installed', async () => {
    registerLeader(1, 42); // deliberately absent from any PG port map
    const forward = vi.fn().mockResolvedValue(undefined);
    const isLocalLeader: LeaderLocalityResolver = vi.fn().mockReturnValue(false);
    manager.setEngineHooks({ forward, isLocalLeader });

    const entry = { data: { sql: 'SELECT 1' } };
    await manager._execOnLeader(1, entry);

    expect(forward).toHaveBeenCalledWith(1, 42, entry);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('proposes locally when the installed resolver says the leader is this node', async () => {
    const group = registerLeader(1, 77);
    const forward = vi.fn().mockResolvedValue(undefined);
    const isLocalLeader: LeaderLocalityResolver = vi.fn().mockReturnValue(true);
    manager.setEngineHooks({ forward, isLocalLeader });

    const entry = { data: Buffer.from('opaque') };
    await manager._execOnLeader(1, entry);

    expect(isLocalLeader).toHaveBeenCalledWith(77);
    expect(group._proposeCalls).toEqual([entry]);
    expect(forward).not.toHaveBeenCalled();
  });

  it('propagates a forward failure instead of silently dropping the entry', async () => {
    registerLeader(1, 9);
    const forward: EntryForwardHandler = vi.fn().mockRejectedValue(new Error('transport down'));
    manager.setEngineHooks({ forward });

    await expect(manager._execOnLeader(1, { data: Buffer.from('opaque') })).rejects.toThrow('transport down');
  });

  it('keeps the legacy no-op for entries without SQL when no hooks are installed', async () => {
    registerLeader(1, 9);

    await expect(manager._execOnLeader(1, { data: {} })).resolves.toBeUndefined();
    expect(createClient).not.toHaveBeenCalled();
  });
});
