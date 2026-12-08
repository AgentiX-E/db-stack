/**
 * The control port on a cluster that keeps no acknowledgment ledger.
 *
 * `checkQuorum: false` is a supported configuration: raft-core then elects and
 * replicates without tracking who answered. A leader of such a group is still a
 * leader, and the honest answer to "are you partitioned" is "I cannot tell" —
 * reporting `false` would be inventing an all-clear from a node that keeps no
 * record, which is exactly the failure mode the nullable contract exists to
 * prevent.
 *
 * Acceptance criteria:
 *   AC-L1  a leader exists and is named by both nodes
 *   AC-L2  its `partitioned` is `null`, not `false`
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

const NODE_COUNT = 2;
const SHARD_ID = 1;
const TICK_MS = 50;

interface Node {
  readonly id: number;
  readonly manager: RaftGroupManager;
  readonly transport: NodeTransport;
  readonly port: ClusterPort;
}

const nodes: Node[] = [];
let dataDir = '';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findLeader(): Promise<Node> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const node of nodes) if (await node.manager.isLeader(String(SHARD_ID))) return node;
    await sleep(100);
  }
  throw new Error('no leader was elected with quorum checking off');
}

/**
 * The leader both nodes name, once they agree on one that says it holds the role.
 *
 * A follower learns a leader from the first AppendEntries it hears, not from the
 * election it did not run; with quorum checking off there is no watchdog to ask
 * either. So the honest answer to "who leads" right after an election is `null`,
 * and a test that demanded a name in that window would be asserting a latency
 * rather than the contract. What the contract does say is that both nodes
 * converge on *the* leader — so this polls for agreement, then makes sure the
 * agreed name is a node that currently claims the role. That second check is what
 * separates "converged" from "both still naming a leader that has already lost
 * an election", which is the one way agreement alone could be true and wrong.
 */
async function agreedLeader(timeoutMs = 30_000): Promise<Node> {
  const deadline = Date.now() + timeoutMs;
  let seen: string[] = [];
  while (Date.now() < deadline) {
    const answers = await Promise.all(nodes.map((node) => node.port.leader!(String(SHARD_ID))));
    seen = answers.map((answer) => answer?.leaderId ?? 'null');
    if (seen[0] !== 'null' && seen[0] === seen[1]) {
      const holder = nodes.find((node) => `node-${node.id}` === seen[0]);
      if (holder && (await holder.manager.isLeader(String(SHARD_ID)))) return holder;
    }
    await sleep(50);
  }
  throw new Error(`the nodes never agreed on a leader; their last answers were ${seen.join(' and ')}`);
}

beforeAll(async () => {
  NodeTransport.clearAllShared();
  const certs = generateClusterCerts(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  dataDir = createTempDir('control-port-no-ledger');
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
      { storagePath: join(dataDir, `node-${id}.db`), useInMemoryStorage: false, checkQuorum: false },
    );
    await manager.start();

    nodes.push({ id, manager, transport, port: clusterControlPort({ manager }) });
  }
}, 120_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.manager.stop().catch(() => undefined)));
  await Promise.all(nodes.map((node) => node.transport.stop().catch(() => undefined)));
  NodeTransport.clearAllShared();
  if (dataDir) cleanupTempDir(dataDir);
});

describe('a cluster with no acknowledgment ledger', () => {
  it('AC-L1: still elects a leader, which both nodes name', async () => {
    const leader = await agreedLeader();
    for (const node of nodes) {
      const answer = await node.port.leader!(String(SHARD_ID));
      expect(answer).not.toBeNull();
      expect(answer!.leaderId).toBe(`node-${leader.id}`);
      expect(answer!.leaderPort).toBeNull();
    }
  }, 60_000);

  it('AC-L2: the leader reports that it cannot tell, not a false all-clear', async () => {
    const leader = await findLeader();
    const answer = await leader.port.leader!(String(SHARD_ID));

    // A watchdog exists only when quorum accounting is on; with it off there
    // is no evidence either way, and `null` is the only truthful answer.
    expect(leader.manager.getGroup(SHARD_ID)!.getRaftAdapter().getQuorumHealth()).toBeNull();
    expect(answer!.partitioned).toBeNull();
  }, 60_000);
});
