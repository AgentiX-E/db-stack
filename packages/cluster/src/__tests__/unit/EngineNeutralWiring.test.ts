/**
 * Engine-neutral hooks must govern every path, not only _execOnLeader.
 *
 * IT-138 installed the callbacks but left read(), proposeRead(), the follower
 * branch of propose()/proposeAndWait() and proposeBatch() on the legacy SQL
 * and PG-port paths. These cases prove the callbacks now reach each of them.
 *
 * RED first: all five cases fail against the IT-138 code.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGroups = new Map<number, any>();
const createClient = vi.fn();

vi.mock('../../consensus/core/pgClient', () => ({
  loadPgClientConstructor: () =>
    class FakePgClient {
      constructor(cfg: any) {
        (globalThis as any).__engineWiringActions?.onCreate?.(cfg);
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
    public _isLeader = false;
    public _proposeCalls: any[] = [];
    public _proposeAndWaitCalls: any[] = [];
    public _batchCalls: any[] = [];
    public _readHandler: any = null;
    public _raftAdapter = { flushApplyQueue: vi.fn() };

    constructor(shardId: number) {
      this.shardId = shardId;
      mockGroups.set(shardId, this);
    }
    async init() {}
    stop() {}
    async isLeader() {
      return this._isLeader;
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
    async proposeAndWait(entry: any) {
      this._proposeAndWaitCalls.push(entry);
    }
    async proposeBatch(entries: any[]) {
      this._batchCalls.push(entries);
    }
    setReadHandler(handler: any) {
      this._readHandler = handler;
    }
    async readBytes(request: Buffer) {
      if (!this._readHandler) throw new Error('no read handler');
      return this._readHandler(request);
    }
    /**
     * The read path this group would resolve to. Stated as the real group states it:
     * an installed handler means SQL has no meaning here, and the manager is expected
     * to refuse before it asks for a proof.
     */
    readPath() {
      if (this._readHandler) return { kind: 'engine' };
      return { kind: 'sql', port: { query: async () => ['legacy-sql'] } };
    }
    async read() {
      // The real group refuses here, and this stand-in has to refuse the same way or
      // the cases below would pass for a reason the product does not have.
      if (this._readHandler) {
        throw new Error(
          `RaftGroup ${this.shardId} has an engine read handler installed; use readBytes() instead of SQL read()`,
        );
      }
      return ['legacy-sql'];
    }
    isReadQuorumReached() {
      return { quorumMet: true, required: 1, actual: 1, total: 1, type: 'read' };
    }
    flexQuorum = { readQuorum: 1, commitQuorum: 1 };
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

describe('RaftGroupManager — engine hooks govern every path', () => {
  let ManagerCtor: any;
  let manager: any;

  beforeEach(async () => {
    mockGroups.clear();
    createClient.mockClear();
    vi.resetModules();
    (globalThis as any).__engineWiringActions = { onCreate: (cfg: any) => createClient(cfg) };
    ManagerCtor = (await import('../../consensus/core/RaftGroupManager')).RaftGroupManager;
    manager = new ManagerCtor({}, 100);
  });

  afterEach(async () => {
    delete (globalThis as any).__engineWiringActions;
    await manager?.stop?.().catch(() => {});
  });

  function registerLeader(shardId = 1, raftIndex = 9, isLeader = false): any {
    manager.registerShardWithReplica(shardId, new MockReplica(), [{ nodeId: `n${raftIndex}`, raftIndex }], raftIndex);
    const group = mockGroups.get(shardId);
    group._leader = raftIndex;
    group._isLeader = isLeader;
    return group;
  }

  it('installs the read hook on a group registered before setEngineHooks', async () => {
    const group = registerLeader(1, 1, true);
    const response = Buffer.from([0xde, 0xad]);
    const read = vi.fn().mockResolvedValue(response);
    manager.setEngineHooks({ read });

    expect(group._readHandler).toBe(read);
    const result = await manager.readBytes(1, Buffer.from('req'));
    expect(result).toBe(response);
    expect(read).toHaveBeenCalledWith(Buffer.from('req'));
  });

  it('installs the read hook on groups registered after setEngineHooks', async () => {
    const read = vi.fn().mockResolvedValue(Buffer.from('ok'));
    manager.setEngineHooks({ read });
    const group = registerLeader(2, 2, true);

    expect(group._readHandler).toBe(read);
  });

  it('forwards opaque batch entries instead of dropping entries without SQL', async () => {
    registerLeader(1, 9, false); // follower with a remote leader
    const forward = vi.fn().mockResolvedValue(undefined);
    manager.setEngineHooks({ forward });

    const entries = [{ data: Buffer.from('a') }, { msgId: 'm-2', data: Buffer.from('b') }];
    await manager.proposeBatch(1, entries);

    expect(forward).toHaveBeenCalledTimes(2);
    expect(forward).toHaveBeenCalledWith(1, 9, entries[0]);
    expect(forward).toHaveBeenCalledWith(1, 9, entries[1]);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('uses the locality resolver in propose when no PG port is mapped', async () => {
    const group = registerLeader(1, 42, false);
    const isLocalLeader = vi.fn().mockReturnValue(true);
    manager.setEngineHooks({ forward: vi.fn(), isLocalLeader });

    await manager.propose(1, { data: Buffer.from('opaque') });

    expect(isLocalLeader).toHaveBeenCalledWith(42);
    expect(group._proposeCalls).toHaveLength(1);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('uses the locality resolver in proposeAndWait when no PG port is mapped', async () => {
    const group = registerLeader(1, 77, false);
    const isLocalLeader = vi.fn().mockReturnValue(true);
    manager.setEngineHooks({ forward: vi.fn(), isLocalLeader });

    await manager.proposeAndWait(1, { data: Buffer.from('opaque') });

    expect(group._proposeAndWaitCalls).toHaveLength(1);
    expect(createClient).not.toHaveBeenCalled();
  });

  // IT-140: an installed engine read handler means SQL reads no longer have
  // meaning — the engine speaks its own opaque wire format. The legacy SQL
  // read APIs must fail loudly instead of handing a SQL string to an engine
  // that cannot parse it (and silently bypassing the installed handler).

  it('refuses legacy read() once an engine read hook is installed', async () => {
    registerLeader(1, 9, true);
    const read = vi.fn().mockResolvedValue(Buffer.from('ok'));
    manager.setEngineHooks({ read });

    await expect(manager.read(1, 'SELECT 1')).rejects.toThrow(/readBytes|engine read/i);
    expect(read).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('refuses legacy proposeRead() on the leader path once an engine read hook is installed', async () => {
    registerLeader(1, 9, true);
    const read = vi.fn().mockResolvedValue(Buffer.from('ok'));
    manager.setEngineHooks({ read });

    await expect(manager.proposeRead(1, 'SELECT 1')).rejects.toThrow(/readBytes|engine read/i);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses legacy proposeRead() on the follower stale-read path once an engine read hook is installed', async () => {
    registerLeader(1, 9, false); // follower with readQuorum <= 1
    const read = vi.fn().mockResolvedValue(Buffer.from('ok'));
    manager.setEngineHooks({ read });

    await expect(manager.proposeRead(1, 'SELECT 1')).rejects.toThrow(/readBytes|engine read/i);
    expect(read).not.toHaveBeenCalled();
  });

  it('uses the shared locality decision when forwarding via the string-shard path', async () => {
    // The string-shard propose path forwards directly through _execOnLeader,
    // bypassing propose()'s own locality check. Map raft index 9 to this node:
    // a local leader must be proposed to directly, never forwarded to self.
    const group = registerLeader(1, 9, false);
    manager.setPgPorts(5432, { 9: 5432 }, '127.0.0.1');
    const forward = vi.fn().mockResolvedValue(undefined);
    manager.setEngineHooks({ forward });

    await manager.propose('1' as any, JSON.stringify({ key: 'x' }));

    expect(group._proposeCalls).toHaveLength(1);
    expect(forward).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });
});
