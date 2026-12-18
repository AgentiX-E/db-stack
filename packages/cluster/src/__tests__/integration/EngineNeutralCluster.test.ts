/**
 * Engine-neutral I/O on a real mTLS Raft cluster.
 *
 * IT-138/139/140 installed EngineIOHooks in unit tests, but no real transport
 * run ever installed them. This suite closes that gap: three nodes, each with a
 * RaftGroupManager over a real NodeTransport (TLS 1.3, mutual verification),
 * install an engine whose wire format is opaque bytes — not SQL and not a PG
 * port. The middleware must replicate and route those bytes without ever
 * interpreting them.
 *
 * Acceptance criteria:
 *   AC-E1  a cluster with NO data-port map elects a leader purely through the
 *          installed isLocalLeader resolver
 *   AC-E2  readBytes() evaluates an opaque request through the engine handler
 *          and returns the engine's real answer
 *   AC-E3  a non-SQL entry proposed on a follower reaches the leader through
 *          the forward hook and is applied on every node — it is not dropped
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { RaftGroupManager } from '../../consensus/core/RaftGroupManager';
import { NodeTransport } from '../../consensus/transport/NodeTransport';
import { EngineBackedReplica } from '../../engines/EngineBackedReplica';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine';
import { generateClusterCerts } from './test-certs';
import { getFreePorts, createTempDir, cleanupTempDir } from './test-utils';

const NODE_COUNT = 3;
const SHARD_ID = 1;
const TICK_MS = 50;
const LEADER_TIMEOUT_MS = 30_000;
const COMMIT_TIMEOUT_MS = 20_000;

interface EngineNode {
  nodeId: number;
  transport: NodeTransport;
  manager: RaftGroupManager;
  replica: EngineBackedReplica;
  engine: MemoryStorageEngine;
  readHandler: ReturnType<typeof vi.fn>;
  forwardHandler: ReturnType<typeof vi.fn>;
}

const nodes: EngineNode[] = [];
let dataDir = '';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function outbox() {
  return {
    append: vi.fn().mockResolvedValue(undefined),
    appendBatch: vi.fn().mockResolvedValue(undefined),
    write: vi.fn().mockResolvedValue(undefined),
    getLastWrittenIndex: vi.fn().mockResolvedValue(0),
  };
}

function kvRequest(key: string): Buffer {
  return Buffer.from(JSON.stringify({ op: 'get', key }), 'utf8');
}

function kvWrite(key: string, value: string): string {
  return JSON.stringify({ op: 'put', key, value });
}

async function findLeader(): Promise<EngineNode> {
  const deadline = Date.now() + LEADER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const node of nodes) {
      if (await node.manager.isLeader(String(SHARD_ID))) return node;
    }
    await sleep(100);
  }
  throw new Error('no leader elected on the engine-neutral cluster');
}

async function waitForValue(key: string, expected: string, timeoutMs = COMMIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const values = await Promise.all(nodes.map((n) => n.replica.query(kvRequest(key))));
    const decoded = values.map((v) => JSON.parse(v.toString('utf8')).value);
    if (decoded.every((v) => v === expected)) return;
    await sleep(150);
  }
  throw new Error(`value ${key} did not converge to ${expected} on all nodes`);
}

beforeAll(async () => {
  NodeTransport.clearAllShared();
  const certs = generateClusterCerts(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  dataDir = createTempDir('engine-neutral-cluster');

  const peerConfigs = certs.nodes.map((_, i) => ({
    id: i + 1,
    host: '127.0.0.1',
    port: ports[i]!,
  }));

  for (let i = 0; i < NODE_COUNT; i += 1) {
    const nodeId = i + 1;
    const transport = new NodeTransport({
      node: { id: nodeId, host: '127.0.0.1', port: ports[i]! },
      peers: peerConfigs.filter((p) => p.id !== nodeId),
      tls: certs.nodes[i]!,
    });
    await transport.start();
    for (const peer of peerConfigs) {
      if (peer.id !== nodeId) transport.registerPeer(peer);
    }

    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: SHARD_ID, engine });

    // The engine's own read handler: it decodes the opaque request itself. The
    // middleware never sees JSON, SQL or a key — only bytes.
    const readHandler = vi.fn(async (request: Buffer) => replica.query(request));
    // Locality resolver: node id equals raft index, no PG port anywhere.
    const isLocalLeader = (leaderId: number): boolean => leaderId === nodeId;
    // An engine's forward callback delivers the whole entry to the leader over
    // the engine's own transport. In this in-process harness that transport is
    // the leader's manager; the callback resolves the current leader and hands
    // the untouched entry over. This is exactly the seam the legacy path used
    // to skip (SQL extraction) or silently drop (non-SQL payload).
    const forwardHandler = vi.fn(async (_shardId: number, leaderId: number, entry: any) => {
      const leaderNode = nodes.find((n) => n.nodeId === leaderId);
      if (!leaderNode) throw new Error(`no local harness node for leader ${leaderId}`);
      await leaderNode.manager.propose(_shardId, entry);
    });

    const manager = new RaftGroupManager(outbox(), TICK_MS);
    manager.setSharedTransport(transport);
    manager.setEngineHooks({ read: readHandler, forward: forwardHandler, isLocalLeader });
    manager.registerShardWithReplica(
      SHARD_ID,
      replica,
      peerConfigs.map((p) => ({ nodeId: `node-${p.id}`, raftIndex: p.id })),
      nodeId,
      { storagePath: join(dataDir, `node-${nodeId}`), useInMemoryStorage: false },
    );
    await manager.start();

    nodes.push({ nodeId, transport, manager, replica, engine, readHandler, forwardHandler });
  }
}, 120_000);

afterAll(async () => {
  await Promise.all(nodes.map((n) => n.manager.stop().catch(() => undefined)));
  await Promise.all(nodes.map((n) => n.transport.stop().catch(() => undefined)));
  NodeTransport.clearAllShared();
  cleanupTempDir(dataDir);
});

describe('engine-neutral I/O on a real mTLS cluster', () => {
  it(
    'AC-E1: elects a leader with no PG-port mapping, using only the resolver',
    async () => {
      const leader = await findLeader();
      expect(leader).toBeDefined();
      // No data port was published on any manager — locality came from the hook.
      for (const node of nodes) {
        expect(node.manager.getLocalDataPort()).toBe(0);
      }
    },
    LEADER_TIMEOUT_MS + 5000,
  );

  it(
    'AC-E2: readBytes returns the engine answer without the middleware parsing bytes',
    async () => {
      const leader = await findLeader();
      // `data` is carried as a string so it survives the JSON round-trip through
      // Raft intact; the replica converts it to the engine's opaque payload bytes.
      await leader.manager.propose(SHARD_ID, { data: kvWrite('engine-key', 'engine-value'), command: 'kv' });
      await waitForValue('engine-key', 'engine-value');

      const response = await leader.manager.readBytes(SHARD_ID, kvRequest('engine-key'));
      expect(JSON.parse(response.toString('utf8')).value).toBe('engine-value');
      // The read went through the installed handler, not the replica's SQL query.
      expect(leader.readHandler).toHaveBeenCalled();
    },
    COMMIT_TIMEOUT_MS + 20_000,
  );

  it(
    'AC-E3: a non-SQL entry on a follower reaches the leader and every node',
    async () => {
      const leader = await findLeader();
      const follower = nodes.find((n) => n !== leader)!;
      // A payload with no `data.sql` at all — the exact shape the legacy path
      // silently dropped. The engine interprets `data` as its own bytes.
      const opaque = kvWrite('opaque-key', 'opaque-value');
      await follower.manager.propose(SHARD_ID, { data: opaque, command: 'kv' });
      await waitForValue('opaque-key', 'opaque-value');

      // The forward hook on the follower was actually exercised.
      expect(follower.forwardHandler).toHaveBeenCalled();
    },
    COMMIT_TIMEOUT_MS + 20_000,
  );
});
