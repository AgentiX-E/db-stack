/**
 * IT-160 — a compacted range reports snapshotAvailable instead of empty.
 *
 * Contract (docs/api-reference.md:228-231): requestForLearner() "when the
 * requested range is already compacted it reports snapshotAvailable: true
 * instead of pretending the range is empty". The prior implementation only
 * consulted snapshotExists() (getSnapshotMeta() !== null), so a compacted log
 * whose snapshot metadata had not been refreshed reported an empty window.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRaftAdapter: any = {
  init: vi.fn().mockResolvedValue(undefined),
  propose: vi.fn().mockResolvedValue({ index: '10', term: '1' }),
  proposeAndWait: vi.fn().mockResolvedValue({ index: '10', term: '1' }),
  isLeader: vi.fn().mockResolvedValue(true),
  getLeader: vi.fn().mockResolvedValue(1),
  getTerm: vi.fn().mockResolvedValue(1),
  getProgress: vi.fn().mockResolvedValue({ commit: 5, applied: 5, lastLog: 5 }),
  getAppliedIndex: vi.fn().mockResolvedValue(5),
  setApplicationSnapshotHandlers: vi.fn(),
  getStatus: vi.fn().mockResolvedValue({ term: '1', lead: '1' }),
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
    constructor(_config: any) {}
    init = mockRaftAdapter.init;
    propose = mockRaftAdapter.propose;
    proposeAndWait = mockRaftAdapter.proposeAndWait;
    isLeader = mockRaftAdapter.isLeader;
    getLeader = mockRaftAdapter.getLeader;
    getTerm = mockRaftAdapter.getTerm;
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
  RaftAdapter__encodeSnapshotData: (meta: any) => Buffer.from(JSON.stringify(meta)),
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

describe('IT-160: compacted range reports snapshotAvailable', () => {
  let RaftGroup: any;
  let group: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const mod = await import('../../consensus/core/RaftGroup');
    RaftGroup = mod.RaftGroup;
    group = new RaftGroup(0, MOCK_CONFIG, { apply: vi.fn() }, { append: vi.fn() });
  });

  it('reports snapshotAvailable when the requested index precedes the retained window', async () => {
    // Compaction truncated the log but snapshot metadata was not refreshed —
    // a state RaftAdapter.compactLogs() can leave behind.
    mockRaftAdapter.getLogBounds.mockResolvedValue({ firstIndex: 100, lastIndex: 120, lastTerm: 5 });
    mockRaftAdapter.getLogEntries.mockResolvedValue([]);
    mockRaftAdapter.getSnapshotMeta.mockReturnValue(null);

    const res = await group.requestForLearner(10);
    expect(res.entries).toEqual([]);
    expect(res.snapshotAvailable).toBe(true);
  });

  it('reports snapshotAvailable when a snapshot exists (CONTROL)', async () => {
    mockRaftAdapter.getLogBounds.mockResolvedValue({ firstIndex: 5, lastIndex: 7, lastTerm: 2 });
    mockRaftAdapter.getLogEntries.mockResolvedValue([]);
    mockRaftAdapter.getSnapshotMeta.mockReturnValue({ index: 7, term: 2 });

    const res = await group.requestForLearner(6);
    expect(res.snapshotAvailable).toBe(true);
  });

  it('does not claim a snapshot for an in-window empty read (CONTROL)', async () => {
    mockRaftAdapter.getLogBounds.mockResolvedValue({ firstIndex: 5, lastIndex: 7, lastTerm: 2 });
    mockRaftAdapter.getLogEntries.mockResolvedValue([]);
    mockRaftAdapter.getSnapshotMeta.mockReturnValue(null);

    const res = await group.requestForLearner(6);
    expect(res.snapshotAvailable).toBe(false);
  });
});
