/**
 * IT-395 — the live Raft rollout profile.
 *
 * `createClusterRollingUpgrade` reads membership, the leader and the majority
 * ledger from a live Raft group and assembles the planner, the quorum health
 * check and the controller around them. The cases pin what a host no longer has
 * to wire: names and zones derived from the committed configuration, a quorum
 * verdict that trusts only live `majorityEvidence()` and a leader, and the
 * default plan shape.
 */

import { describe, expect, it } from 'vitest';

import type { ClusterMember } from '../../interfaces/index.js';
import {
  CLUSTER_QUORUM_CHECK,
  createClusterRollingUpgrade,
  raftGroupMemberSource,
  raftQuorumHealthCheck,
  type RaftRolloutGroup,
} from '../ClusterRollingUpgrade.js';

interface MutableGroup {
  group: RaftRolloutGroup;
  setMembership(voters: readonly number[], learners: readonly number[]): void;
  setLeader(leader: number | null): void;
  setEvidence(known: boolean, inMajority: boolean): void;
  failMembership(error: Error): void;
}

function liveGroup(): MutableGroup {
  let membership = { voters: [1, 2, 3], learners: [4] };
  let leader: number | null = 2;
  let known = true;
  let inMajority = true;
  let failure: Error | null = null;
  return {
    group: {
      getRaftAdapter: () => ({
        getMembership: async () => {
          if (failure !== null) throw failure;
          return { voters: [...membership.voters], learners: [...membership.learners] };
        },
      }),
      getLeader: async () => leader,
      majorityEvidence: () => ({ known, inMajority }),
    },
    setMembership: (voters, learners) => {
      membership = { voters: [...voters], learners: [...learners] };
    },
    setLeader: (next) => {
      leader = next;
    },
    setEvidence: (nextKnown, nextInMajority) => {
      known = nextKnown;
      inMajority = nextInMajority;
    },
    failMembership: (error) => {
      failure = error;
    },
  };
}

const instantSleep = (): Promise<void> => Promise.resolve();

const healthyDrain = { timeoutMs: 100, waitForInflight: false, connectionDrainMs: 1 };
const requestDrain = { timeoutMs: 250, waitForInflight: true, connectionDrainMs: 2 };

describe('IT-395 · raftGroupMemberSource', () => {
  it('maps voters and learners with the configured naming and zones', async () => {
    const live = liveGroup();
    const source = raftGroupMemberSource({
      group: live.group,
      nameOf: (raftId) => `n${raftId}`,
      zoneOf: (raftId) => (raftId % 2 === 0 ? 'b' : 'a'),
    });

    expect(await source()).toEqual<ClusterMember[]>([
      { id: 'n1', role: 'follower', zone: 'a' },
      { id: 'n2', role: 'leader', zone: 'b' },
      { id: 'n3', role: 'follower', zone: 'a' },
      { id: 'n4', role: 'learner', zone: 'b' },
    ]);
  });

  it('defaults names to node-<id>, omits an absent zone and falls back from an empty name', async () => {
    const live = liveGroup();
    live.setMembership([1, 2], [3]);
    live.setLeader(1);

    const defaults = raftGroupMemberSource({ group: live.group });
    const defaultMembers = await defaults();
    expect(defaultMembers).toEqual<ClusterMember[]>([
      { id: 'node-1', role: 'leader' },
      { id: 'node-2', role: 'follower' },
      { id: 'node-3', role: 'learner' },
    ]);
    for (const member of defaultMembers) expect('zone' in member).toBe(false);

    const emptyName = raftGroupMemberSource({
      group: live.group,
      nameOf: (raftId) => (raftId === 1 ? '' : `n${raftId}`),
      zoneOf: () => undefined,
    });
    const emptyMembers = await emptyName();
    expect(emptyMembers).toEqual<ClusterMember[]>([
      { id: 'node-1', role: 'leader' },
      { id: 'n2', role: 'follower' },
      { id: 'n3', role: 'learner' },
    ]);
    for (const member of emptyMembers) expect('zone' in member).toBe(false);
  });

  it('re-reads the live configuration on every call', async () => {
    const live = liveGroup();
    const source = raftGroupMemberSource({ group: live.group });

    expect((await source()).map((member) => member.role)).toEqual(['follower', 'leader', 'follower', 'learner']);

    live.setMembership([1, 2, 3], [4, 5]);
    live.setLeader(null);
    expect(await source()).toEqual<ClusterMember[]>([
      { id: 'node-1', role: 'follower' },
      { id: 'node-2', role: 'follower' },
      { id: 'node-3', role: 'follower' },
      { id: 'node-4', role: 'learner' },
      { id: 'node-5', role: 'learner' },
    ]);
  });

  it('propagates a membership read failure', async () => {
    const live = liveGroup();
    live.failMembership(new Error('membership unavailable'));
    const source = raftGroupMemberSource({ group: live.group });

    await expect(source()).rejects.toThrow('membership unavailable');
  });
});

describe('IT-395 · raftQuorumHealthCheck', () => {
  it('treats the snapshot as live when no probe is supplied and passes on live evidence', async () => {
    const live = liveGroup();
    const check = raftQuorumHealthCheck({ group: live.group });

    const health = await check('n2');

    expect(health.healthy).toBe(true);
    expect(health.nodes).toHaveLength(4);
    const leader = health.nodes.find((node) => node.details?.['role'] === 'leader');
    expect(leader).toMatchObject({
      healthy: true,
      details: { nodeId: 'node-2', role: 'leader', alive: true },
    });
    expect(health.nodes.every((node) => typeof node.checkedAt === 'number')).toBe(true);
    expect(typeof health.evaluatedAt).toBe('number');
  });

  it.each([
    ['unknown evidence', false, true],
    ['not in the majority', true, false],
  ])('fails when the majority ledger says %s', async (_label, known, inMajority) => {
    const live = liveGroup();
    live.setEvidence(known, inMajority);
    const check = raftQuorumHealthCheck({ group: live.group });

    expect((await check('node-2')).healthy).toBe(false);
  });

  it('fails without a leader even when the evidence and voters are healthy', async () => {
    const live = liveGroup();
    live.setLeader(null);
    const check = raftQuorumHealthCheck({ group: live.group });

    const health = await check('node-1');

    expect(health.healthy).toBe(false);
    expect(health.nodes.some((node) => node.details?.['role'] === 'leader')).toBe(false);
  });

  it('requires a live voter majority and counts learners out of it', async () => {
    const live = liveGroup();
    const votersBelow = raftQuorumHealthCheck({
      group: live.group,
      isAlive: async (member) => member.id === 'node-1' || member.role === 'learner',
    });

    const below = await votersBelow('node-1');
    expect(below.healthy).toBe(false);
    expect(below.nodes.filter((node) => node.healthy)).toHaveLength(2);

    const withMajority = raftQuorumHealthCheck({
      group: live.group,
      isAlive: (member) => member.id === 'node-1' || member.id === 'node-2' || member.role === 'learner',
    });
    expect((await withMajority('node-1')).healthy).toBe(true);
  });

  it('fails a learner-only or empty voter set', async () => {
    const live = liveGroup();
    live.setMembership([], [4]);
    live.setLeader(4);
    const check = raftQuorumHealthCheck({ group: live.group });

    const health = await check('node-4');

    expect(health.healthy).toBe(false);
    expect(health.nodes).toHaveLength(1);
    expect(health.nodes[0]!.details).toMatchObject({ nodeId: 'node-4', role: 'learner', alive: true });
  });
});

describe('IT-395 · createClusterRollingUpgrade', () => {
  it('assembles the planner, controller and check and reads live members', async () => {
    const live = liveGroup();
    const profile = createClusterRollingUpgrade({ group: live.group });

    expect(profile.healthCheckName).toBe(CLUSTER_QUORUM_CHECK);
    expect(profile.healthCheck).toBeTypeOf('function');
    expect(profile.members).toBeTypeOf('function');
    expect(profile.planFor).toBeTypeOf('function');
    expect(profile.orchestrator.getPhase()).toBe('idle');

    const members = await profile.members();
    expect(members.map((member) => member.id)).toEqual(['node-1', 'node-2', 'node-3', 'node-4']);
    members.pop();
    expect(await profile.members()).toHaveLength(4);

    live.setMembership([1, 2], []);
    live.setLeader(1);
    expect(await profile.members()).toEqual<ClusterMember[]>([
      { id: 'node-1', role: 'leader' },
      { id: 'node-2', role: 'follower' },
    ]);
  });

  it('fills a plan from the live members with one-by-one defaults and the quorum gate', async () => {
    const live = liveGroup();
    const profile = createClusterRollingUpgrade({ group: live.group });

    const plan = await profile.planFor({ id: 'p1', name: 'defaults', targetVersion: '2.0.0' });

    expect(plan).toStrictEqual({
      id: 'p1',
      name: 'defaults',
      targetVersion: '2.0.0',
      nodes: ['node-1', 'node-2', 'node-3', 'node-4'],
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'on_first_failure',
      healthCheckNames: [CLUSTER_QUORUM_CHECK],
    });
    expect('drain' in plan).toBe(false);
  });

  it('carries every request override and removes duplicate health checks', async () => {
    const live = liveGroup();
    const profile = createClusterRollingUpgrade({
      group: live.group,
      nameOf: (raftId) => `n${raftId}`,
      zoneOf: (raftId) => (raftId === 1 ? 'a' : undefined),
      isAlive: (member) => member.id !== 'n4',
      drain: healthyDrain,
    });

    const plan = await profile.planFor({
      id: 'p2',
      name: 'overrides',
      targetVersion: '3.0.0',
      nodes: ['n1', 'n2'],
      batchStrategy: 'fixed_size',
      batchSize: 2,
      canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: [] },
      rollbackTrigger: 'on_batch_threshold',
      batchFailureThreshold: 0.5,
      drain: requestDrain,
      preScript: 'pre',
      postScript: 'post',
      allowInfeasible: true,
      maxDurationMs: 10_000,
      upgradeTimeoutMs: 5_000,
      upgradePollIntervalMs: 25,
      healthCheckNames: ['custom', CLUSTER_QUORUM_CHECK, 'custom', 'second'],
    });

    expect(plan).toStrictEqual({
      id: 'p2',
      name: 'overrides',
      targetVersion: '3.0.0',
      nodes: ['n1', 'n2'],
      batchStrategy: 'fixed_size',
      batchSize: 2,
      canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: [] },
      rollbackTrigger: 'on_batch_threshold',
      batchFailureThreshold: 0.5,
      drain: requestDrain,
      preScript: 'pre',
      postScript: 'post',
      allowInfeasible: true,
      maxDurationMs: 10_000,
      upgradeTimeoutMs: 5_000,
      upgradePollIntervalMs: 25,
      healthCheckNames: [CLUSTER_QUORUM_CHECK, 'custom', 'second'],
    });
    expect(await profile.members()).toEqual<ClusterMember[]>([
      { id: 'n1', role: 'follower', zone: 'a' },
      { id: 'n2', role: 'leader' },
      { id: 'n3', role: 'follower' },
      { id: 'n4', role: 'learner' },
    ]);
    const health = await profile.healthCheck('n1');
    expect(health.healthy).toBe(true);
    expect(health.nodes.find((node) => node.details?.['nodeId'] === 'n4')).toMatchObject({
      healthy: false,
      details: { nodeId: 'n4', role: 'learner', alive: false },
    });
  });

  it('applies the profile drain when a request does not override it', async () => {
    const live = liveGroup();
    const profile = createClusterRollingUpgrade({ group: live.group, drain: healthyDrain });

    const plan = await profile.planFor({ id: 'p3', name: 'profile drain', targetVersion: '2.0.0' });

    expect(plan.drain).toStrictEqual(healthyDrain);
  });

  it('runs a plan through the orchestrator with the live quorum check and hooks', async () => {
    const live = liveGroup();
    const hookCalls: string[] = [];
    const profile = createClusterRollingUpgrade({
      group: live.group,
      nameOf: (raftId) => `n${raftId}`,
      isAlive: (member) => Promise.resolve(member.id !== 'n4'),
      minBakeMs: 0,
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      clock: { now: () => 1_000 },
      hooks: {
        pre: (context) => {
          hookCalls.push(`pre:${context.planId}`);
        },
        post: (context) => {
          hookCalls.push(`post:${context.planId}`);
        },
      },
    });

    const plan = await profile.planFor({
      id: 'p4',
      name: 'live rollout',
      targetVersion: '2.0.0',
      nodes: ['n1', 'n2', 'n3'],
      preScript: 'pre',
      postScript: 'post',
    });

    const stats = await profile.orchestrator.execute(plan);

    expect(stats.phase).toBe('completed');
    expect(profile.orchestrator.getBatches().map((batch) => batch.nodes.map((node) => node.nodeId))).toEqual([
      ['n1'],
      ['n3'],
      ['n2'],
    ]);
    expect(hookCalls).toContain('pre:p4');
    expect(hookCalls.some((call) => call.startsWith('post:'))).toBe(true);
  });

  it('forwards the bake floor, sleep, clock and probe into the assembled orchestrator', async () => {
    const live = liveGroup();
    const sleeps: number[] = [];
    let clockReads = 0;
    const profile = createClusterRollingUpgrade({
      group: live.group,
      nameOf: (raftId) => `n${raftId}`,
      minBakeMs: 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      probe: { reportedVersion: async () => '2.0.0' },
      clock: {
        now: () => {
          clockReads += 1;
          return 1_000;
        },
      },
    });

    const plan = await profile.planFor({
      id: 'p6',
      name: 'canary',
      targetVersion: '2.0.0',
      nodes: ['n1', 'n2', 'n3'],
      batchStrategy: 'one_by_one',
      canary: { fraction: 0.34, bakeTimeMs: 5, requiredChecks: [] },
    });

    const stats = await profile.orchestrator.execute(plan);

    expect(stats.phase).toBe('completed');
    expect(sleeps).toContain(5);
    expect(clockReads).toBeGreaterThan(0);
  });

  it('exposes a controller over the same assembled orchestrator', async () => {
    const live = liveGroup();
    const profile = createClusterRollingUpgrade({
      group: live.group,
      nameOf: (raftId) => `n${raftId}`,
      minBakeMs: 0,
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });

    const plan = await profile.planFor({
      id: 'p5',
      name: 'controller rollout',
      targetVersion: '2.0.0',
      nodes: ['n1', 'n2', 'n3'],
    });
    const started = profile.controller.start(plan);
    expect(started.planId).toBe('p5');

    await new Promise((resolve) => setTimeout(resolve, 10));
    const status = profile.controller.get('p5');
    expect(status).toMatchObject({ planId: 'p5', phase: 'completed', totalNodes: 3, upgradedNodes: 3 });
  });
});
