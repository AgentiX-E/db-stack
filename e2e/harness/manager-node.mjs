/**
 * One OS process: a real `RaftGroupManager` with a real mTLS transport and a real
 * control plane in front of it.
 *
 * Why a second cluster harness exists
 * -----------------------------------
 * `raft-node.mjs` drives `RaftAdapter` directly, which is the right subject for the
 * durability and membership claims. The control plane does not front an adapter: it
 * fronts a `RaftGroupManager`, through `clusterControlPort` and `statusControlPort`.
 * Until this file existed, C-02 and C-11 … C-16 had only ever been answered from a
 * manager the test process itself had built — every object in one hand, no socket,
 * no second process to disagree with. That is exactly the arrangement in which a
 * status page can agree with a group page and both be wrong.
 *
 * This process owns nothing artificial: the transport is a `NodeTransport` over
 * TLS 1.3 with mutual verification, the group's log is SQLite on disk, the engine
 * behind the replica is the published `MemoryStorageEngine`, and the control plane
 * is the shipping `ControlServer`. The test reaches it only over HTTP.
 *
 * IPC contract
 * ------------
 *   parent → node : { cmd: 'propose', data } | { cmd: 'stop' }
 *   node → parent : { type: 'ready', data: { controlPort, peerPort, pid } }
 *                   { type: 'proposed', data: { index, term } }
 *                   { type: 'error', data } | { type: 'stopped' }
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { RaftGroupManager, NodeTransport, EngineBackedReplica, MemoryStorageEngine } from '@agentix-e/db-cluster';
import { clusterControlPort, statusControlPort } from '@agentix-e/db-cluster/assemblers';
import { ControlServer } from '@agentix-e/db-node/control';

const RAW = process.env.MANAGER_NODE_CONFIG;
if (!RAW) {
  process.stderr.write('[manager-node] MANAGER_NODE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

const SHARD_ID = cfg.shardId ?? 1;

function send(message) {
  process.send?.(message);
}

/** The outbox this harness does not use: no cross-datacenter delivery here. */
const NO_OUTBOX = {
  append: async () => undefined,
  appendBatch: async () => undefined,
  write: async () => undefined,
  getLastWrittenIndex: async () => 0,
};

let manager;
let transport;
let server;
/** The replica whose envelope C-20 corrupts on purpose. */
let replica;
/**
 * The last envelope this node's engine produced.
 *
 * C-20 hands the drill bytes from *this* process rather than letting it synthesize
 * an envelope: the checksum path under test is the one a restore runs, and a
 * synthesized buffer would prove the codec while saying nothing about the engine
 * behind it. Refreshed whenever the apply loop moves, so the bytes are of a state
 * the node actually reached.
 */
let snapshotBytes = null;

/** Re-read the engine's own envelope, keeping the previous one if it refuses. */
async function refreshSnapshot() {
  try {
    snapshotBytes = await replica.snapshot(replica.lastAppliedIndex());
  } catch {
    // A replica that cannot serialize is a fact the drill will report; keeping the
    // previous envelope would make it look like a snapshot of the current state.
    snapshotBytes = null;
  }
}

/** Await a predicate with a deadline, so a slow disk is a wait and a wedge is a failure. */
async function until(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waited ${timeoutMs} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function main() {
  mkdirSync(cfg.dataDir, { recursive: true });

  transport = new NodeTransport({
    node: { id: cfg.id, host: cfg.host, port: cfg.port },
    peers: cfg.peers.map((peer) => ({ id: peer.id, host: peer.host, port: peer.port })),
    tls: cfg.cert,
    connectTimeoutMs: 5_000,
    initialRetryMs: 100,
    maxRetryMs: 5_000,
  });
  await transport.start();
  for (const peer of cfg.peers) transport.registerPeer(peer);

  manager = new RaftGroupManager(NO_OUTBOX, cfg.tickMs ?? 50);
  manager.setSharedTransport(transport);
  replica = new EngineBackedReplica({ shardId: SHARD_ID, engine: new MemoryStorageEngine() });
  manager.registerShardWithReplica(
    SHARD_ID,
    replica,
    [{ id: cfg.id, host: cfg.host, port: cfg.port }, ...cfg.peers].map((peer) => ({
      nodeId: `node-${peer.id}`,
      raftIndex: peer.id,
    })),
    cfg.id,
    // Durable by default: a log in memory would make the restart cases meaningless.
    { storagePath: join(cfg.dataDir, `shard-${SHARD_ID}.db`), useInMemoryStorage: false },
  );
  await manager.start();

  /**
   * C-19 … C-22's write seam.
   *
   * The harness commits through the group the control plane reports, and answers
   * the position Raft assigned to *that* entry. It writes the same `{op, key,
   * value}` the engine decodes, because a drill that invented its own payload could
   * stop a node whose engine refuses shapes it never learned.
   */
  const writes = {
    commit: async (payload) => {
      const group = manager.getGroup(SHARD_ID);
      if (!group) throw new Error(`shard ${SHARD_ID} is not served by this node`);
      if (!(await group.isLeader())) throw new Error('this node is not the leader');
      const position = await group.proposeAt({
        data: JSON.stringify({
          op: 'put',
          key: `drill-${payload.drill}-${payload.ordinal}`,
          value: String(payload.ordinal),
        }),
      });
      return position.index;
    },
  };

  const cluster = clusterControlPort({
    manager,
    writes,
    readSnapshot: () => snapshotBytes,
    // Derived per request: a group registered after this port was assembled still
    // answers with the seam of the transport it is actually using.
    partitions: (groupId) => {
      const shardId = Number(groupId);
      if (!Number.isSafeInteger(shardId)) return null;
      const group = manager.getGroup(shardId);
      return group ? group.getRaftAdapter().partitionSeam() : null;
    },
  });

  /**
   * C-02, assembled from the same callbacks C-11 answers from.
   *
   * The groups callback is `clusterControlPort.groups` itself, not a second query:
   * a status page that asked the cluster on its own would be free to disagree with
   * the cluster page, which is the defect AC-C37 is written for.
   */
  const status = statusControlPort({ groups: () => cluster.groups() });

  server = new ControlServer({
    port: 0,
    host: '127.0.0.1',
    authorize: () => ['read', 'admin', 'audit'],
    capabilities: { cluster, status },
    identity: {
      role: 'cluster-node',
      pid: process.pid,
      modules: ['cluster', 'transport', 'engine', 'control'],
    },
  });
  const controlPort = await server.start();

  send({
    type: 'ready',
    data: { controlPort, peerPort: cfg.port, pid: process.pid, nodeId: cfg.id },
  });
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => process.exit(0));
}

main().catch((error) => {
  process.stderr.write(`[manager-node] fatal: ${error?.stack ?? error}\n`);
  send({ type: 'error', data: String(error?.message ?? error), fatal: true });
  process.exit(1);
});

process.on('message', async (message) => {
  if (!message || !message.cmd) return;
  try {
    if (message.cmd === 'propose') {
      const group = manager.getGroup(SHARD_ID);
      if (!group) throw new Error(`shard ${SHARD_ID} is not served by this node`);
      const position = await group.proposeAt({ data: message.data });
      // Answer after the apply loop has reached the position, so a caller that reads
      // the engine next is reading a state that includes this write.
      await until(
        async () => (await group.getProgress()).applied >= position.index,
        20_000,
        `shard ${SHARD_ID} to apply index ${position.index}`,
      );
      await refreshSnapshot();
      send({ type: 'proposed', data: position });
    } else if (message.cmd === 'read') {
      // The engine's own read path, not a map this harness keeps: a drill that
      // compared its history against a copy would be judging the copy.
      const response = await replica.query(Buffer.from(JSON.stringify({ op: 'get', key: message.key }), 'utf8'));
      send({ type: 'read', data: { key: message.key, value: JSON.parse(response.toString('utf8')).value ?? null } });
    } else if (message.cmd === 'applied') {
      // The position the engine says it has reached, which is the only number a
      // test may compare against a commit index: a log position is not an applied one.
      const group = manager.getGroup(SHARD_ID);
      const progress = await group.getProgress();
      send({ type: 'applied', data: { commit: progress.commit, applied: progress.applied } });
    } else if (message.cmd === 'untilApplied') {
      const group = manager.getGroup(SHARD_ID);
      await until(
        async () => {
          const progress = await group.getProgress();
          return progress.applied >= message.index;
        },
        20_000,
        `shard ${SHARD_ID} to apply index ${message.index}`,
      );
      send({ type: 'applied', data: { index: message.index } });
    } else if (message.cmd === 'stop') {
      await server?.stop().catch(() => undefined);
      await manager?.stop().catch(() => undefined);
      await transport?.stop().catch(() => undefined);
      send({ type: 'stopped' });
      setTimeout(() => process.exit(0), 50);
    }
  } catch (error) {
    send({ type: 'error', data: String(error?.message ?? error) });
  }
});
