/**
 * The cluster control port against a real Raft node.
 *
 * Nothing here is a stub: a `RaftGroupManager` over a real `NodeTransport` with
 * real TLS certificates, real SQLite storage per shard, and real proposals. The
 * assertions are about what the port reports *after* the cluster has done
 * something, because an adapter that reads a live object is only worth having if
 * it reports the live value.
 *
 * Acceptance criteria:
 *   AC-C1  two groups on one node are reported separately, with their own
 *          leader, term and commit index
 *   AC-C2  the local replica's match index is its last log index and its
 *          `nextIndex` is `null` — a leader has nothing to send itself
 *   AC-C3  an unknown or non-canonical group id is absent (`null`), never a
 *          fabricated group
 *   AC-C4  the leader's data port comes from the host's port mapping, and `0`
 *          is reported as `null` because no client can connect to it
 *   AC-C5  a checkpoint after a write reports `taken: true`; a second one with
 *          nothing new applied reports `taken: false`
 *   AC-C6  an aggregate checkpoint reports the lowest boundary of the groups
 *          it covered, and names the group whose term it reports
 *   AC-C6b two groups at the same boundary produce the same answer whichever
 *          order the manager yields them in
 *   AC-C7  `positions()` is the commit index per group, and grows with a write
 *   AC-C8  the host's `members`, `pid`, `restoreState` and `snapshotBytes`
 *          callbacks are used where they are supplied, and only there
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { clusterControlPort } from '../ClusterControlPort.js';
import { RaftGroupManager } from '../../../consensus/core/RaftGroupManager.js';
import { NodeTransport } from '../../../consensus/transport/NodeTransport.js';
import {
  EngineBackedReplica,
  encodeSnapshotEnvelope,
  SNAPSHOT_ENVELOPE_VERSION,
} from '../../../engines/EngineBackedReplica.js';
import { MemoryStorageEngine } from '../../../engines/MemoryStorageEngine.js';
import { generateClusterCerts } from '../../../testing/test-certs.js';
import { createTempDir, cleanupTempDir, getFreePorts } from '../../../testing/test-utils.js';

const SHARDS = [1, 2];
const TICK_MS = 50;
const ELECT_TIMEOUT_MS = 30_000;

const outbox = {
  append: async () => undefined,
  appendBatch: async () => undefined,
  write: async () => undefined,
  getLastWrittenIndex: async () => 0,
};

let manager: RaftGroupManager;
let transport: NodeTransport;
let dataDir = '';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A manager that answers like a node which is not the leader of a larger group.
 *
 * `leader()` is the one endpoint whose two halves — the local port and the peer
 * port, the leader's watchdog and a follower's silence — cannot both be reached on
 * a single-voter cluster. The collaborators here are interface implementations, the
 * same shape `PartitionEndpoints.test.ts` uses for the same reason: the port is the
 * subject, and the cluster it reads is a contract it must not assume.
 */
function followerManager(options: {
  leader: number;
  self: number;
  voters: readonly number[];
  /** The leader's data port as the host's mapping knows it, or `null` for no entry. */
  peerPort: number | null;
  quorumHealth?: { hasQuorum: boolean } | null;
  isLeader?: boolean;
  /**
   * What the group can prove about its freshness, or `null` for a node that cannot.
   *
   * The shim has to answer this because the adapter asks it: a follower that has never
   * heard from a leader is the one role a single-voter cluster cannot produce, and the
   * page's answer for it — the field is *absent*, not zeroed — is the subject of a case.
   */
  closedTimestamp?: { ts: number; index: number; observedAt: number; marginMs: number } | null;
}) {
  const adapter = {
    getMembership: async () => ({ voters: [...options.voters], learners: [] }),
    getNodeId: () => options.self,
    getPeerProgress: async () => ({}),
    getQuorumHealth: () => (options.quorumHealth === undefined ? { hasQuorum: true } : options.quorumHealth),
  };
  const group = {
    getRaftAdapter: () => adapter,
    getLeader: async () => options.leader,
    getTerm: async () => 4,
    isLeader: async () => options.isLeader ?? true,
    getProgress: async () => ({ commit: 7, applied: 7, lastLog: 7 }),
    getApplyFailure: () => null,
    closedTimestamp: async () => options.closedTimestamp ?? null,
  };
  return {
    getLocalShardIds: () => [1],
    getGroup: (shardId: number) => (shardId === 1 ? group : undefined),
    getLocalPgPort: () => 6_500,
    getPeerPgPorts: () =>
      options.peerPort === null
        ? new Map<number, { host: string; port: number }>()
        : new Map([[options.leader, { host: '127.0.0.1', port: options.peerPort }]]),
  } as never;
}

/**
 * Two groups that have reached the same snapshot boundary at different terms.
 *
 * A real two-shard cluster cannot be made to sit in this state on demand: the
 * terms come from elections. The port's subject is what it *reports* when the
 * tie exists, so the collaborators here are interface implementations of the
 * three calls the checkpoint path makes — the same reason `followerManager`
 * exists a few hundred lines up. `order` decides what the manager yields first,
 * which is the whole point: the answer must not depend on it.
 */
function tiedGroups(order: readonly number[], terms: Readonly<Record<number, number>>) {
  const groupOf = (shardId: number) => ({
    readSnapshotMeta: () => ({ lastIncludedIndex: 24, lastIncludedTerm: terms[shardId] ?? 0 }),
    trySnapshot: async () => undefined,
    getProgress: async () => ({ commit: 24, applied: 24, lastLog: 24 }),
    getTerm: async () => terms[shardId] ?? 0,
    isLeader: async () => true,
    closedTimestamp: async () => null,
    getRaftAdapter: () => ({
      getNodeId: () => 1,
      getMembership: async () => ({ voters: [1], learners: [] }),
      getPeerProgress: async () => ({}),
    }),
  });
  return {
    getLocalShardIds: () => order,
    getGroup: (shardId: number) => (order.includes(shardId) ? groupOf(shardId) : undefined),
    getLocalPgPort: () => 6_500,
  } as never;
}

/** One write through both shards, waited for until shard 1's apply loop moves. */
async function writeAndApply(key: string, value: string): Promise<void> {
  const before = (await manager.getGroup(1)!.getProgress()).applied ?? 0;
  await writeAndWait(key, value);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    // The boundary a checkpoint can cover is what has been *applied*, and the
    // proposal above is only acknowledged: waiting for the applied index to move
    // is what keeps this case measuring a snapshot rather than a race.
    if (((await manager.getGroup(1)!.getProgress()).applied ?? 0) > before) return;
    await sleep(20);
  }
  throw new Error(`shard 1 did not apply ${key}=${value} in time`);
}

/** Propose a real write and wait until every group has applied it. */
async function writeAndWait(key: string, value: string): Promise<void> {
  const payload = JSON.stringify({ op: 'put', key, value });
  for (const shardId of SHARDS) {
    await manager.propose(shardId, { data: payload });
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const applied = await Promise.all(
      SHARDS.map(async (shardId) => (await manager.getGroup(shardId)!.getProgress()).applied ?? 0),
    );
    if (applied.every((index) => index > 0)) return;
    await sleep(50);
  }
  throw new Error(`shards did not apply ${key}=${value} in time`);
}

beforeAll(async () => {
  NodeTransport.clearAllShared();
  const certs = generateClusterCerts(1);
  const ports = await getFreePorts(1);
  dataDir = createTempDir('control-port');

  transport = new NodeTransport({
    node: { id: 1, host: '127.0.0.1', port: ports[0]! },
    peers: [],
    tls: certs.nodes[0]!,
  });
  await transport.start();

  manager = new RaftGroupManager(outbox, TICK_MS);
  manager.setSharedTransport(transport);
  for (const shardId of SHARDS) {
    manager.registerShardWithReplica(
      shardId,
      new EngineBackedReplica({ shardId, engine: new MemoryStorageEngine() }),
      [{ nodeId: 'node-1', raftIndex: 1 }],
      1,
      { storagePath: join(dataDir, `shard-${shardId}.db`), useInMemoryStorage: false },
    );
  }
  await manager.start();

  const elected = await manager.waitForRaftLeaders(ELECT_TIMEOUT_MS);
  expect(elected).toBe(true);
}, 120_000);

afterAll(async () => {
  await manager?.stop().catch(() => undefined);
  await transport?.stop().catch(() => undefined);
  NodeTransport.clearAllShared();
  if (dataDir) cleanupTempDir(dataDir);
});

describe('the cluster control port over a live node', () => {
  it('AC-C1: reports each group separately, with its own leader, term and commit index', async () => {
    await writeAndWait('a', '1');
    const port = clusterControlPort({ manager });

    const groups = await port.groups!();
    expect(groups.map((group) => group.groupId).sort()).toEqual(['1', '2']);
    for (const summary of groups) {
      const live = manager.getGroup(Number(summary.groupId))!;
      const progress = await live.getProgress();
      expect(summary.replicas).toEqual(['node-1']);
      expect(summary.leaderId).toBe('node-1');
      expect(summary.term).toBe(await live.getTerm());
      expect(summary.commitIndex).toBe(progress.commit);
      expect(summary.commitIndex).toBeGreaterThan(0);
    }
  });

  it('AC-C1b: reports this process as the pid unless the host names another', async () => {
    const port = clusterControlPort({ manager });
    const replicas = await port.replicas!();

    expect(replicas).toHaveLength(SHARDS.length);
    for (const replica of replicas) {
      expect(replica.pid).toBe(process.pid);
      expect(replica.role).toBe('leader');
      // No restore source was supplied, so the state is `unknown` rather than a
      // claim that no restore is happening.
      expect(replica.restore).toBe('unknown');
    }
  });

  it('AC-C2: the local replica holds everything in its log and has nothing queued for itself', async () => {
    const port = clusterControlPort({ manager });
    const detail = await port.group!('1');

    expect(detail).not.toBeNull();
    const progress = await manager.getGroup(1)!.getProgress();
    expect(detail!.replicas).toHaveLength(1);
    expect(detail!.replicas[0]).toEqual({
      replicaId: 'node-1',
      matchIndex: progress.lastLog,
      nextIndex: null,
      appliedIndex: progress.applied,
      state: 'leader',
    });
    expect(detail!.commitIndex).toBe(progress.commit);
    expect(detail!.appliedIndex).toBe(progress.applied);
  });

  it('AC-C2b: a follower reports itself as a follower, and every other member as a peer', async () => {
    // The replica row's `state` is the field a page colours, and the only case the
    // single-voter cluster in AC-C2 cannot produce is the one where this node is not the
    // leader — a follower holds every entry in its own log exactly like a leader does, and
    // the page has to say which of the two an operator is looking at.
    const following = followerManager({ leader: 1, self: 2, voters: [1, 2, 3], peerPort: 6_600, isLeader: false });
    const detail = await clusterControlPort({ manager: following }).group!('1');

    expect(detail!.leaderId).toBe('node-1');
    expect(detail!.replicas.map((replica) => `${replica.replicaId}:${replica.state}`)).toEqual([
      'node-2:follower',
      'node-1:peer',
      'node-3:peer',
    ]);
    expect(detail!.replicas.filter((replica) => replica.nextIndex !== null)).toEqual([]);
  });

  it('AC-C12: a leader states its own freshness, and the claim is its own commit index at now', async () => {
    await writeAndWait('d', '4');
    const port = clusterControlPort({ manager });

    const before = Date.now();
    const summary = (await port.groups!()).find((group) => group.groupId === '1')!;
    const detail = await port.group!('1');
    const after = Date.now();

    const stated = summary.closedTimestamp;
    expect(stated).toBeDefined();
    // A leader's own state is current by construction, so nothing is subtracted and the
    // instant of the proof is the instant of the answer.
    expect(stated!.marginMs).toBe(0);
    expect(stated!.closedTs).toBe(stated!.observedAt);
    // And the position it covers is the commit index the same page reports: a proof that
    // covered a different index would be a second, disagreeing answer.
    expect(stated!.closedIndex).toBe(summary.commitIndex);
    expect(stated!.closedTs).toBeGreaterThanOrEqual(before);
    expect(stated!.closedTs).toBeLessThanOrEqual(after);

    // The detail page carries the same field, with its own valid proof.
    expect(detail!.closedTimestamp).toBeDefined();
    expect(detail!.closedTimestamp!.closedIndex).toBe(detail!.commitIndex);
    expect(detail!.closedTimestamp!.closedTs).toBe(detail!.closedTimestamp!.observedAt);
  });

  it('AC-C12b: a node that cannot prove its freshness omits the field, and never zeroes it', async () => {
    // A follower that has not heard from its leader has no proof at all. `closedTs: 0`
    // would be the epoch — a real instant — and a reader could not tell the two apart.
    const following = followerManager({ leader: 1, self: 2, voters: [1, 2, 3], peerPort: 6_600, isLeader: false });
    const port = clusterControlPort({ manager: following });

    const summary = (await port.groups!())[0]!;
    const detail = await port.group!('1');

    expect('closedTimestamp' in summary).toBe(false);
    expect('closedTimestamp' in detail!).toBe(false);
    expect(JSON.parse(JSON.stringify(summary))).not.toHaveProperty('closedTimestamp');
  });

  it('AC-C12c: a follower’s fact is published as the group computed it, margin and all', async () => {
    const at = 1_767_000_000_000;
    const following = followerManager({
      leader: 1,
      self: 2,
      voters: [1, 2, 3],
      peerPort: 6_600,
      isLeader: false,
      closedTimestamp: { ts: at - 40, index: 91, observedAt: at, marginMs: 40 },
    });

    const summary = (await clusterControlPort({ manager: following }).groups!())[0]!;

    // The page is a report, not a second opinion: the instant, the index and the margin
    // are the group's own numbers, in the field names the control surface publishes.
    expect(summary.closedTimestamp).toEqual({
      closedTs: at - 40,
      closedIndex: 91,
      observedAt: at,
      marginMs: 40,
    });
  });

  it('AC-C3: a group this node does not own is absent, and only canonical ids name one', async () => {
    const port = clusterControlPort({ manager });

    for (const id of ['3', '0', '01', ' 1', '1e0', '+1', 'one', '', '-1', '9007199254740993', '1x', '1/2', '0x1']) {
      expect(await port.group!(id)).toBeNull();
      expect(await port.leader!(id)).toBeNull();
    }
  });

  it('AC-C1c: the group page names the leader it reports, not an unnamed replica', async () => {
    // `groups()` and `group()` are two answers to the same question, and only the
    // list was pinned. A mutant that dropped the leader from the detail page
    // survived, which is a group page whose client is told to follow nobody.
    const port = clusterControlPort({ manager });
    const detail = await port.group!('1');

    expect(detail!.leaderId).toBe('node-1');
    expect(detail!.replicas[0]!.replicaId).toBe(detail!.leaderId);
  });

  it('AC-C4: the leader port is the host mapping, and the default 0 is reported as absent', async () => {
    const port = clusterControlPort({ manager });

    // No port was configured on this manager: `getLocalPgPort()` is 0, which is
    // not an address a client can dial.
    expect(await port.leader!('1')).toMatchObject({
      leaderId: 'node-1',
      leaderPort: null,
      partitioned: false,
    });

    manager.setPgPorts(6_543, {}, '127.0.0.1', false);
    try {
      expect(await port.leader!('1')).toMatchObject({ leaderPort: 6_543 });
    } finally {
      manager.setPgPorts(0, {}, '127.0.0.1', false);
    }
  });

  it('AC-C5: a checkpoint that wrote an envelope says so, and a no-op says that instead', async () => {
    await writeAndWait('b', '2');
    const port = clusterControlPort({ manager });

    const first = await port.checkpoint!('1');
    expect(first).not.toBeNull();
    expect(first!.taken).toBe(true);
    expect(first!.appliedIndex).toBeGreaterThan(0);
    expect(first!.term).toBeGreaterThan(0);
    // No measurement was supplied, so no size is claimed.
    expect(first!.bytes).toBeNull();

    const second = await port.checkpoint!('1');
    expect(second!.taken).toBe(false);
  });

  it('AC-C5b: a boundary that moves again reports `taken` again', async () => {
    // The first checkpoint of a fresh group compares against "no snapshot at all",
    // so it proves the null branch and says nothing about a boundary that moved
    // from one index to the next. A mutant that ignored the comparison survived
    // exactly because every checkpoint in this file started from `null`.
    const port = clusterControlPort({ manager });
    await port.checkpoint!('1');
    await writeAndApply('moved', '2');

    const again = await port.checkpoint!('1');
    expect(again!.taken).toBe(true);
    expect(again!.appliedIndex).toBeGreaterThan(0);

    // And a third with nothing in between still says nothing was written.
    expect((await port.checkpoint!('1'))!.taken).toBe(false);
  });

  it('AC-C6: an aggregate checkpoint reports the lowest boundary it reached', async () => {
    const port = clusterControlPort({ manager });
    // Group 2 gets ahead of group 1, so the two boundaries differ and the
    // aggregate has a right answer rather than a convenient one.
    await manager.propose(2, { data: JSON.stringify({ op: 'put', key: 'ahead', value: '1' }) });
    await sleep(200);

    const report = await port.checkpoint!();
    const boundaries = await Promise.all(
      SHARDS.map(async (shardId) => (await manager.getGroup(shardId)!.getProgress()).applied ?? 0),
    );

    expect(report).not.toBeNull();
    expect(report!.appliedIndex).toBe(Math.min(...boundaries));
    expect(report!.taken).toBe(true);
    // The position is one group's, and the report says which: an aggregate that
    // paired a shared index with an unnamed term would be a number an operator
    // could read and not act on.
    expect(SHARDS.map(String)).toContain(report!.boundaryGroupId);
  });

  it('AC-C6b: two groups at one boundary answer with the lowest id, in either order', async () => {
    // Terms differ so that the two answers are distinguishable; the boundaries
    // are equal so the only thing that can break the tie is the rule under test.
    const terms = { 1: 3, 2: 5 };

    const forwards = await clusterControlPort({ manager: tiedGroups([1, 2], terms) }).checkpoint!();
    const backwards = await clusterControlPort({ manager: tiedGroups([2, 1], terms) }).checkpoint!();

    // Driven by iteration order, this would report term 5 one way and term 3 the
    // other, and two nodes asked the same question would disagree about a number
    // neither of them explains.
    expect(forwards).toMatchObject({ appliedIndex: 24, term: 3, boundaryGroupId: '1' });
    expect(backwards).toEqual(forwards);
  });

  it('AC-C7: positions are the commit index per group and move with a write', async () => {
    const port = clusterControlPort({ manager });
    const before = await port.positions!();

    await writeAndWait('c', '3');
    const after = await port.positions!();

    for (const shardId of SHARDS) {
      const progress = await manager.getGroup(shardId)!.getProgress();
      expect(after[String(shardId)]).toBe(progress.commit);
      expect(after[String(shardId)]).toBeGreaterThanOrEqual(before[String(shardId)]!);
    }
    expect(after['2']).toBeGreaterThan(before['2']!);
  });

  it('AC-C8: the host callbacks are used where supplied, and nowhere else', async () => {
    manager.setPgPorts(0, {}, '127.0.0.1', false);
    const port = clusterControlPort({
      manager,
      members: (groupId, indices) => indices.map((index) => `${groupId}/replica-${index}`),
      pid: null,
      restoreState: (groupId) => (groupId === '2' ? 'in-progress' : 'none'),
      snapshotBytes: (groupId) => (groupId === '1' ? 4_096 : null),
    });

    const groups = await port.groups!();
    expect(groups[0]!.replicas).toEqual(['1/replica-1']);
    expect(groups[0]!.leaderId).toBe('1/replica-1');

    const replicas = await port.replicas!();
    expect(replicas).toHaveLength(2);
    expect(replicas[0]).toMatchObject({ groupId: '1', nodeId: '1/replica-1', pid: null, role: 'leader' });
    expect(replicas[0]!.restore).toBe('none');
    expect(replicas[1]!.restore).toBe('in-progress');

    const checkpoint = await port.checkpoint!('1');
    expect(checkpoint!.bytes).toBe(4_096);
    const other = await port.checkpoint!('2');
    expect(other!.bytes).toBeNull();
  });

  it('AC-C8b: a host that cannot name a member falls back per member, not for the whole group', async () => {
    // Two ways a name can be missing: the host's list is shorter than the member
    // list, and the host returns an empty string for one slot. Both have to fall
    // back to `node-<id>` for that member alone — a group whose every name turns
    // to `node-undefined` because one slot was empty is worse than no naming at all.
    const short = clusterControlPort({ manager, members: () => [] });
    const blank = clusterControlPort({ manager, members: () => [''] });

    for (const port of [short, blank]) {
      const groups = await port.groups!();
      expect(groups[0]!.replicas).toEqual(['node-1']);
      expect(groups[0]!.leaderId).toBe('node-1');
    }
  });

  it('AC-C8c: a host that cannot partition or drill does not offer to', async () => {
    // The members are absent rather than present-and-refusing: an endpoint that
    // exists and returns a made-up report is the failure mode this shape prevents.
    const plain = clusterControlPort({ manager });
    expect(plain.injectPartition).toBeUndefined();
    expect(plain.removePartition).toBeUndefined();
    expect(plain.verifyBurst).toBeUndefined();
    expect(plain.verifyPersistence).toBeUndefined();

    const drilling = clusterControlPort({ manager, writes: { commit: async () => 1 } });
    expect(drilling.verifyBurst).toBeDefined();
    expect(drilling.verifyPersistence).toBeDefined();
    expect(drilling.injectPartition).toBeUndefined();
  });

  it('AC-C4b: a follower points at the leader through the host’s peer-port map', async () => {
    // On the leader the port comes from `getLocalPgPort()`; on a follower it can
    // only come from the peer map, and a port lookup that always answered with the
    // local one would send every follower's client to itself.
    const follower = followerManager({ leader: 2, self: 1, voters: [1, 2, 3], peerPort: 6_600 });
    const port = clusterControlPort({ manager: follower });

    expect(await port.leader!('1')).toEqual({
      leaderId: 'node-2',
      leaderPort: 6_600,
      term: 4,
      // A leader with a health reading and a majority is not partitioned; the
      // port reports the verdict, not the absence of one.
      partitioned: false,
    });
  });

  it('AC-C4d: a leader the host has no port for is reported without one, not as a crash', async () => {
    // The peer-port map is the host's knowledge, and a host that has not been told
    // where the leader listens has no entry rather than an entry of zero. Reading
    // `.port` off the missing entry would throw inside the handler — a 500 for a
    // node that is merely unconfigured — so absence is the answer.
    const port = clusterControlPort({
      manager: followerManager({ leader: 2, self: 1, voters: [1, 2], peerPort: null }),
    });

    expect(await port.leader!('1')).toMatchObject({ leaderId: 'node-2', leaderPort: null });
  });

  it('AC-C4c: only a leader of a majority group can report a lost quorum', async () => {
    // `partitioned` is a claim that this node can no longer commit. A follower has
    // an empty acknowledgment ledger by construction, so its silence is not
    // evidence; a leader of a single-voter group always has its majority; and a
    // leader whose watchdog has no reading yet says `null` rather than "healthy".
    const alone = followerManager({ leader: 1, self: 1, voters: [1], peerPort: 6_600 });
    expect((await clusterControlPort({ manager: alone }).leader!('1'))!.partitioned).toBe(false);

    const minority = followerManager({
      leader: 1,
      self: 1,
      voters: [1, 2, 3],
      peerPort: 6_600,
      quorumHealth: { hasQuorum: false },
    });
    expect((await clusterControlPort({ manager: minority }).leader!('1'))!.partitioned).toBe(true);

    const unknown = followerManager({
      leader: 1,
      self: 1,
      voters: [1, 2, 3],
      peerPort: 6_600,
      quorumHealth: null,
    });
    expect((await clusterControlPort({ manager: unknown }).leader!('1'))!.partitioned).toBeNull();

    const following = followerManager({ leader: 1, self: 1, voters: [1, 2, 3], peerPort: 6_600, isLeader: false });
    expect((await clusterControlPort({ manager: following }).leader!('1'))!.partitioned).toBeNull();
  });

  it('AC-C9: a node that has not started reports the empty log instead of failing', async () => {
    // A registered-but-not-started manager is a real state: a process that is
    // provisioning storage, or one whose start() threw. The control plane can be
    // asked before that point, and "no positions yet" is the true answer.
    const pending = new RaftGroupManager(outbox, TICK_MS);
    pending.registerShardWithReplica(
      1,
      new EngineBackedReplica({ shardId: 1, engine: new MemoryStorageEngine() }),
      [{ nodeId: 'node-1', raftIndex: 1 }],
      1,
      { storagePath: join(dataDir, 'never-started.db'), useInMemoryStorage: false },
    );
    const port = clusterControlPort({ manager: pending });

    expect(await port.groups!()).toEqual([
      { groupId: '1', replicas: ['node-1'], leaderId: null, term: 0, commitIndex: 0 },
    ]);
    expect(await port.group!('1')).toEqual({
      groupId: '1',
      leaderId: null,
      term: 0,
      commitIndex: 0,
      appliedIndex: 0,
      // A node that never started has been handed nothing, so it has refused
      // nothing. `null` is the true answer here, not "unknown": the adapter that
      // would record a refusal exists and has recorded none.
      applyFailure: null,
      // The node has no raft id until init(), so it cannot name itself in its
      // own replica list; the voter row is reported without a self view.
      replicas: [{ replicaId: 'node-1', matchIndex: null, nextIndex: null, appliedIndex: null, state: 'peer' }],
    });
    expect(await port.leader!('1')).toEqual({ leaderId: null, leaderPort: null, term: 0, partitioned: null });
    expect(await port.replicas!()).toEqual([
      {
        groupId: '1',
        nodeId: 'node-unknown',
        pid: process.pid,
        role: 'follower',
        term: 0,
        appliedIndex: 0,
        restore: 'unknown',
      },
    ]);
    // The group exists and has applied nothing, so its boundary is zero — and
    // the report names it, because "index 0, term 0" is that group's position
    // rather than a position no group holds.
    expect(await port.checkpoint!()).toEqual({
      taken: false,
      appliedIndex: 0,
      term: 0,
      bytes: null,
      boundaryGroupId: '1',
    });
    expect(await port.positions!()).toEqual({ '1': 0 });
  });

  it('AC-C10: a node with no groups reports an empty surface, not a missing one', async () => {
    const empty = new RaftGroupManager(outbox, TICK_MS);
    const port = clusterControlPort({ manager: empty });

    expect(await port.groups!()).toEqual([]);
    expect(await port.replicas!()).toEqual([]);
    expect(await port.positions!()).toEqual({});
    // Nothing to checkpoint: `taken: false` and no boundary, which is what a
    // host that has not registered a shard should report.
    expect(await port.checkpoint!()).toEqual({
      taken: false,
      appliedIndex: 0,
      term: 0,
      bytes: null,
      boundaryGroupId: null,
    });
    // A named group on a node with none is absence, not an empty report.
    expect(await port.checkpoint!('1')).toBeNull();
  });

  it('refuses a checkpoint for a group that does not exist instead of reporting nothing happened', async () => {
    const port = clusterControlPort({ manager });
    expect(await port.checkpoint!('9')).toBeNull();
    expect(await port.checkpoint!('nope')).toBeNull();
  });

  it('AC-C11: runs the linearizability drill on a caller-supplied history', async () => {
    const port = clusterControlPort({ manager });

    const report = await port.verifyLinearizability!({
      history: [
        { type: 'call', clientId: 'c1', operation: 'write', key: 'k', time: 0, value: 'v1' },
        { type: 'return', clientId: 'c1', operation: 'write', key: 'k', time: 1, value: 'v1' },
        { type: 'call', clientId: 'c1', operation: 'read', key: 'k', time: 2 },
        { type: 'return', clientId: 'c1', operation: 'read', key: 'k', time: 3, value: 'v1' },
      ],
    });

    expect(report.linearizable).toBe(true);
    expect(report.fuzzyValid).toBe(true);
    expect(report.detail).toBeNull();
  });

  it('AC-C12: drills the envelope the host hands over, and says which one it used', async () => {
    const held = encodeSnapshotEnvelope({ shardId: 1, index: 4, term: 2, payload: Buffer.from('state', 'utf8') });
    const withBytes = clusterControlPort({ manager, readSnapshot: () => held });
    const without = clusterControlPort({ manager });

    const drilled = await withBytes.verifySnapshot!();
    expect(drilled.version).toBe(SNAPSHOT_ENVELOPE_VERSION);
    expect(drilled.corruptRejected).toBe(true);
    expect(drilled.detail).toContain('the envelope this node holds');

    // A host that cannot hand over bytes still gets the decoder checked, and the
    // report says the envelope was synthesized rather than pretending otherwise.
    const synthesized = await without.verifySnapshot!();
    expect(synthesized.corruptRejected).toBe(true);
    expect(synthesized.detail).toContain('a synthesized envelope');
  });
});
