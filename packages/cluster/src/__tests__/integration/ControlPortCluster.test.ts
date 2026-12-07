/**
 * The cluster control port on a real three-node mTLS cluster.
 *
 * The unit suite proves the port reports what one node knows. This one proves
 * the harder half: that the contract's `null` is used for exactly the positions
 * a node cannot see, and that a leader's per-peer view is real. A follower
 * reporting its peers' match indexes as `0` would look identical to a follower
 * reporting them as `null` in any single-node test.
 *
 * Acceptance criteria:
 *   AC-N1  every node reports the same leader and term for the one group
 *   AC-N2  the leader reports real `matchIndex`/`nextIndex` for its peers
 *   AC-N3  a follower reports `null` for the positions it cannot see, and its
 *          own applied index is not null
 *   AC-N4  `positions()` on every node agrees once the writes have applied
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { clusterControlPort } from '../../assemblers/control/ClusterControlPort.js';
import type { ClusterPort, LeaderInfo } from '@agentix-e/db-node/control';
import { RaftGroupManager } from '../../consensus/core/RaftGroupManager.js';
import { NodeTransport } from '../../consensus/transport/NodeTransport.js';
import { EngineBackedReplica } from '../../engines/EngineBackedReplica.js';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine.js';
import { generateClusterCerts } from '../../testing/test-certs.js';
import { createTempDir, cleanupTempDir, getFreePorts } from '../../testing/test-utils.js';

const NODE_COUNT = 3;
const SHARD_ID = 1;
const TICK_MS = 50;
const LEADER_TIMEOUT_MS = 30_000;

interface HarnessNode {
  readonly id: number;
  readonly manager: RaftGroupManager;
  readonly transport: NodeTransport;
  readonly port: ClusterPort;
}

const nodes: HarnessNode[] = [];
let dataDir = '';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findLeader(): Promise<HarnessNode> {
  const deadline = Date.now() + LEADER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const node of nodes) {
      if (await node.manager.isLeader(String(SHARD_ID))) return node;
    }
    await sleep(100);
  }
  throw new Error('no leader was elected');
}

/**
 * Wait until every node names `leader` for the group, and answer with what each one
 * said.
 *
 * A follower learns the leader from the first `AppendEntries` it accepts, so asking
 * all three the moment one of them reports itself as leader asks for a fact the
 * cluster has not finished producing — and on a loaded runner the answer arrives
 * after the assertion. The wait is the property rather than a tolerance for
 * flakiness: AC-N1 is about agreement, and agreement is something the cluster
 * reaches. When it never does, the failure names the node that disagreed and what it
 * said instead.
 */
async function waitForAgreement(leader: HarnessNode, timeoutMs = LEADER_TIMEOUT_MS): Promise<LeaderInfo[]> {
  const deadline = Date.now() + timeoutMs;
  let answers: Array<LeaderInfo | null> = [];
  while (Date.now() < deadline) {
    answers = await Promise.all(nodes.map((node) => node.port.leader!(String(SHARD_ID))));
    if (answers.every((answer) => answer?.leaderId === `node-${leader.id}`)) return answers as LeaderInfo[];
    await sleep(50);
  }
  const named = answers.map((answer, at) => `node-${nodes[at]!.id} said ${answer?.leaderId ?? 'null'}`).join('; ');
  throw new Error(`the nodes did not agree on node-${leader.id} within ${timeoutMs} ms (${named})`);
}

beforeAll(async () => {
  NodeTransport.clearAllShared();
  const certs = generateClusterCerts(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  dataDir = createTempDir('control-port-cluster');

  const peerConfigs = certs.nodes.map((_, index) => ({ id: index + 1, host: '127.0.0.1', port: ports[index]! }));
  const outbox = {
    append: async () => undefined,
    appendBatch: async () => undefined,
    write: async () => undefined,
    getLastWrittenIndex: async () => 0,
  };

  for (let index = 0; index < NODE_COUNT; index += 1) {
    const id = index + 1;
    const transport = new NodeTransport({
      node: { id, host: '127.0.0.1', port: ports[index]! },
      peers: peerConfigs.filter((peer) => peer.id !== id),
      tls: certs.nodes[index]!,
    });
    await transport.start();
    for (const peer of peerConfigs) if (peer.id !== id) transport.registerPeer(peer);

    const manager = new RaftGroupManager(outbox, TICK_MS);
    manager.setSharedTransport(transport);
    manager.registerShardWithReplica(
      SHARD_ID,
      new EngineBackedReplica({ shardId: SHARD_ID, engine: new MemoryStorageEngine() }),
      peerConfigs.map((peer) => ({ nodeId: `node-${peer.id}`, raftIndex: peer.id })),
      id,
      { storagePath: join(dataDir, `node-${id}.db`), useInMemoryStorage: false },
    );
    await manager.start();

    nodes.push({ id, manager, transport, port: clusterControlPort({ manager }) });
  }

  expect(await findLeader()).toBeDefined();
}, 180_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.manager.stop().catch(() => undefined)));
  await Promise.all(nodes.map((node) => node.transport.stop().catch(() => undefined)));
  NodeTransport.clearAllShared();
  if (dataDir) cleanupTempDir(dataDir);
});

describe('the cluster control port across three nodes', () => {
  it(
    'AC-N1: every node names the same leader and term',
    async () => {
      const leader = await findLeader();
      const answers = await waitForAgreement(leader);

      for (const answer of answers) {
        expect(answer).not.toBeNull();
        expect(answer!.leaderId).toBe(`node-${leader.id}`);
        expect(answer!.term).toBe(answers[0]!.term);
        expect(answer!.leaderPort).toBeNull();
      }

      // Only the leader holds the acknowledgment ledger, so only the leader can
      // answer "can I still commit". A follower that answered `false` here would
      // be asserting a quorum it has no evidence about.
      const leaderAnswer = answers[nodes.indexOf(leader)]!;
      expect(leaderAnswer.partitioned).toBe(false);
      for (const node of nodes) {
        if (node === leader) continue;
        expect((await node.port.leader!(String(SHARD_ID)))!.partitioned).toBeNull();
      }

      // A follower that knows where the leader's data port is must hand it to a
      // client; the mapping is the host's, and the port is the leader's.
      const follower = nodes.find((node) => node !== leader)!;
      follower.manager.setPgPorts(0, { [leader.id]: 7_001 }, '127.0.0.1', false);
      try {
        expect(await follower.port.leader!(String(SHARD_ID))).toMatchObject({
          leaderId: `node-${leader.id}`,
          leaderPort: 7_001,
        });
      } finally {
        follower.manager.setPgPorts(0, {}, '127.0.0.1', false);
      }
    },
    LEADER_TIMEOUT_MS,
  );

  it('AC-N2: the leader reports real positions for its peers', async () => {
    const leader = await findLeader();
    const payload = JSON.stringify({ op: 'put', key: 'shared', value: 'v1' });
    await leader.manager.propose(SHARD_ID, { data: payload });

    // Wait until both followers have applied, so a "no progress" answer would
    // be a defect rather than an early read.
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const applied = await Promise.all(
        nodes.map(async (node) => (await node.manager.getGroup(SHARD_ID)!.getProgress()).applied ?? 0),
      );
      if (applied.every((index) => index > 0)) break;
      await sleep(100);
    }

    const detail = await leader.port.group!(String(SHARD_ID));
    expect(detail).not.toBeNull();
    expect(detail!.replicas).toHaveLength(NODE_COUNT);

    const self = detail!.replicas.find((replica) => replica.replicaId === `node-${leader.id}`)!;
    expect(self.state).toBe('leader');
    expect(self.nextIndex).toBeNull();
    expect(self.matchIndex).toBeGreaterThan(0);

    const peers = detail!.replicas.filter((replica) => replica.replicaId !== `node-${leader.id}`);
    expect(peers).toHaveLength(NODE_COUNT - 1);
    for (const peer of peers) {
      expect(peer.state).toBe('peer');
      // The leader's own replication state: if this is null the adapter is not
      // reading the leader view at all.
      expect(peer.matchIndex).toBeGreaterThan(0);
      expect(peer.nextIndex).toBeGreaterThan(0);
      // Replication is a statement about the log; applying is local to each
      // node and no leader observes another node's applied index.
      expect(peer.appliedIndex).toBeNull();
    }
  }, 60_000);

  it('AC-N3: a follower reports null exactly where it cannot see', async () => {
    const leader = await findLeader();
    const follower = nodes.find((node) => node.id !== leader.id)!;
    // The follower must have learned the leader before its answer can name one, and
    // must have applied something before its own applied index can be non-zero.
    await waitForAgreement(leader);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const applied = (await follower.manager.getGroup(SHARD_ID)!.getProgress()).applied ?? 0;
      if (applied > 0) break;
      await sleep(100);
    }

    const detail = await follower.port.group!(String(SHARD_ID));
    expect(detail).not.toBeNull();
    expect(detail!.leaderId).toBe(`node-${leader.id}`);

    const self = detail!.replicas.find((replica) => replica.replicaId === `node-${follower.id}`)!;
    expect(self.state).toBe('follower');
    expect(self.appliedIndex).toBeGreaterThan(0);
    expect(self.nextIndex).toBeNull();

    for (const peer of detail!.replicas.filter((replica) => replica.replicaId !== `node-${follower.id}`)) {
      expect(peer.matchIndex).toBeNull();
      expect(peer.nextIndex).toBeNull();
      expect(peer.appliedIndex).toBeNull();
    }
  }, 60_000);

  it('AC-N4: every node reports the same commit position once the writes have applied', async () => {
    await findLeader();
    const deadline = Date.now() + 20_000;
    let positions: Array<Readonly<Record<string, number>>> = [];
    while (Date.now() < deadline) {
      positions = await Promise.all(nodes.map((node) => node.port.positions!()));
      const values = positions.map((map) => map[String(SHARD_ID)]);
      if (values.every((value) => value !== undefined && value > 0) && new Set(values).size === 1) break;
      await sleep(100);
    }
    expect(new Set(positions.map((map) => map[String(SHARD_ID)])).size).toBe(1);
  }, 60_000);

  it('AC-N6: a healthy leader answers "in majority" from its acknowledgment ledger', async () => {
    const leader = await findLeader();
    const group = leader.manager.getGroup(SHARD_ID)!;

    const evidence = group.majorityEvidence();
    // The defect: under a shared transport raft-core owns the socket and never
    // calls the group's message handler, so `_activePeers` is empty on every node
    // — including the leader that just committed a write. Counting that set made
    // all three report a minority partition. The ledger is fed by completed round
    // trips, so the leader's answer is a measurement.
    expect(evidence).toMatchObject({
      known: true,
      inMajority: true,
      source: 'quorum-ledger',
      size: NODE_COUNT,
      majority: 2,
    });
    expect(evidence.heardFrom).toBeGreaterThanOrEqual(evidence.majority - 1);
    expect(group.isInMajority()).toBe(true);

    // Every node declares the same three voters, so every node can at least ask
    // the question; only the leader holds acknowledgments.
    for (const node of nodes) {
      const each = node.manager.getGroup(SHARD_ID)!.majorityEvidence();
      expect(each.known).toBe(true);
      expect(each.size).toBe(NODE_COUNT);
      expect(each.majority).toBe(2);
    }
  }, 60_000);

  it('AC-N7: the two drills answer on a live node, and the snapshot one reads the real codec', async () => {
    const leader = await findLeader();

    // A history the cluster could have produced: one write that returned, then a
    // read that saw it.
    const linearizable = await leader.port.verifyLinearizability!({
      history: [
        { type: 'call', clientId: 'c1', operation: 'write', key: 'k', time: 0, value: 'v1' },
        { type: 'return', clientId: 'c1', operation: 'write', key: 'k', time: 1, value: 'v1' },
        { type: 'call', clientId: 'c1', operation: 'read', key: 'k', time: 2 },
        { type: 'return', clientId: 'c1', operation: 'read', key: 'k', time: 3, value: 'v1' },
      ],
    });
    expect(linearizable.linearizable).toBe(true);
    expect(linearizable.detail).toBeNull();

    // No host callback was wired for this cluster, so the drill says it used a
    // synthesized envelope rather than pretending it read this node's snapshot.
    const snapshot = await leader.port.verifySnapshot!();
    expect(snapshot.corruptRejected).toBe(true);
    expect(snapshot.detail).toContain('a synthesized envelope');
  }, 60_000);

  it('AC-N8: a manager-level group can cut its links, because the shared transport owns them', async () => {
    const leader = await findLeader();
    const port = clusterControlPort({
      manager: leader.manager,
      partitions: (groupId: string) => {
        const group = leader.manager.getGroup(Number(groupId));
        return group ? group.getRaftAdapter().partitionSeam() : null;
      },
    });

    const peers = nodes.filter((node) => node !== leader).map((node) => `node-${node.id}`);
    const injection = await port.injectPartition!({ groupId: String(SHARD_ID), targets: peers });

    // Before the shared transport published its filter, this answered
    // `applied: false` with "no peer filter on this node" for a node whose
    // `RaftTcpTransport` held the filter all along.
    expect(injection.applied).toBe(true);
    expect([...leader.transport.getStatus().blockedPeers].sort((a, b) => a - b)).toEqual(
      nodes.filter((node) => node !== leader).map((node) => node.id),
    );

    expect(await port.removePartition!(injection.partitionId)).toBe(true);
    expect(leader.transport.getStatus().blockedPeers).toEqual([]);
  }, 60_000);

  it('AC-N5: a node that loses its quorum never claims it can still commit', async () => {
    const leader = await findLeader();
    const followers = nodes.filter((node) => node !== leader);
    // A real loss of quorum: the two nodes that make the majority leave.
    await Promise.all(followers.map((node) => node.manager.stop()));

    // Two answers are truthful here and both end the false comfort: the node
    // steps down (no leader to report) or it stays leader and reports that it
    // cannot commit. What must never survive is `partitioned: false` next to a
    // live `leaderId`, which is the answer that would send a client to a node
    // whose writes cannot commit.
    const deadline = Date.now() + 20_000;
    let answer = await leader.port.leader!(String(SHARD_ID));
    while (Date.now() < deadline) {
      if (answer !== null && (answer.leaderId === null || answer.partitioned === true)) break;
      await sleep(200);
      answer = await leader.port.leader!(String(SHARD_ID));
    }

    expect(answer).not.toBeNull();
    expect(answer!.partitioned === true || answer!.leaderId === null).toBe(true);

    // The fence asks the same evidence. Once the ledger has emptied, a forced
    // check must refuse to mint, which is the half `isInMajority()` could never
    // answer on this transport.
    const group = leader.manager.getGroup(SHARD_ID)!;
    const evidenceDeadline = Date.now() + 20_000;
    let evidence = group.majorityEvidence();
    while (Date.now() < evidenceDeadline && evidence.inMajority) {
      await sleep(200);
      evidence = group.majorityEvidence();
    }
    expect(evidence).toMatchObject({ known: true, inMajority: false, source: 'quorum-ledger' });

    await expect(group.fencingRequest(true)).resolves.toBe(false);
    expect(group.getFencingToken()).toBeNull();
    expect(group.getSplitBrainStatus().fencingState).toBe('minority');
  }, 90_000);
});
