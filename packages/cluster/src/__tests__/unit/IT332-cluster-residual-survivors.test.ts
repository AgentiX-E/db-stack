/**
 * IT-332 — the residual cluster survivors outside the transport.
 *
 * Eleven small files still carried one to nine survivors each after IT-329 and
 * IT-331: a timeout option, a partition dedup that repeated an earlier refusal, a
 * control-plane name guard, a rollout fallback, a closed-timestamp tie, three
 * fencing-token spellings, a leader-id match, a health composition option and the
 * storage's checkpoint, guard, group-commit timer and compaction boundary.
 *
 * Leaves the seven remaining survivors as the equivalents argued in
 * `docs/maturity.md`: the rollout array initialiser filtered out by role, the
 * `>= 1` / `> 1` boundary where both answers are 1, the control-plane tie-break
 * that unique group ids can never take, and the storage's compaction target and
 * absent-row parse that answer identically on the paths that can reach them.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { raftAdapterPort } from '../../consensus/decisions/RaftDecisionLog';
import { RaftFaultTranslator } from '../../assemblers/chaos/RaftFaultTranslator';
import { clusterControlPort } from '../../assemblers/control/ClusterControlPort';
import { ClusterRolloutPlanner } from '../../assemblers/rollout/ClusterRolloutPlanner';
import { ClosedTimestampTracker } from '../../consensus/core/ClosedTimestamp';
import { parseFencingToken, stampFencingTokenOnEntry } from '../../consensus/fencing/FencingToken';
import { LogicalPrimaryResolver, resolveLogicalPrimary } from '../../consensus/routing/LogicalPrimaryResolver';
import { createClusterHealth } from '../../observability/ClusterHealth';
import { SqliteStorage } from '../../consensus/storage/SqliteStorage';
import type { ClusterMember } from '../../assemblers/interfaces/index.js';

const tempDirs: string[] = [];

function tempDb(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `it332-${label}-`));
  tempDirs.push(dir);
  return path.join(dir, 'raft.db');
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe('IT-332 — decision log adapter budget', () => {
  it('gives up when the configured applied budget expires, not after the default', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => 0);
    const adapter = {
      propose: vi.fn(async () => ({ index: '1', term: '1' })),
      getAppliedIndex: read,
      isLeader: vi.fn(async () => true),
      getLeader: vi.fn(async () => 1),
    };
    const port = raftAdapterPort(adapter as never, { appliedTimeoutMs: 25 });
    let rejected = false;
    const waiting = port.waitForApplied(9).catch(() => {
      rejected = true;
    });
    void waiting;

    await vi.advanceTimersByTimeAsync(30);
    await Promise.resolve();

    expect(rejected).toBe(true);
    expect(read.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('IT-332 — fault translation refuses every unknown group id once', () => {
  const translator = new RaftFaultTranslator();
  const members: ClusterMember[] = [
    { id: 'n1', role: 'leader' },
    { id: 'n2', role: 'follower' },
    { id: 'n3', role: 'follower' },
  ];
  const fault = (targets: string[], config: Record<string, unknown> = {}) =>
    ({ type: 'network-partition', targets, durationMs: 1_000, config }) as never;

  it('keeps every unknown group id in the refusal, joined in order', () => {
    const result = translator.translate(fault(['n1'], { groups: [['n1'], ['n8', 'n7']] }), members);
    expect(result.refusal).toBe('no member matches target(s) n8, n7');
    expect(result.unknownTargets).toEqual(['n8', 'n7']);
    expect(result.instructions).toEqual([]);
  });
});

describe('IT-332 — control-plane names', () => {
  it('never asks the manager for a group whose name is not canonical', async () => {
    const getGroup = vi.fn(() => undefined);
    const manager = {
      getLocalShardIds: () => [],
      getGroup,
      getPeerDataPorts: () => new Map(),
      getLocalDataPort: () => 0,
    };
    const port = clusterControlPort({ manager: manager as never });

    await expect(port.group!('01')).resolves.toBeNull();
    await expect(port.leader!('1e0')).resolves.toBeNull();
    expect(getGroup).not.toHaveBeenCalled();
  });
});

describe('IT-332 — rollout percentage fallback', () => {
  it('treats a non-number batchSize as the 20 % default even when it compares greater than zero', () => {
    const members: ClusterMember[] = [
      { id: 'n1', role: 'leader' },
      { id: 'n2', role: 'follower' },
      { id: 'n3', role: 'follower' },
      { id: 'n4', role: 'follower' },
    ];
    const plan = new ClusterRolloutPlanner().plan({
      nodes: ['n1', 'n2', 'n3', 'n4'],
      members,
      batchStrategy: 'percentage',
      batchSize: '50' as never,
    });

    // 20 % of four rounds to one; the string "50" would have coerced to 50 %.
    expect(plan.requestedBatchSize).toBe(1);
  });
});

describe('IT-332 — closed timestamp observation order', () => {
  it('accepts a newer index even when its delivery time is older than the last one', () => {
    const tracker = new ClosedTimestampTracker();
    expect(tracker.observe(1, 100)).toBe(true);
    expect(tracker.observe(2, 50)).toBe(true);
    expect(tracker.latest()).toEqual({ index: 2, observedAt: 50 });
  });
});

describe('IT-332 — fencing token spellings', () => {
  it('names the inner reason when a token is malformed', () => {
    expect(() => stampFencingTokenOnEntry({ fencingToken: 'nope' }, 4, 91)).toThrow(/is "term\/index"/);
  });

  it('refuses leading zeros and trailing characters on either coordinate', () => {
    for (const raw of ['01/2', '1/02', '1a/2', '1/2a', '+1/2', '1/+2']) {
      expect(() => parseFencingToken(raw), raw).toThrow(/unsigned decimals/);
    }
  });
});

describe('IT-332 — leader id matching strictness', () => {
  it('does not let a string leader id alias its node-<id> member name', () => {
    const result = resolveLogicalPrimary('primary', {
      leaderId: '2',
      members: [{ id: 'node-2', role: 'leader' }],
    });
    expect(result.resolved).toBe(false);
    expect(result.reason).toBe('leader-not-a-member');
  });

  it('reports changed false for a resolution that is absent', async () => {
    const resolver = new LogicalPrimaryResolver('primary', {
      leader: async () => null,
      members: async () => [],
    });
    const result = await resolver.resolve();
    expect(result.resolved).toBe(false);
    expect(result.changed).toBe(false);
    expect(result.epoch).toBe(0);
  });
});

describe('IT-332 — cluster health probe options', () => {
  it('passes the configured probe timeout and timer through to the probe', async () => {
    const timers: Array<() => void> = [];
    const timer = {
      setTimeout: vi.fn((fn: () => void, _ms: number) => {
        timers.push(fn);
        return timers.length;
      }),
      clearTimeout: vi.fn(),
    };
    const { health } = createClusterHealth({ probeTimeoutMs: 7, timer });
    health.markStartupComplete();
    health.register('slow', () => new Promise(() => {}));

    const pending = health.readiness();
    expect(timer.setTimeout).toHaveBeenCalledWith(expect.any(Function), 7);
    timers[0]!();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('probe timed out after 7ms');
  });
});

describe('IT-332 — storage residuals', () => {
  it('checkpoints the WAL in PASSIVE mode when closing', () => {
    const storage = new SqliteStorage({ file: tempDb('close') });
    storage.open();
    const spy = vi.spyOn(storage, 'checkpoint');

    storage.close();

    expect(spy).toHaveBeenCalledWith('PASSIVE');
  });

  it('answers stats on a closed storage with the not-open error even when the term reader is stubbed', () => {
    const storage = new SqliteStorage({ file: tempDb('stats') });
    storage.open();
    storage.close();
    vi.spyOn(storage as never as { getTerm: () => number }, 'getTerm').mockReturnValue(0);

    expect(() => storage.stats()).toThrow(/Database not open/);
  });

  it('arms one unreffed group-commit timer for consecutive fsync requests', async () => {
    const storage = new SqliteStorage({ file: tempDb('group') });
    storage.open();
    (storage as never as { groupCommitMaxDelayMs: number }).groupCommitMaxDelayMs = 400;

    const first = storage.requestFsync();
    await vi.waitFor(() => expect((storage as never as { groupCommitTimer: unknown }).groupCommitTimer).not.toBeNull());
    const timer = (storage as never as { groupCommitTimer: NodeJS.Timeout }).groupCommitTimer;
    expect(timer.hasRef()).toBe(false);

    const second = storage.requestFsync();
    await vi.waitFor(() =>
      expect((storage as never as { groupCommitQueue: unknown[] }).groupCommitQueue.length).toBe(2),
    );
    expect((storage as never as { groupCommitTimer: unknown }).groupCommitTimer).toBe(timer);

    await Promise.all([first, second]);
    storage.close();
  });
});
