import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMonotonicClock, type MonotonicClock } from '../consensus/helpers/MonotonicClock';

/**
 * RaftGroup's leader monitor measures liveness with `now - _leaderHeartbeatTs`:
 * the failover decision (campaign on timeout) and the reported
 * `lastHeartbeatMs` are both durations. `Date.now()` is not a duration source —
 * an NTP correction or a VM migration can step it backwards, making the
 * subtraction negative. A negative elapsed never exceeds the failover timeout,
 * so a dead leader is never replaced and the shard stays leaderless forever;
 * the health report shows a nonsensical heartbeat age. This is the consensus
 * layer, beneath the HA detector clamped in iteration 112.
 *
 * The fence throttle (`fencingRequest`) is the same shape of decision: it
 * subtracts two instants to decide whether a real term/quorum check must run.
 * A cached "fence passed" answer after a backwards step lets a leader that
 * lost quorum keep issuing writes, so the stamp and the read share the same
 * clamped domain.
 *
 * These cases inject a controlled epoch source through the constructor's
 * optional clock, pin the watermark with a real observation, then step the
 * source back. The watermark can only hold a maximum it has actually observed.
 * The mock adapter mirrors the HA suite's fixture so no real process or socket
 * is involved.
 */

const mockRaftAdapter: any = {
  init: vi.fn().mockResolvedValue(undefined),
  getLeader: vi.fn().mockResolvedValue(9),
  getTerm: vi.fn().mockResolvedValue(2),
  getStatus: vi.fn().mockResolvedValue({ term: '1', leader: '1' }),
  campaign: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn(),
  setApplicationSnapshotHandlers: vi.fn(),
  getRetainedLogLength: vi.fn().mockResolvedValue(0),
  getLogBounds: vi.fn().mockResolvedValue(null),
  getLogEntries: vi.fn().mockResolvedValue([]),
  getSnapshotMeta: vi.fn().mockReturnValue(null),
  getCommitIndex: vi.fn().mockResolvedValue(42),
  isLeader: vi.fn().mockResolvedValue(false),
};

vi.mock('../consensus/core/RaftAdapter', () => ({
  RaftAdapter: class MockRaftAdapter {
    static encodeSnapshotData(meta: any) {
      return Buffer.from(JSON.stringify(meta));
    }
    constructor(_config: any) {}
    init = mockRaftAdapter.init;
    getLeader = mockRaftAdapter.getLeader;
    getTerm = mockRaftAdapter.getTerm;
    getStatus = mockRaftAdapter.getStatus;
    campaign = mockRaftAdapter.campaign;
    stop = mockRaftAdapter.stop;
    setApplicationSnapshotHandlers = mockRaftAdapter.setApplicationSnapshotHandlers;
    getRetainedLogLength = mockRaftAdapter.getRetainedLogLength;
    getLogBounds = mockRaftAdapter.getLogBounds;
    getLogEntries = mockRaftAdapter.getLogEntries;
    getSnapshotMeta = mockRaftAdapter.getSnapshotMeta;
    getCommitIndex = mockRaftAdapter.getCommitIndex;
    isLeader = mockRaftAdapter.isLeader;
  },
}));

const MOCK_CONFIG = {
  id: 1,
  peers: [1, 2, 3],
  electionTick: 10,
  heartbeatTick: 2,
  tickIntervalMs: 100,
  snapshotInterval: 100,
  maxLogEntries: 0,
};
const MOCK_REPLICA = { apply: vi.fn() };
const MOCK_OUTBOX = { append: vi.fn() };

describe('RaftGroup leader-liveness wall-clock rollback', () => {
  let RaftGroup: any;
  let group: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    mockRaftAdapter.getLeader.mockResolvedValue(9);
    mockRaftAdapter.getTerm.mockResolvedValue(2);
    mockRaftAdapter.getStatus.mockResolvedValue({ term: '1', leader: '1' });
    mockRaftAdapter.getCommitIndex.mockResolvedValue(42);
    mockRaftAdapter.isLeader.mockResolvedValue(false);
    const mod = await import('../consensus/core/RaftGroup');
    RaftGroup = mod.RaftGroup;
  });

  afterEach(() => {
    if (group && typeof group.stop === 'function') group.stop();
  });

  it('RG.1 reports a clamped heartbeat age after a backwards step', async () => {
    let t = 1_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    group = new RaftGroup(0, MOCK_CONFIG, MOCK_REPLICA, MOCK_OUTBOX, undefined, undefined, undefined, undefined, {
      clock,
    });
    (group.raft as any).config = { electionTick: 10, tickIntervalMs: 100 };
    group._leaderHeartbeatTs = clock.now(); // 1_000_000, stamped in the clamped domain

    // 500 ms of real liveness passes and is observed, then the host clock steps
    // back to before the heartbeat. Under Date.now() the report reads
    // ~Date.now() - 1_000_000 (a huge epoch-scale number); the clamp holds at
    // 1_000_500, so the age is exactly 500 ms.
    t = 1_000_500;
    expect((await group.getLeaderHealth()).lastHeartbeatMs).toBe(500); // pins watermark
    t = 950_000;
    const h = await group.getLeaderHealth();
    expect(h.lastHeartbeatMs).toBe(500);
    expect(h.healthy).toBe(true); // 500 ms < 2 000 ms failover window
  });

  it('RG.2 stamps peer-activity heartbeats in the clamped domain', async () => {
    let t = 2_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    group = new RaftGroup(0, MOCK_CONFIG, MOCK_REPLICA, MOCK_OUTBOX, undefined, undefined, undefined, undefined, {
      clock,
    });
    (group.raft as any).config = { electionTick: 10, tickIntervalMs: 100 };
    (group.raft as any).node = { getLeaderId: () => 2 }; // peer 2 is the leader

    // A live leader heartbeat arrives at 2_000_000 and is stamped through the
    // clock. The host then steps back; a later heartbeat from a stale epoch
    // must not rewind the stamp.
    group.reportPeerActivity('2');
    expect(group._leaderHeartbeatTs).toBe(2_000_000);

    t = 2_000_400;
    group.reportPeerActivity('2'); // observe the peak, stamp 2_000_400
    expect(group._leaderHeartbeatTs).toBe(2_000_400);

    t = 1_900_000; // backwards step
    group.reportPeerActivity('2');
    expect(group._leaderHeartbeatTs).toBe(2_000_400); // held at the watermark
  });

  it('RG.3 still campaigns after a backwards step when elapsed genuinely passed', async () => {
    let t = 3_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    group = new RaftGroup(0, MOCK_CONFIG, MOCK_REPLICA, MOCK_OUTBOX, undefined, undefined, undefined, undefined, {
      clock,
    });
    const campaign = vi.fn().mockResolvedValue(undefined);
    (group.raft as any).node = { campaign };
    mockRaftAdapter.getStatus.mockResolvedValue({ term: '1', leader: '0' }); // no refresh
    group._leaderHeartbeatTs = clock.now(); // 3_000_000
    (group.raft as any).config = { electionTick: 10, tickIntervalMs: 100 };

    // More than the 2 s failover window elapses and is observed, then the host
    // steps back below the heartbeat stamp. The clamp keeps elapsed positive,
    // so the campaign still fires for the genuinely dead leader.
    t = 3_003_000;
    await group.getLeaderHealth(); // observe 3_003_000, lifting the watermark
    t = 2_900_000;
    group.startLeaderMonitor(50);
    await vi.waitFor(() => expect(campaign).toHaveBeenCalled());
    group.stopLeaderMonitor();
  });

  // The fence throttle is the same shape of duration decision: `now - lastCheck`
  // has to measure elapsed time, not the distance between two wall-clock
  // readings. A backwards step under raw Date.now() makes that difference
  // negative, so the throttle stays "inside the interval" forever and a node
  // that has lost quorum keeps reusing its old "fence passed" answer. These
  // cases pin the watermark with real observations only — the injected epoch
  // source moves, never Date.now() or a fake timer.

  it('RG.4 re-runs the fence after a backwards wall-clock step', async () => {
    const T0 = Date.now();
    let t = T0;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    group = new RaftGroup(0, MOCK_CONFIG, MOCK_REPLICA, MOCK_OUTBOX, undefined, undefined, undefined, undefined, {
      clock,
    });
    (group.raft as any).config = { peers: [1, 2, 3], electionTick: 10, tickIntervalMs: 100 };

    // One live peer is a majority, and a forced check stamps the first fence
    // in the clamped domain at T0.
    group.reportPeerActivity('2');
    expect(await group.fencingRequest(true)).toBe(true);
    expect(mockRaftAdapter.getTerm).toHaveBeenCalledTimes(1);

    // More than the 10 s throttle interval really passes and is observed,
    // lifting the watermark; only then does the host clock step backwards.
    t = T0 + group._fencingInterval + 500;
    group.reportPeerActivity('3');
    t = T0 - 5_000;

    // Under raw Date.now() the delta is ~0 ms, so the cached answer is returned
    // and getTerm stays at one call. With the clamped clock the watermark is
    // already past the interval and a fresh term/quorum check runs.
    expect(await group.fencingRequest(false)).toBe(true);
    expect(mockRaftAdapter.getTerm).toHaveBeenCalledTimes(2);
  });

  it('RG.5 observes a stale term after the step instead of reusing the cached fence', async () => {
    const T0 = Date.now();
    let t = T0;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    group = new RaftGroup(0, MOCK_CONFIG, MOCK_REPLICA, MOCK_OUTBOX, undefined, undefined, undefined, undefined, {
      clock,
    });
    (group.raft as any).config = { peers: [1, 2, 3], electionTick: 10, tickIntervalMs: 100 };

    group.reportPeerActivity('2');
    expect(await group.fencingRequest(true)).toBe(true);

    // The quorum has moved on while the host clock went back. A real check
    // sees term 1 < the observed term 2 and refuses to keep writing.
    mockRaftAdapter.getTerm.mockResolvedValue(1);
    t = T0 + group._fencingInterval + 500;
    group.reportPeerActivity('3');
    t = T0 - 5_000;

    expect(await group.fencingRequest(false)).toBe(false);
    expect(mockRaftAdapter.getTerm).toHaveBeenCalledTimes(2);
  });

  it('RG.6 still throttles a check inside the interval', async () => {
    const T0 = Date.now();
    const t = T0;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    group = new RaftGroup(0, MOCK_CONFIG, MOCK_REPLICA, MOCK_OUTBOX, undefined, undefined, undefined, undefined, {
      clock,
    });
    (group.raft as any).config = { peers: [1, 2, 3], electionTick: 10, tickIntervalMs: 100 };

    group.reportPeerActivity('2');
    expect(await group.fencingRequest(true)).toBe(true);

    // No observation crossed the interval, so the cached result stands in
    // either clock domain. This guard detects a fix that simply drops the
    // throttle instead of measuring it correctly.
    expect(await group.fencingRequest(false)).toBe(true);
    expect(mockRaftAdapter.getTerm).toHaveBeenCalledTimes(1);
  });
});
