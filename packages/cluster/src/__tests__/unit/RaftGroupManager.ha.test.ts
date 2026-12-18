/**
 * RaftGroupManager — reconnect, leader-election retry, engine-neutral forwarding,
 * error/cleanup paths.
 *
 * These branches were uncovered because they require fake timers (exponential
 * backoff), an engine forward callback, or error injection (catch blocks).
 * Each is driven through the public API without opening a real socket.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

const mockGroups = new Map<number, any>();

vi.mock('../../consensus/core/RaftGroup', () => ({
  RaftGroup: class MockRaftGroup {
    public shardId: number;
    public config: any;
    public _leader: number | null = null;
    public _isLeader = false;
    public _progress = { commit: 1, applied: 1, lastLog: 1 };
    public _proposeCalls: any[] = [];
    public _initArgs: any[] = [];
    public _storage: any = null;
    public _phase = 'NORMAL';
    public _health = { healthy: true, lastHeartbeatMs: 1, term: 1, leaderId: '1', leaderMonitorRunning: true };
    public _raftAdapter = { flushApplyQueue: vi.fn() };

    constructor(shardId: number, config: any, _replica: any, _outbox: any, ..._rest: any[]) {
      this.shardId = shardId;
      this.config = config;
      mockGroups.set(shardId, this);
    }
    async init(_t?: any) {
      this._initArgs.push(_t);
    }
    stop() {}
    async isLeader() {
      return this._isLeader;
    }
    async getLeader() {
      return this._leader;
    }
    async getProgress() {
      return this._progress;
    }
    async propose(e: any) {
      this._proposeCalls.push(e);
      return { index: '1', term: '1' };
    }
    async getLeaderHealth() {
      return this._health;
    }
    getRaftAdapter() {
      return this._raftAdapter;
    }
    setStorage(s: any) {
      this._storage = s;
    }
    toString() {
      return `MockRaftGroup(${this.shardId})`;
    }
  },
}));

vi.mock('../../consensus/opt/AdaptiveElectionTimeout', () => ({
  AdaptiveElectionTimeout: class {
    constructor(public cfg: any) {}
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
    constructor(public cfg: any) {}
    open() {}
    close() {}
  },
}));

class MockReplica {}

describe('RaftGroupManager — reconnect / retry / forwarding / cleanup', () => {
  let RaftGroupManager: any;
  let manager: any;

  beforeEach(async () => {
    mockGroups.clear();
    vi.resetModules();
    const mod = await import('../../consensus/core/RaftGroupManager');
    RaftGroupManager = mod.RaftGroupManager;
    manager = new RaftGroupManager({}, 100);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager?.stop?.().catch(() => {});
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  function registerOne(shardId = 1, raftIndex = 1): any {
    manager.registerShardWithReplica(shardId, new MockReplica(), [{ nodeId: 'n1', raftIndex }], raftIndex);
    return mockGroups.get(shardId);
  }

  // ── Reconnection ─────────────────────────────────────────────
  describe('reconnection', () => {
    it('onPeerDisconnected registers and starts backoff', () => {
      manager.onPeerDisconnected('peer-1');
      expect(manager.peerReconnectState.has('peer-1')).toBe(true);
    });

    it('onPeerDisconnected is idempotent while reconnecting', () => {
      manager.onPeerDisconnected('peer-1');
      const first = manager.peerReconnectState.get('peer-1');
      manager.onPeerDisconnected('peer-1');
      expect(manager.peerReconnectState.get('peer-1')).toBe(first);
    });

    it('_getLocalRaftIndex returns first config id or 0', () => {
      expect((manager as any)._getLocalRaftIndex()).toBe(0);
      registerOne(1, 7);
      expect((manager as any)._getLocalRaftIndex()).toBe(7);
    });

    it('_checkReconnections no-ops without shared transport', async () => {
      await (manager as any)._checkReconnections();
      expect(manager.peerReconnectState.size).toBe(0);
    });

    it('_checkReconnections detects dead peers and reconnects', async () => {
      manager.setSharedTransport({ send: vi.fn() });
      manager.setClusterTopology({ isPeerAlive: () => false });
      registerOne(1, 1); // config.id=1, peers=[1] → no external peers
      // register a second group with a peer different from self
      manager.registerShardWithReplica(
        2,
        new MockReplica(),
        [
          { nodeId: 'n1', raftIndex: 2 },
          { nodeId: 'n2', raftIndex: 9 },
        ],
        2,
      );
      await (manager as any)._checkReconnections();
      // peer 9 is dead and not self → reconnect scheduled
      expect(manager.peerReconnectState.has('9')).toBe(true);
    });

    it('_attemptReconnect succeeds when peer alive and notifies topology', async () => {
      manager.setClusterTopology({ isPeerAlive: () => true });
      manager.peerReconnectState.set('peer-1', { peerId: 'peer-1', attempt: 0, timer: null });
      await (manager as any)._attemptReconnect('peer-1');
      expect(manager.peerReconnectState.has('peer-1')).toBe(false);
    });

    it('_attemptReconnect schedules retry on failure', () => {
      manager.setClusterTopology({ isPeerAlive: () => false });
      manager.setReconnectConfig({ maxRetries: 0, baseMs: 1, maxMs: 1 });
      manager.peerReconnectState.set('peer-1', { peerId: 'peer-1', attempt: 0, timer: null });
      vi.useFakeTimers();
      const p = (manager as any)._attemptReconnect('peer-1');
      vi.advanceTimersByTimeAsync(10);
      return p.then(() => {
        expect(manager.peerReconnectState.size).toBe(0); // maxRetries reached
      });
    });

    it('_schedulePeerReconnect stops at maxRetries with error', () => {
      manager.setReconnectConfig({ maxRetries: 0, baseMs: 1, maxMs: 1 });
      manager.peerReconnectState.set('peer-1', { peerId: 'peer-1', attempt: 0, timer: null });
      (manager as any)._schedulePeerReconnect('peer-1');
      // attempt 0 >= maxRetries 0 → deleted immediately
      expect(manager.peerReconnectState.has('peer-1')).toBe(false);
    });
  });

  // ── propose leader-election retry ────────────────────────────
  describe('propose leader-election retry', () => {
    it('retries five times then reports no leader when a forward hook is installed', async () => {
      const g = registerOne(); // config.id=1
      g._isLeader = false;
      g._leader = null; // election in progress
      manager.setEngineHooks({ forward: vi.fn() });
      vi.useFakeTimers();
      const p = manager.propose(1, { data: { sql: 'x' } });
      const assertion = expect(p).rejects.toThrow('no leader known');
      await vi.advanceTimersByTimeAsync(80);
      await assertion;
      vi.useRealTimers();
    });

    it('retries then throws when no forward hook is installed and the leader stays null', async () => {
      const g = registerOne();
      g._isLeader = false;
      g._leader = null;
      vi.useFakeTimers();
      const p = manager.propose(1, { data: { sql: 'x' } });
      const assertion = expect(p).rejects.toThrow('not the Raft leader');
      await vi.advanceTimersByTimeAsync(80);
      await assertion;
      vi.useRealTimers();
    });

    it('proposes directly when retry discovers self is leader', async () => {
      const g = registerOne(); // config.id=1
      g._isLeader = false;
      let call = 0;
      g.getLeader = vi.fn().mockImplementation(async () => {
        call++;
        return call <= 1 ? null : 1; // first null, then self
      });
      await manager.propose(1, { data: { sql: 'x' } });
      expect(g._proposeCalls.length).toBe(1);
    });

    it('forwards to another leader after retry', async () => {
      const g = registerOne();
      g._isLeader = false;
      let call = 0;
      g.getLeader = vi.fn().mockImplementation(async () => {
        call++;
        return call <= 1 ? null : 9; // first null, then remote
      });
      const forward = vi.fn().mockResolvedValue(undefined);
      manager.setEngineHooks({ forward });
      const entry = { data: { sql: 'forward me' } };
      await manager.propose(1, entry);
      expect(forward).toHaveBeenCalledWith(1, 9, entry);
    });
  });

  // ── engine-neutral write routing through public propose ─────
  describe('engine-neutral forwarding', () => {
    it('propose throws when the group is missing', async () => {
      await expect(manager.propose(999, { data: { sql: 'x' } })).rejects.toThrow('not found');
    });

    it('propose reports no leader known after the retry window', async () => {
      registerOne();
      manager.setEngineHooks({ forward: vi.fn() });
      vi.useFakeTimers();
      const p = manager.propose(1, { data: { sql: 'x' } });
      const assertion = expect(p).rejects.toThrow('no leader known');
      await vi.advanceTimersByTimeAsync(80);
      await assertion;
      vi.useRealTimers();
    });

    it('propose proposes directly when the leader is this node', async () => {
      const g = registerOne();
      g._leader = 1;
      const forward = vi.fn().mockResolvedValue(undefined);
      manager.setEngineHooks({ forward });
      const entry = { data: { sql: 'x' } };
      await manager.propose(1, entry);
      expect(g._proposeCalls).toEqual([entry]);
      expect(forward).not.toHaveBeenCalled();
    });

    it('propose refuses a remote leader when no forward hook is installed', async () => {
      const g = registerOne();
      g._leader = 9;
      await expect(manager.propose(1, { data: { sql: 'x' } })).rejects.toThrow(/not the Raft leader .*forward hook/);
    });

    it('propose hands the whole entry to the forward hook', async () => {
      const g = registerOne();
      g._leader = 9;
      const forward = vi.fn().mockResolvedValue(undefined);
      manager.setEngineHooks({ forward });
      const entry = { data: Buffer.from('opaque'), msgId: 'm-1' };
      await manager.propose(1, entry);
      expect(forward).toHaveBeenCalledWith(1, 9, entry);
      expect(g._proposeCalls).toHaveLength(0);
    });

    it('propose propagates a forward hook failure', async () => {
      const g = registerOne();
      g._leader = 9;
      const forward = vi.fn().mockRejectedValue(new Error('transport down'));
      manager.setEngineHooks({ forward });
      await expect(manager.propose(1, { data: {} })).rejects.toThrow('transport down');
    });
  });

  // ── jitter branch (adaptive disabled) ───────────────────────
  describe('adaptive disabled → jitter', () => {
    it('uses jitteredElectionTick when adaptive is off', () => {
      manager.setAdaptiveElectionTimeout(false);
      manager.registerShardWithReplica(1, new MockReplica(), [{ nodeId: 'n1', raftIndex: 1 }], 1);
      const cfg = manager.groupConfigs.get(1);
      expect(cfg.electionTick).toBeGreaterThanOrEqual(10);
      expect(manager.groupContexts.has(1)).toBe(false);
    });
  });

  // ── error catch branches ─────────────────────────────────────
  describe('error catch branches', () => {
    it('deregisterShard swallows stop error', () => {
      const g = registerOne();
      g.stop = vi.fn().mockImplementation(() => {
        throw new Error('stop fail');
      });
      expect(() => manager.deregisterShard(1)).not.toThrow();
      expect(manager.groups.has(1)).toBe(false);
    });

    it('pauseShard throws on stop error', async () => {
      const g = registerOne();
      g.stop = vi.fn().mockImplementation(() => {
        throw new Error('stop fail');
      });
      await expect(manager.pauseShard(1)).rejects.toThrow('stop fail');
    });

    it('pauseShard warns for unknown shard', async () => {
      await expect(manager.pauseShard(999)).resolves.toBeUndefined();
    });

    it('resumeShard re-init and throws on error', async () => {
      const g = registerOne();
      await manager.pauseShard(1);
      g.init = vi.fn().mockRejectedValue(new Error('init fail'));
      await expect(manager.resumeShard(1)).rejects.toThrow('init fail');
    });

    it('resumeShard warns for unknown shard', async () => {
      await expect(manager.resumeShard(999)).resolves.toBeUndefined();
    });

    it('resumeShard re-initializes a paused group', async () => {
      const g = registerOne();
      await manager.pauseShard(1);
      await manager.resumeShard(1);
      expect(g._initArgs.length).toBe(1);
    });
  });

  // ── stop cleanup ─────────────────────────────────────────────
  describe('stop cleanup', () => {
    it('_stopReconnectMonitor clears timer', () => {
      manager._startReconnectMonitor();
      expect(manager._reconnectMonitorTimer).toBeTruthy();
      (manager as any)._stopReconnectMonitor();
      expect(manager._reconnectMonitorTimer).toBeNull();
    });

    it('_startReconnectMonitor is idempotent', () => {
      manager._startReconnectMonitor();
      const t = manager._reconnectMonitorTimer;
      manager._startReconnectMonitor();
      expect(manager._reconnectMonitorTimer).toBe(t);
    });
  });
});
