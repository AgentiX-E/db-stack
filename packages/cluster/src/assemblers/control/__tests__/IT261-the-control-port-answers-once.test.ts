/**
 * The cluster control port — the answers that do not depend on the map's order.
 *
 * IT-261. `ClusterControlPort.ts` was the last file in its target under 95 %: 14
 * survivors, and reading them by kind produced three findings rather than
 * fourteen.
 *
 *   1. **Four copies of one guard.** `const shardId = shardIdOf(groupId); if
 *      (shardId === null) return null;` stood in front of every `getGroup` call,
 *      and a mutant that deleted one changed nothing: `getGroup(null)` reads the
 *      same map with a key no group has. The resolution now happens once
 *      (`liveGroupOf`), which is why those survivors are gone rather than
 *      covered.
 *   2. **The tie-break was never asked with three groups.** `held < boundary ||
 *      (held === boundary && id < reported)` was exercised with two groups that
 *      tie; a mutant that makes every group "win" therefore still ends on the
 *      lowest of two. With three, the last group wins — and the report names a
 *      boundary that is not the minimum.
 *   3. **A question that was never asked of a leader without an id.** The
 *      quorum verdict's first rule ("no leader, nothing to ask") is only
 *      observable if the group beneath it still claims leadership, which is the
 *      state a node is in for the instant between an election and its own id.
 *
 * What is *not* here: a case for `id <= reported`. The map yields each id once,
 * so `<=` and `<` select the same group; the mutation is equivalent and the
 * comment at the comparison is where that is argued.
 */

import { describe, expect, it } from 'vitest';

import { clusterControlPort } from '../ClusterControlPort.js';

/** A manager over fixed groups. Only the calls the checkpoint path makes exist. */
function staticManager(options: {
  order: readonly number[];
  held: Readonly<Record<number, number>>;
  terms: Readonly<Record<number, number>>;
}) {
  const groupOf = (shardId: number) => ({
    readSnapshotMeta: () => ({
      lastIncludedIndex: options.held[shardId] ?? 0,
      lastIncludedTerm: options.terms[shardId] ?? 0,
    }),
    trySnapshot: async () => undefined,
    getProgress: async () => ({ commit: 0, applied: 0, lastLog: 0 }),
    getTerm: async () => options.terms[shardId] ?? 0,
    getLeader: async () => 1,
    isLeader: async () => true,
    getApplyFailure: () => null,
    // A group that cannot state a closed timestamp: the page leaves the field out, and
    // this suite counts reads, so the absence must not add one.
    closedTimestamp: async () => null,
    getRaftAdapter: () => ({
      getNodeId: () => 1,
      getMembership: async () => ({ voters: [1], learners: [] }),
      getPeerProgress: async () => ({}),
    }),
  });
  return {
    getLocalShardIds: () => [...options.order],
    getGroup: (shardId: number) => (options.order.includes(shardId) ? groupOf(shardId) : undefined),
    getLocalPgPort: () => 6_500,
  } as never;
}

/** A manager whose one group never catches up with its own commit index. */
function stuckManager() {
  let reads = 0;
  const group = {
    // A snapshot boundary that is already taken, so the checkpoint path reads the
    // meta rather than polling progress a second time and the count below is the
    // settle loop's alone.
    readSnapshotMeta: () => ({ lastIncludedIndex: 0, lastIncludedTerm: 1 }),
    trySnapshot: async () => undefined,
    getProgress: async () => {
      reads += 1;
      return { commit: 1, applied: 0, lastLog: 1 };
    },
    getTerm: async () => 1,
    isLeader: async () => true,
    getApplyFailure: () => null,
    // A group that cannot state a closed timestamp: the page leaves the field out, and
    // this suite counts reads, so the absence must not add one.
    closedTimestamp: async () => null,
    getRaftAdapter: () => ({
      getNodeId: () => 1,
      getMembership: async () => ({ voters: [1], learners: [] }),
      getPeerProgress: async () => ({}),
      getQuorumHealth: () => ({ hasQuorum: true }),
    }),
  };
  return {
    manager: {
      getLocalShardIds: () => [1],
      getGroup: (shardId: number) => (shardId === 1 ? group : undefined),
      getLocalPgPort: () => 6_500,
      getPeerPgPorts: () => new Map(),
    } as never,
    reads: () => reads,
  };
}

/** A manager whose group claims leadership while the leader id is unknown. */
function leaderlessManager() {
  const group = {
    getRaftAdapter: () => ({
      getNodeId: () => 1,
      getMembership: async () => ({ voters: [1, 2, 3], learners: [] }),
      getPeerProgress: async () => ({}),
      getQuorumHealth: () => ({ hasQuorum: false }),
    }),
    getLeader: async () => null,
    getTerm: async () => 4,
    isLeader: async () => true,
    getProgress: async () => ({ commit: 7, applied: 7, lastLog: 7 }),
    getApplyFailure: () => null,
    // A group that cannot state a closed timestamp: the page leaves the field out, and
    // this suite counts reads, so the absence must not add one.
    closedTimestamp: async () => null,
  };
  return {
    getLocalShardIds: () => [1],
    getGroup: (shardId: number) => (shardId === 1 ? group : undefined),
    getLocalPgPort: () => 6_500,
    getPeerPgPorts: () => new Map<number, { host: string; port: number }>(),
  } as never;
}

describe('the control port chooses the lowest boundary, whatever the map yields first', () => {
  it('reports the minimum of three groups, not the last one it read', async () => {
    const port = clusterControlPort({
      manager: staticManager({ order: [3, 1, 2], held: { 3: 9, 1: 5, 2: 7 }, terms: { 3: 9, 1: 5, 2: 7 } }),
      snapshotBytes: (id) => Number(id) * 100,
    });

    const report = await port.checkpoint!();
    // The last group in map order holds 7; the report is a position every covered
    // group has reached, which is 5 — and the term is the term of that position.
    expect(report).toEqual({ taken: false, appliedIndex: 5, term: 5, bytes: 100, boundaryGroupId: '1' });
  });

  it('keeps the minimum when a later group is higher but sorts first', async () => {
    // The tie-break's group-id half has to be reached only when the boundaries
    // are equal. Here the second group's boundary is *higher* and its id lower,
    // which is the shape that separates "on a tie" from "whenever the id is
    // lower": with the first half of the conjunction dropped, group 1 overwrites
    // group 2's boundary of 5 with its own 9, and the report names a position no
    // covered group has reached.
    const report = await clusterControlPort({
      manager: staticManager({ order: [2, 1, 3], held: { 2: 5, 1: 9, 3: 7 }, terms: { 2: 5, 1: 9, 3: 7 } }),
    }).checkpoint!();

    expect(report).toEqual({ taken: false, appliedIndex: 5, term: 5, bytes: null, boundaryGroupId: '2' });
  });

  it('gives the same answer when the manager yields the groups in the other order', async () => {
    const forwards = await clusterControlPort({
      manager: staticManager({ order: [1, 2, 3], held: { 1: 5, 2: 7, 3: 9 }, terms: { 1: 5, 2: 7, 3: 9 } }),
    }).checkpoint!();
    const backwards = await clusterControlPort({
      manager: staticManager({ order: [3, 2, 1], held: { 3: 9, 2: 7, 1: 5 }, terms: { 3: 9, 2: 7, 1: 5 } }),
    }).checkpoint!();

    expect(backwards).toEqual(forwards);
  });

  it('breaks a tie between equal boundaries by the lowest group id', async () => {
    const report = await clusterControlPort({
      manager: staticManager({ order: [8, 4], held: { 8: 24, 4: 24 }, terms: { 8: 9, 4: 3 } }),
    }).checkpoint!();

    expect(report).toEqual({ taken: false, appliedIndex: 24, term: 3, bytes: null, boundaryGroupId: '4' });
  });
});

describe('the control port resolves a group name once', () => {
  const manager = staticManager({ order: [1], held: { 1: 4 }, terms: { 1: 2 } });

  it('answers absent for a name that is not canonical decimal, and for a group it does not own', async () => {
    const port = clusterControlPort({ manager });
    // `'1 '` is the one a looser pattern accepts *and* `Number()` reads as 1, so
    // it is the name that separates the canonical check from the numeric one.
    for (const name of ['01', '1e0', '+1', ' 1', '1 ', '1a', '-1', '1.0', '']) {
      expect(await port.group!(name), name).toBeNull();
      expect(await port.leader!(name), name).toBeNull();
    }
    expect(await port.group!('2')).toBeNull();
  });

  it('answers for the canonical form of a group it owns', async () => {
    const port = clusterControlPort({ manager });
    expect(await port.group!('1')).not.toBeNull();
    expect(await port.leader!('1')).not.toBeNull();
    expect(await port.checkpoint!('1')).not.toBeNull();
    expect(await port.checkpoint!('2')).toBeNull();
    expect((await port.checkpoint!('abc')) ? 'answered' : 'absent').toBe('absent');
  });
});

describe('the control port refuses to guess when it has no leader id', () => {
  it('reports the partition verdict as unknown rather than as a healthy leader', async () => {
    const port = clusterControlPort({ manager: leaderlessManager() });

    const answer = await port.leader!('1');
    // The group says it is the leader and its watchdog has lost quorum. Without a
    // leader id there is no peer to send to and no name to report, so the verdict
    // is "cannot tell" — a leader that was elected but has not learned its own id
    // is a real instant, not a hypothetical one.
    expect(answer).toMatchObject({ leaderId: null, leaderPort: null, partitioned: null });
  });

  it('reports an unknown verdict on a follower too, because a follower keeps no ledger', async () => {
    const manager = leaderlessManager() as { getGroup: (id: number) => Record<string, unknown> };
    const group = manager.getGroup(1);
    group.isLeader = async () => false;
    const port = clusterControlPort({ manager: manager as never });

    expect(await port.leader!('1')).toMatchObject({ partitioned: null });
  });
});

describe('the control port waits a counted number of times, not one more', () => {
  it('polls exactly the attempts the budget buys before giving up', async () => {
    const stuck = stuckManager();
    const port = clusterControlPort({
      manager: stuck.manager,
      writes: { commit: async () => 0 },
      settleTimeoutMs: 100,
    });

    await port.verifyPersistence!({ commits: 1, checkpoints: 1 });
    // 100 ms of budget at 50 ms a poll is two attempts; the loop's bound is a
    // count, so a widened comparison is one extra read rather than a longer wait.
    expect(stuck.reads()).toBe(2);
  });
});
