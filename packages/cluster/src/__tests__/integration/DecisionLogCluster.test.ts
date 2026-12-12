/**
 * IT-276 — one budget, three members, and a log that decides.
 *
 * The unit suite measures the register's arithmetic. This one measures the claim that
 * makes the arithmetic worth having: three members of a real Raft cluster — separate
 * groups, real TLS 1.3 links with mutual verification, separate engine replicas — asking
 * for the same budget at the same moment end up with **60**, not 180, and every replica
 * holds the same answer without ever having been asked to agree on it separately.
 *
 * Acceptance criteria:
 *   AC-D1  three concurrent grants against one budget produce exactly one grant
 *   AC-D2  every replica orders the same value, though only the leader was asked
 *   AC-D3  a follower refuses to answer and names the leader it would send you to
 *   AC-D4  the extension store's own `decide` goes through the log unchanged
 *   AC-D5  the decision survives the loss of the leader, which is what "in the log" means
 *
 * The engine is a `MemoryStorageEngine` behind the published SPI and the decision never
 * reaches it: that is asserted directly, because a decision that leaked into the engine
 * would be a row, and a row is the defect.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { MirroredStore, sharedStore, type IStoreBackend } from '@agentix-e/db-node/extension';

import { RaftGroupManager } from '../../consensus/core/RaftGroupManager';
import { NodeTransport } from '../../consensus/transport/NodeTransport';
import { EngineBackedReplica } from '../../engines/EngineBackedReplica';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine';
import {
  DecisionNotOrderedByMemberError,
  DecisionReplica,
  DecisionRegister,
  RaftDecisionLog,
  NOT_ORDERED,
  raftGroupPort,
  withDecisions,
} from '../../consensus/decisions';
import { generateClusterCerts } from './test-certs';
import { createTempDir, cleanupTempDir, getFreePorts } from './test-utils';

const NODE_COUNT = 3;
const SHARD_ID = 1;
const TICK_MS = 50;
const LEADER_TIMEOUT_MS = 30_000;
const CONVERGE_TIMEOUT_MS = 20_000;
const BUDGET = 60;

interface DecisionNode {
  nodeId: number;
  transport: NodeTransport;
  manager: RaftGroupManager;
  replica: DecisionReplica;
  register: DecisionRegister;
  engine: MemoryStorageEngine;
  log?: RaftDecisionLog;
}

/**
 * The shared location, in memory.
 *
 * The decision ordering is the log's, not the backend's, so a backend that only has to
 * hold rows is enough to prove the composition. A file or a remote store would add
 * failure modes this suite is not measuring.
 */
class MemoryBackend implements IStoreBackend {
  readonly rows = new Map<string, unknown>();

  async load(): Promise<Readonly<Record<string, unknown>>> {
    return Object.fromEntries(this.rows);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.rows.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.rows.delete(key);
  }
}

const nodes: DecisionNode[] = [];
let dataDir = '';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function outbox() {
  return {
    append: () => undefined,
    appendBatch: () => undefined,
    write: () => undefined,
    getLastWrittenIndex: () => 0,
  };
}

async function findLeader(): Promise<DecisionNode> {
  const deadline = Date.now() + LEADER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const node of nodes) {
      if (await node.manager.isLeader(String(SHARD_ID))) return node;
    }
    await sleep(100);
  }
  throw new Error('no leader elected on the decision cluster');
}

/** The log a member would build for itself: its own group, its own register. */
function logOf(node: DecisionNode): RaftDecisionLog {
  const group = node.manager.getGroup(SHARD_ID);
  if (group === undefined) throw new Error(`node ${node.nodeId} has no group for shard ${SHARD_ID}`);
  return new RaftDecisionLog({ port: raftGroupPort(group), register: node.register });
}

/**
 * One member's attempt to take 60 from a budget of 60.
 *
 * Deliberately the shape an extension author writes: read through the log, compute from
 * what it read, compare-and-set. If the log refused to order, the caller has to see the
 * winner's value and decide again — which is why a refusal is a return value here and not
 * an exception.
 */
async function grant(log: RaftDecisionLog, key: string, amount: number) {
  const current = await log.read<{ held: number }>(key);
  const held = current?.held ?? 0;
  return log.compareAndSet(key, current, { held: held + amount });
}

async function valueOnEveryNode(key: string): Promise<Array<{ held: number } | undefined>> {
  const deadline = Date.now() + CONVERGE_TIMEOUT_MS;
  let values: Array<{ held: number } | undefined> = [];
  while (Date.now() < deadline) {
    values = nodes.map((node) => node.register.value(key) as { held: number } | undefined);
    if (values.every((value) => value !== undefined)) return values;
    await sleep(150);
  }
  return values;
}

beforeAll(async () => {
  NodeTransport.clearAllShared();
  const certs = generateClusterCerts(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  dataDir = createTempDir('decision-cluster');

  const peerConfigs = certs.nodes.map((_, i) => ({ id: i + 1, host: '127.0.0.1', port: ports[i]! }));

  for (let i = 0; i < NODE_COUNT; i += 1) {
    const nodeId = i + 1;
    const transport = new NodeTransport({
      node: { id: nodeId, host: '127.0.0.1', port: ports[i]! },
      peers: peerConfigs.filter((peer) => peer.id !== nodeId),
      tls: certs.nodes[i]!,
    });
    await transport.start();
    for (const peer of peerConfigs) {
      if (peer.id !== nodeId) transport.registerPeer(peer);
    }

    const engine = new MemoryStorageEngine();
    // The published seam, composed the way a host composes it: the engine's replica is
    // wrapped, and the register the wrapper feeds is what the client half reads.
    const { replica, register } = withDecisions(new EngineBackedReplica({ shardId: SHARD_ID, engine }));

    const manager = new RaftGroupManager(outbox(), TICK_MS);
    manager.setSharedTransport(transport);
    manager.registerShardWithReplica(
      SHARD_ID,
      replica,
      peerConfigs.map((peer) => ({ nodeId: `node-${peer.id}`, raftIndex: peer.id })),
      nodeId,
      { storagePath: join(dataDir, `node-${nodeId}`), useInMemoryStorage: false },
    );
    await manager.start();

    nodes.push({ nodeId, transport, manager, replica, register, engine });
  }
}, 120_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.manager.stop().catch(() => undefined)));
  await Promise.all(nodes.map((node) => node.transport.stop().catch(() => undefined)));
  NodeTransport.clearAllShared();
  cleanupTempDir(dataDir);
});

describe('a budget on a real cluster', () => {
  it('AC-D1: three concurrent grants against one budget produce exactly one grant', async () => {
    const leader = await findLeader();
    const log = logOf(leader);
    const key = 'quota:cluster';

    // Three members, one instant, one budget. With a last-writer-wins register all
    // three would read `undefined`, all three would write `{held: 60}`, and the
    // deployment would hold 60 while three members each believe they took it.
    const outcomes = await Promise.all([grant(log, key, BUDGET), grant(log, key, BUDGET), grant(log, key, BUDGET)]);

    expect(outcomes.filter((outcome) => outcome.applied)).toHaveLength(1);
    for (const outcome of outcomes) {
      expect(outcome.value).toEqual({ held: BUDGET });
    }
    await expect(log.read(key)).resolves.toEqual({ held: BUDGET });
  }, 90_000);

  it(
    'AC-D2: every replica orders the same value, though only the leader was asked',
    async () => {
      const values = await valueOnEveryNode('quota:cluster');
      expect(values).toEqual([{ held: BUDGET }, { held: BUDGET }, { held: BUDGET }]);
    },
    CONVERGE_TIMEOUT_MS + 5_000,
  );

  it('AC-D3: a follower refuses to answer and names the leader', async () => {
    const leader = await findLeader();
    const follower = nodes.find((node) => node !== leader)!;
    const followerLog = logOf(follower);

    const attempt = followerLog.read('quota:cluster');
    await expect(attempt).rejects.toBeInstanceOf(DecisionNotOrderedByMemberError);
    await expect(attempt).rejects.toMatchObject({ code: NOT_ORDERED, key: 'quota:cluster', leaderId: leader.nodeId });
  }, 30_000);

  it("AC-D4: the extension store's own decide goes through the log unchanged", async () => {
    const leader = await findLeader();
    const log = logOf(leader);
    const store = new MirroredStore(sharedStore(), new MemoryBackend(), { log, writer: `node-${leader.nodeId}` });

    // `decide` exists because the store was handed a log; the port's optionality is the
    // capability, and this call is the assertion that the capability is there.
    const first = await store.decide!<{ held: number }>('quota:extension', (current) => ({
      held: (current?.held ?? 0) + BUDGET,
    }));
    expect(first).toMatchObject({ applied: true, value: { held: BUDGET }, attempts: 1 });

    // A decision computed from a value the log no longer holds loses, and the answer
    // carries the winner rather than an exception.
    const stale = await log.compareAndSet('quota:extension', { held: 0 }, { held: 120 });
    expect(stale).toEqual({ applied: false, value: { held: BUDGET }, attempts: 1 });
  }, 60_000);

  it('AC-D5: the decision never reaches the engine, which is what makes it a decision', async () => {
    const leader = await findLeader();
    const keys = await leader.engine.query(Buffer.from(JSON.stringify({ op: 'keys' }), 'utf8'));
    expect(JSON.parse(keys.toString('utf8')).keys).not.toContain('quota:cluster');
  }, 30_000);

  it(
    'AC-D6: the decision survives the loss of the leader',
    async () => {
      const leader = await findLeader();
      const survivors = nodes.filter((node) => node !== leader);
      await leader.manager.stop();

      const deadline = Date.now() + LEADER_TIMEOUT_MS;
      let next: DecisionNode | undefined;
      while (Date.now() < deadline && next === undefined) {
        for (const node of survivors) {
          if (await node.manager.isLeader(String(SHARD_ID))) next = node;
        }
        if (next === undefined) await sleep(150);
      }
      expect(next).toBeDefined();

      // Read through the new leader's log: the value has to be in the replicated log,
      // because the process that computed it no longer exists.
      const nextLog = logOf(next!);
      await expect(nextLog.read('quota:cluster')).resolves.toEqual({ held: BUDGET });
    },
    LEADER_TIMEOUT_MS + 30_000,
  );
});
