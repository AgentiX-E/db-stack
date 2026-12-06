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
import type { ClusterPort } from '@agentix-e/db-node/control';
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
      const answers = await Promise.all(nodes.map((node) => node.port.leader!(String(SHARD_ID))));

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
  }, 90_000);
});
