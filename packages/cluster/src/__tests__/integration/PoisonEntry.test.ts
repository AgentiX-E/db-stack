/**
 * What a refused entry leaves behind.
 *
 * Raft's contract for an application that throws is fail-stop, and raft-core
 * implements it exactly: the apply loop ends, the node sets `started = false`, and
 * every later write is answered with "Node is not started". That is the correct
 * behaviour — applying the next entry over a state the engine refused to advance
 * would make every later position a lie — but it used to leave no evidence. The
 * library emits a message and no position; the group's `appliedIndex` stops one
 * short of `commitIndex`, which is indistinguishable from a node that is merely
 * behind; and the write error describes the symptom rather than the cause.
 *
 * These cases are about the evidence. They assert that a refusal is attributed to
 * the entry that caused it, that a healthy group reports `null` rather than a
 * zeroed record, and that a poison entry reaches every replica of the group.
 *
 * Acceptance criteria:
 *   AC-C23  a refused entry is recorded at its own index, with the engine's message
 *   AC-C24  a healthy group reports `applyFailure: null`, never a zeroed record
 *   AC-C25  a poison entry stops every replica of a three-node group at the same
 *           index — the fact a control plane needs in order to page someone
 */

import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { clusterControlPort } from '../../assemblers/control/ClusterControlPort.js';
import { RaftGroupManager } from '../../consensus/core/RaftGroupManager.js';
import { NodeTransport } from '../../consensus/transport/NodeTransport.js';
import { EngineBackedReplica } from '../../engines/EngineBackedReplica.js';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine.js';
import type { ApplyEntry, IShardReplica } from '../../interfaces/IShardReplica.js';
import { generateClusterCerts } from '../../testing/test-certs.js';
import { cleanupTempDir, createTempDir, getFreePorts } from '../../testing/test-utils.js';

const SHARD_ID = 1;
const TICK_MS = 50;
const LEADER_TIMEOUT_MS = 30_000;
const POISON = 'POISON';
const POISON_MESSAGE = 'the engine refused this entry';

interface HarnessNode {
  readonly id: number;
  readonly manager: RaftGroupManager;
  readonly transport: NodeTransport;
}

const started: HarnessNode[] = [];
let dataDir = '';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A replica that behaves exactly like the shipped one until it is handed an entry
 * whose payload names the poison.
 *
 * The refusal is raised from `apply`, which is where a real engine raises: a
 * constraint violation, a schema the engine will not accept, a value it cannot
 * encode. Nothing here depends on how the payload is framed — the adapter in front
 * of it is the one that knows that.
 */
function poisonableReplica(shardId: number, dataDir: string): IShardReplica {
  const inner = new EngineBackedReplica({ shardId, engine: new MemoryStorageEngine() });
  return {
    apply: async (entry: ApplyEntry) => {
      if (typeof entry.data === 'string' && entry.data.includes(POISON)) {
        throw new Error(POISON_MESSAGE);
      }
      return inner.apply(entry);
    },
    snapshot: (boundaryIndex: number) => inner.snapshot(boundaryIndex),
    restore: (data: Buffer) => inner.restore(data),
    lastAppliedIndex: () => inner.lastAppliedIndex(),
  } as IShardReplica;
}

const outbox = {
  append: async () => undefined,
  appendBatch: async () => undefined,
  write: async () => undefined,
  getLastWrittenIndex: async () => 0,
};

/** Start `count` nodes that all host `SHARD_ID`, over real TLS sockets. */
async function startCluster(count: number): Promise<readonly HarnessNode[]> {
  NodeTransport.clearAllShared();
  dataDir = createTempDir('poison-entry');
  const certs = generateClusterCerts(count);
  const ports = await getFreePorts(count);
  const peers = Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    host: '127.0.0.1',
    port: ports[index]!,
  }));
  const members = peers.map((peer) => ({ nodeId: `node-${peer.id}`, raftIndex: peer.id }));
  const nodes: HarnessNode[] = [];

  for (const peer of peers) {
    const transport = new NodeTransport({
      node: { id: peer.id, host: peer.host, port: peer.port },
      peers: peers.filter((other) => other.id !== peer.id),
      tls: certs.nodes[peer.id - 1]!,
    });
    await transport.start();
    const manager = new RaftGroupManager(outbox, TICK_MS);
    manager.setSharedTransport(transport);
    manager.registerShardWithReplica(SHARD_ID, poisonableReplica(SHARD_ID, dataDir), members, peer.id, {
      storagePath: join(dataDir, `shard-${SHARD_ID}-node-${peer.id}.db`),
      useInMemoryStorage: false,
    });
    nodes.push({ id: peer.id, manager, transport });
  }

  await Promise.all(nodes.map((node) => node.manager.start()));
  await Promise.all(nodes.map((node) => node.manager.waitForRaftLeaders(LEADER_TIMEOUT_MS)));
  started.push(...nodes);
  return nodes;
}

async function findLeader(nodes: readonly HarnessNode[]): Promise<HarnessNode> {
  const deadline = Date.now() + LEADER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const node of nodes) {
      if (await node.manager.isLeader(String(SHARD_ID))) return node;
    }
    await sleep(100);
  }
  throw new Error('no leader was elected');
}

/** The payload an engine accepts, plus the word this harness reacts to. */
function entry(key: string): { command: string; data: string } {
  return { command: 'put', data: JSON.stringify({ op: 'put', key, value: 'x' }) };
}

afterEach(async () => {
  for (const node of started.splice(0)) {
    await node.manager.stop().catch(() => undefined);
    await node.transport.stop().catch(() => undefined);
  }
  if (dataDir !== '') {
    cleanupTempDir(dataDir);
    dataDir = '';
  }
});

describe('an entry the engine refused', () => {
  it('AC-C23: is recorded at its own index, with the message the engine raised', async () => {
    const nodes = await startCluster(1);
    const node = nodes[0]!;
    const group = node.manager.getGroup(SHARD_ID)!;
    const port = clusterControlPort({ manager: node.manager });

    await group.proposeAt(entry('before'));
    const poison = await group.proposeAt(entry(`${POISON}-AC23`));

    // The refusal happens on the apply side, after the entry commits: a client is
    // still told its write was accepted. That is Raft, and it is why the record has
    // to exist — the acknowledgement and the rejection are separated in time.
    await sleep(500);

    const detail = await port.group!(String(SHARD_ID));
    expect(detail!.applyFailure).not.toBeNull();
    expect(detail!.applyFailure!.index).toBe(poison.index);
    expect(detail!.applyFailure!.term).toBeGreaterThanOrEqual(1);
    expect(detail!.applyFailure!.message).toContain(POISON_MESSAGE);
    expect(detail!.applyFailure!.at).toBeGreaterThan(0);
    expect(detail!.applyFailure!.at).toBeLessThanOrEqual(Date.now());

    // The gap is one, and it stays one: `appliedIndex` never becomes `commitIndex`,
    // which is exactly the shape a reader has to be able to tell apart from lag.
    expect(detail!.appliedIndex).toBe(poison.index - 1);
    expect(detail!.commitIndex).toBe(poison.index);

    // And the node is fail-stopped: a refusal is not retried in place.
    await expect(group.proposeAt(entry('after'))).rejects.toThrow(/Node is not started/);
  }, 120_000);

  it('AC-C24: a group that refused nothing reports null, and the status agrees', async () => {
    const nodes = await startCluster(1);
    const node = nodes[0]!;
    const group = node.manager.getGroup(SHARD_ID)!;
    const port = clusterControlPort({ manager: node.manager });

    await group.proposeAt(entry('healthy'));
    await sleep(200);

    const detail = await port.group!(String(SHARD_ID));
    // `null`, not `{ index: 0, term: 0, message: '' }`: a zeroed record would read
    // as "an entry at index 0 was refused", and index 0 is the empty log.
    expect(detail!.applyFailure).toBeNull();
    expect(await group.getApplyFailure()).toBeNull();
    expect((await group.getRaftAdapter().getStatus()).applyFailure).toBeNull();
  }, 120_000);

  it('AC-C25: a poison entry stops every replica of a three-node group at the same index', async () => {
    // A poison entry is not a per-node accident. It is committed, so it is in every
    // replica's log, and each replica's engine refuses it independently — which
    // means the whole shard stops accepting writes, not just the node that happened
    // to be leader. A control plane that reported this as one unhealthy replica
    // would send an operator to the wrong place.
    const nodes = await startCluster(3);
    const leader = await findLeader(nodes);
    const group = leader.manager.getGroup(SHARD_ID)!;

    const poison = await group.proposeAt(entry(`${POISON}-AC25`));

    const deadline = Date.now() + 30_000;
    let observed: ReadonlyArray<{
      id: number;
      failedAt: number | null;
      commit: number;
      applied: number;
      role: string;
    }> = [];
    while (Date.now() < deadline) {
      observed = await Promise.all(
        nodes.map(async (node) => {
          const live = node.manager.getGroup(SHARD_ID)!;
          const progress = await live.getProgress();
          return {
            id: node.id,
            failedAt: live.getApplyFailure()?.index ?? null,
            commit: progress.commit ?? 0,
            applied: progress.applied ?? 0,
            role: String((await live.getRaftAdapter().getStatus())?.role ?? 'unknown'),
          };
        }),
      );
      if (observed.every((node) => node.failedAt === poison.index)) break;
      await sleep(100);
    }

    expect(observed.map((node) => node.failedAt)).toEqual([poison.index, poison.index, poison.index]);

    // Every node's own control plane attributes the stop to the same entry.
    for (const node of nodes) {
      const detail = await clusterControlPort({ manager: node.manager }).group!(String(SHARD_ID));
      expect(detail!.applyFailure!.index).toBe(poison.index);
      expect(detail!.applyFailure!.message).toContain(POISON_MESSAGE);
    }
  }, 180_000);
});
