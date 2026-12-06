/**
 * The committed position must reach the replica on every apply.
 *
 * IT-141: RaftGroup.init's applyHandler parsed the entry and applied it as-is,
 * but the writer cannot stamp its own future log index — the authoritative
 * index/term arrive in the Raft callback. EngineBackedReplica rejects an apply
 * without a valid index, so every write through RaftGroupManager silently
 * failed to apply while Raft still reported it committed. These cases pin the
 * injection at the unit level so it cannot drift again.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

let capturedApplyHandler: ((data: string, index?: number, term?: number) => Promise<void>) | null = null;

const mockRaftAdapter: any = {
  init: vi.fn(async (applyHandler: any) => {
    capturedApplyHandler = applyHandler;
  }),
  propose: vi.fn().mockResolvedValue({ index: '5', term: '2' }),
  isLeader: vi.fn().mockResolvedValue(true),
  getLeader: vi.fn().mockResolvedValue(1),
  getTerm: vi.fn().mockResolvedValue(2),
  getCommitIndex: vi.fn().mockResolvedValue(4),
  getProgress: vi.fn().mockResolvedValue({ commit: 5, applied: 5, lastLog: 5 }),
  getAppliedIndex: vi.fn().mockResolvedValue(5),
  setApplicationSnapshotHandlers: vi.fn(),
  getStatus: vi.fn().mockResolvedValue({ term: '2', lead: '1' }),
  getRetainedLogLength: vi.fn().mockResolvedValue(0),
  getLogBounds: vi.fn().mockResolvedValue(null),
  getLogEntries: vi.fn().mockResolvedValue([]),
  getSnapshotMeta: vi.fn().mockReturnValue(null),
  requestSnapshot: vi.fn().mockResolvedValue(null),
  stop: vi.fn(),
  setForceLeader: vi.fn(),
  campaign: vi.fn().mockResolvedValue(undefined),
  step: vi.fn().mockResolvedValue(undefined),
  read: vi.fn().mockResolvedValue([]),
  addLearner: vi.fn().mockResolvedValue(true),
  transferLeadership: vi.fn().mockResolvedValue(undefined),
};

vi.mock('../../consensus/core/RaftAdapter', () => ({
  RaftAdapter: class MockRaftAdapter {
    static encodeSnapshotData(meta: any) {
      return Buffer.from(JSON.stringify(meta));
    }
    constructor(_config: any) {}
    init = mockRaftAdapter.init;
    propose = mockRaftAdapter.propose;
    isLeader = mockRaftAdapter.isLeader;
    getLeader = mockRaftAdapter.getLeader;
    getTerm = mockRaftAdapter.getTerm;
    getCommitIndex = mockRaftAdapter.getCommitIndex;
    getProgress = mockRaftAdapter.getProgress;
    getAppliedIndex = mockRaftAdapter.getAppliedIndex;
    setApplicationSnapshotHandlers = mockRaftAdapter.setApplicationSnapshotHandlers;
    getStatus = mockRaftAdapter.getStatus;
    getRetainedLogLength = mockRaftAdapter.getRetainedLogLength;
    getLogBounds = mockRaftAdapter.getLogBounds;
    getLogEntries = mockRaftAdapter.getLogEntries;
    getSnapshotMeta = mockRaftAdapter.getSnapshotMeta;
    requestSnapshot = mockRaftAdapter.requestSnapshot;
    stop = mockRaftAdapter.stop;
    setForceLeader = mockRaftAdapter.setForceLeader;
    campaign = mockRaftAdapter.campaign;
    step = mockRaftAdapter.step;
    read = mockRaftAdapter.read;
    addLearner = mockRaftAdapter.addLearner;
    transferLeadership = mockRaftAdapter.transferLeadership;
  },
}));

const CONFIG = {
  id: 1,
  peers: [1, 2, 3],
  electionTick: 10,
  heartbeatTick: 2,
  tickIntervalMs: 100,
  snapshotInterval: 100,
  maxLogEntries: 0,
};

describe('RaftGroup — committed position reaches the replica', () => {
  let RaftGroupCtor: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    capturedApplyHandler = null;
    vi.resetModules();
    RaftGroupCtor = (await import('../../consensus/core/RaftGroup')).RaftGroup;
  });

  it('injects the authoritative index and term into an entry that carries neither', async () => {
    const apply = vi.fn().mockResolvedValue(undefined);
    const replica = { apply, query: vi.fn() };
    const group = new RaftGroupCtor(1, CONFIG, replica, { append: vi.fn() }) as any;
    await group.init();

    await capturedApplyHandler!(JSON.stringify({ command: 'kv', data: 'opaque' }), 42, 7);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]![0]).toMatchObject({ index: 42, term: 7, command: 'kv', data: 'opaque' });
  });

  it('does not overwrite a position the transport already supplied', async () => {
    const apply = vi.fn().mockResolvedValue(undefined);
    const replica = { apply, query: vi.fn() };
    const group = new RaftGroupCtor(1, CONFIG, replica, { append: vi.fn() }) as any;
    await group.init();

    await capturedApplyHandler!(JSON.stringify({ index: 9, term: 3, data: 'x' }), 42, 7);

    expect(apply.mock.calls[0]![0]).toMatchObject({ index: 9, term: 3 });
  });
});
