/**
 * One OS process = one Raft group + one access face.
 *
 * This is the shape the access layer exists for, and the shape that was
 * previously impossible to build: a `RaftGroup` could only be run through a
 * `RaftGroupManager`, which also owns sharding, PITR and a PostgreSQL pool. Here
 * the group is constructed directly, given its own TLS listener, and fronted by a
 * `FrameHost` that answers the frame protocol through `RaftGroupCommandPort`.
 *
 * Everything the suite asserts crosses a real boundary:
 *
 *   - a client talks to the face over a TCP socket, in this process's event loop
 *     but not in its memory;
 *   - the face forwards to the group, which replicates over mTLS to the other
 *     processes;
 *   - the group applies to `FileKvEngine`, which persists to disk, so killing this
 *     process is a real crash and reading afterwards is a real recovery.
 *
 * IPC contract
 * ------------
 *   parent → node : { cmd: 'status' } | { cmd: 'stop' }
 *   node → parent : { type: 'ready' | 'status' | 'error' | 'stopped', ... }
 *
 * The data path deliberately does *not* go through IPC: a test that proposed over
 * the parent's channel would be testing the harness's forwarding, not the face's.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EngineBackedReplica, FollowerReadBarrier, RaftGroup } from '@agentix-e/db-cluster';
import { FrameHost, RaftGroupCommandPort } from '@agentix-e/db-cluster/edge';
import { FileKvEngine } from './file-kv-engine.mjs';

const RAW = process.env.EDGE_NODE_CONFIG;
if (!RAW) {
  process.stderr.write('[edge-node] EDGE_NODE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

let group;
let replica;
let engine;
let host;
let stopped = false;

function send(message) {
  process.send?.(message);
}

/** The engine's own encoding; the port never learns what a command means. */
const codec = {
  write(request) {
    return {
      // The replica's dispatch key. Supplied by the engine side, never by the port.
      command: 'kv',
      msgId: typeof request.msgId === 'string' ? request.msgId : `w-${cfg.id}-${Date.now()}-${Math.random()}`,
      type: 'exec',
      data: JSON.stringify({ op: 'put', key: String(request.key), value: String(request.value) }),
    };
  },
  batch(request) {
    return (Array.isArray(request.entries) ? request.entries : []).map((entry) =>
      codec.write({ ...entry, msgId: entry && typeof entry.msgId === 'string' ? entry.msgId : undefined }),
    );
  },
  async read(request) {
    const op = request.op ?? 'get';
    const query =
      op === 'keys' ? { op: 'keys' } : op === 'size' ? { op: 'size' } : { op: 'get', key: String(request.key) };
    const response = await engine.query(Buffer.from(JSON.stringify(query), 'utf8'));
    return JSON.parse(response.toString('utf8'));
  },
};

/**
 * The read-safety signals this host can honestly supply.
 *
 * A leader that still hears a majority can name a read index and call it
 * confirmed. A follower cannot: raft-core exposes no way to obtain a leader's read
 * index, so the honest answer is "no signal", which the barrier turns into a named
 * capability gap rather than a silent green light.
 *
 * The closed timestamp used to be `() => undefined`, with a comment here saying this
 * build had none — true when it was written, false since IT-287 wired
 * `ClosedTimestampTracker`: a follower derives the newest instant it can prove from
 * the last message the leader sent it, minus one round of communicate-and-notice, and
 * a leader's own state is current by definition. Leaving the stub in place meant the
 * one host in the repository that fronts a real group with a real barrier refused
 * every `bounded_stale` read for a reason that no longer existed, so the edge verdict
 * path had never once been exercised against a real proof. It is now the group's own
 * answer, which is also the clock the barrier judges on (IT-304).
 */
const signals = {
  readIndex: async () => {
    if (!(await group.isLeader())) return undefined;
    const [progress, quorum] = await Promise.all([group.getProgress(), group.getRaftAdapter().getQuorumHealth()]);
    return { index: progress.commit ?? 0, quorumConfirmed: quorum ? quorum.hasQuorum : true };
  },
  appliedIndex: () => replica.lastAppliedIndex(),
  closedTimestamp: async () => (await group.closedTimestamp())?.ts,
};

async function main() {
  mkdirSync(cfg.dataDir, { recursive: true });
  engine = new FileKvEngine(join(cfg.dataDir, 'engine'));
  // The engine knows where its state ends; the replica starts there rather than at
  // zero, so a restart does not replay writes the journal already holds.
  replica = new EngineBackedReplica({ shardId: cfg.shardId ?? 0, engine, initialIndex: engine.lastIndex() });

  // One member, because `IOutboxWriter` declares one: the seam counts what it is
  // handed, and the three members this object used to carry were members no component
  // called — `appendBatch` on a build that never batches, `write` and
  // `getLastWrittenIndex` on an interface that no longer asks for them.
  const outbox = {
    records: 0,
    append() {
      this.records += 1;
    },
  };

  group = new RaftGroup(
    cfg.shardId ?? 0,
    {
      id: cfg.id,
      peers: cfg.peers.map((peer) => peer.id),
      electionTick: cfg.electionTick ?? 10,
      heartbeatTick: cfg.heartbeatTick ?? 3,
      tickIntervalMs: cfg.tickIntervalMs ?? 50,
      storagePath: join(cfg.dataDir, 'raft.db'),
      snapshotInterval: cfg.snapshotInterval ?? 1000,
      environment: 'development',
      preVote: true,
      checkQuorum: true,
      enableInstallSnapshot: cfg.enableInstallSnapshot ?? false,
    },
    replica,
    outbox,
  );

  await group.init(undefined, {
    node: { id: cfg.id, host: cfg.host, port: cfg.port },
    peers: cfg.peers,
    tls: { cert: cfg.cert.cert, key: cfg.cert.key, ca: cfg.cert.ca },
    connectTimeoutMs: 5000,
    initialRetryMs: 100,
    maxRetryMs: 5000,
  });

  const port = new RaftGroupCommandPort({
    group,
    replica,
    codec,
    barrier: new FollowerReadBarrier(signals),
    leaderPort: (nodeId) => cfg.edgePeers?.[nodeId],
  });

  host = new FrameHost(port, { listen: { host: cfg.edgeHost ?? '127.0.0.1', port: cfg.edgePort } });
  const bound = await host.listen();

  send({ type: 'ready', nodeId: cfg.id, data: { raftPort: cfg.port, edgePort: bound.port, pid: process.pid } });

  process.on('message', async (msg) => {
    if (!msg || !msg.cmd) return;
    try {
      if (msg.cmd === 'status') {
        const [isLeader, term, leader, progress] = await Promise.all([
          group.isLeader(),
          group.getTerm(),
          group.getLeader(),
          group.getProgress(),
        ]);
        const keys = await codec.read({ op: 'keys' });
        // The proof and the clock it is stamped by, reported together: a suite that
        // wants "a proof this node can no longer refresh" has to measure its age on the
        // node's clock, and a suite that measures it on its own would be asserting the
        // very thing IT-304 removed.
        const closed = await group.closedTimestamp();
        send({
          type: 'status',
          nodeId: cfg.id,
          data: {
            id: cfg.id,
            pid: process.pid,
            isLeader,
            term,
            leaderId: leader === null ? null : String(leader),
            commitIndex: progress.commit ?? 0,
            appliedIndex: progress.applied ?? 0,
            replicaApplied: replica.lastAppliedIndex(),
            keys: keys.keys,
            edgePort: host.port,
            face: host.stats(),
            outboxRecords: outbox.records,
            nowMs: Date.now(),
            closedTimestamp: closed === null ? null : { ts: closed.ts, index: closed.index, marginMs: closed.marginMs },
          },
        });
      } else if (msg.cmd === 'stop') {
        stopped = true;
        await host.close();
        group.stop();
        send({ type: 'stopped', nodeId: cfg.id });
        setTimeout(() => process.exit(0), 50);
      }
    } catch (error) {
      send({ type: 'error', nodeId: cfg.id, data: String(error instanceof Error ? error.message : error) });
    }
  });
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (!stopped) {
      try {
        group?.stop();
      } catch {
        /* shutting down anyway */
      }
    }
    process.exit(0);
  });
}

main().catch((error) => {
  process.stderr.write(`[edge-node] fatal: ${error?.stack ?? error}\n`);
  send({
    type: 'error',
    nodeId: cfg.id,
    data: String(error?.message ?? error),
    fatal: true,
  });
  process.exit(1);
});
