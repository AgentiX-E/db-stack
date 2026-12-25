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
 *   parent → node : { cmd: 'propose', data } | { cmd: 'proposeRead', sql, params }
 *                   { cmd: 'read:bounded', sql, params, maxStaleMs, nowMs? }
 *                   { cmd: 'readPath' } | { cmd: 'restore' } | { cmd: 'walFloor' }
 *                   { cmd: 'outbox' } | { cmd: 'planUpgrade', request } | { cmd: 'planBatches', input }
 *                   { cmd: 'stop' }
 *   node → parent : { type: 'ready', data: { controlPort, peerPort, pid } }
 *                   { type: 'proposed', data: { index, term } }
 *                   { type: 'read', data: { rows, proof, barrierCalls, progress } }
 *                   { type: 'readPath', data } | { type: 'outbox', data }
 *                   { type: 'error', data } | { type: 'stopped', data: { failures } }
 *
 * The replica is selectable. `engine` (the default) installs a `MemoryStorageEngine`
 * behind `EngineBackedReplica`, which is the arrangement the durability and control
 * cases need, and which makes the SQL path refuse by design. `sql` registers a
 * `SqlReplica` over SQLite, whose `query()` is the port `proposeRead()` answers
 * through — the arrangement IT-284 measures, previously measured only against a fake.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { RaftGroupManager, NodeTransport, EngineBackedReplica, MemoryStorageEngine } from '@agentix-e/db-cluster';
import { clusterControlPort, createClusterRollingUpgrade, statusControlPort } from '@agentix-e/db-cluster/assemblers';
import { ControlServer, auditStorePort, errorCataloguePort, rollingUpgradesPort } from '@agentix-e/db-node/control';
import { MetricsRegistry } from '@agentix-e/db-node/metrics';
import { FileAuditStore } from '@agentix-e/db-node/audit';

import { SqlReplica } from './sql-replica.mjs';

const RAW = process.env.MANAGER_NODE_CONFIG;
if (!RAW) {
  process.stderr.write('[manager-node] MANAGER_NODE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

/** The build version this process reports to the upgrade orchestrator. */
const VERSION = typeof cfg.version === 'string' && cfg.version.length > 0 ? cfg.version : '1.0.0';

// A replacement that cannot boot is a real rollout failure: the process starts, dies
// before opening a socket, and the host that asked for the replacement observes the
// exit instead of a version. It exists so a suite can exercise the failed-batch and
// rollback branches without editing a data directory.
if (cfg.failStartup === true) {
  process.stderr.write('[manager-node] the requested build failed during startup\n');
  process.exit(3);
}

// A clock that runs ahead, on purpose, before any timer or group exists. A constant offset and
// not a drifting clock: every duration this process measures is unchanged, so the group's own
// timings are untouched and the only thing that moves is what the node says about *when* it is.
// That is the state a VM resumed from a suspend and an NTP step produce, and it is why a
// leader — whose closed timestamp is its own `now` with a margin of 0 — can publish an instant
// nobody has reached (issue #11).
if (typeof cfg.clockSkewMs === 'number' && cfg.clockSkewMs !== 0) {
  const wall = Date.now.bind(Date);
  const skew = cfg.clockSkewMs;
  Date.now = () => wall() + skew;
}

const SHARD_ID = cfg.shardId ?? 1;

function send(message) {
  process.send?.(message);
}

/**
 * The group this process serves, or the refusal that says there is none.
 *
 * Five commands had their own copy of this guard and its sentence. Five copies of a
 * refusal are five chances for one of them to be edited and the other four not, and a
 * harness whose error text differs per command makes a suite assert on whichever copy
 * it happened to reach. The throw is identical to the one each copy made, so the
 * dispatch's own `catch` still turns this into the `error` message it always did.
 */
function servedGroup() {
  const group = manager.getGroup(SHARD_ID);
  if (!group) throw new Error(`shard ${SHARD_ID} is not served by this node`);
  return group;
}

/**
 * The parts of a thrown value a caller can act on.
 *
 * `support.ts` reads `code`, `name`, `reason` and `message` as one shape, and the two
 * read commands each carried their own transcription of it — four `?? null`s per
 * `catch`, eight in the file. Two transcriptions of one contract are one contract plus
 * one future disagreement, so the shape is written once and both catches spread it.
 *
 * The `??` arms are for a value that was thrown rather than an `Error`: the product
 * throws `Error` subclasses, so those arms are the ones a suite cannot reach, which is
 * a reason to have them once and not twice.
 */
function failureOf(error) {
  return {
    code: error?.code ?? null,
    name: error?.name ?? null,
    reason: error?.reason ?? null,
    message: String(error?.message ?? error),
  };
}

/**
 * The CDC seam, recorded rather than discarded.
 *
 * `RaftGroup` hands every committed entry it proposes to one outbox writer, and a
 * cluster-only deployment consumes none of them — so before this object kept
 * anything, a group that had stopped appending looked exactly like one that had
 * not. What a fan-out consumer would checkpoint is the position of the last record
 * it was given, and what it would deduplicate on is the message id, so both are
 * kept: `records` against `distinct` is the count of appends that were not a
 * replay of one already delivered.
 */
const outbox = { records: 0, lastIndex: 0, msgIds: new Set() };
const OUTBOX = {
  append(record) {
    outbox.records += 1;
    outbox.lastIndex = record.raftIndex;
    outbox.msgIds.add(record.msgId);
  },
};

let manager;
let transport;
let server;
/** C-28's registry and the counter the propose path moves. */
let metrics;
let writesCounter;
let commitGauge;
/** C-29's trail: the product's own store, on this process's data directory. */
let audit;
/** The replica whose envelope C-20 corrupts on purpose. */
let replica;
/** Read proofs this process has asked the quorum for. See `readBarrierProbe`. */
let readBarrierCalls = 0;
/**
 * What C-14's `restore` field reports, decided by this process rather than assumed.
 *
 * `none` until an envelope is installed into the engine, `complete` once one has
 * been. A restart that replayed the log instead of restoring a snapshot therefore
 * says `none`, which is the distinction the field exists for: "no snapshot was
 * needed" and "a snapshot was installed" are different facts about a boot, and a
 * host that reported `complete` unconditionally would make a crash drill unable to
 * tell them apart.
 */
let restoreState = 'none';
/** The boundary the installed envelope covered, in this replica's log. */
let restoredIndex = 0;
/**
 * Restores that happened *after* `start()` returned.
 *
 * The same hook fires twice for two different reasons: raft-core loads the envelope
 * this node persisted before it answers `ready`, and later a leader whose log has
 * compacted past this node sends one over the socket. Only the second is a peer
 * catching a replica up, and a suite that could not tell them apart would report
 * "the follower installed a snapshot" for a node that merely rebooted with its own.
 */
let wireInstalls = 0;
/** Set once the group is running, so the restore hook can tell the two apart. */
let booted = false;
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

/**
 * Requests this process sends to the parent that owns the process lifecycle.
 *
 * The upgrade orchestration runs inside the node, so its probe and replacement
 * callbacks cross the same IPC channel the commands use. A request id pairs the
 * reply with the caller; without it two overlapping probes would answer each other.
 */
const parentRequests = new Map();
let nextParentRequestId = 1;

function askParent(command, payload) {
  const id = nextParentRequestId++;
  return new Promise((resolve, reject) => {
    parentRequests.set(id, { resolve, reject });
    send({ type: 'rollout-request', data: { id, command, ...payload } });
  });
}

/** The rolling-upgrade profile when this node hosts the controller. */
let upgradeProfile = null;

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

/** The key an entry carries, when it carries one. */
function keyOfPayload(data) {
  try {
    const parsed = JSON.parse(data);
    return typeof parsed?.key === 'string' ? parsed.key : null;
  } catch {
    return null;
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

/**
 * Stop one resource, keeping the reason it refused.
 *
 * The three stops were three copies of `.catch(() => undefined)`, and swallowing a
 * failure on the way out is the one place it costs the most: a listener that would
 * not close is why the port is still held when the next process binds it, and the
 * suite watching from outside sees only a socket in use. The reason travels back in
 * the `stopped` message instead, and teardown still finishes — a resource that
 * cannot stop must not keep the other two running.
 */
async function stopQuietly(resource) {
  try {
    await resource?.stop();
    return null;
  } catch (error) {
    return String(error?.message ?? error);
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

  manager = new RaftGroupManager(OUTBOX, cfg.tickMs ?? 50);
  manager.setSharedTransport(transport);
  replica =
    cfg.replica === 'sql'
      ? new SqlReplica({ shardId: SHARD_ID, file: join(cfg.dataDir, `shard-${SHARD_ID}-state.db`) })
      : new EngineBackedReplica({ shardId: SHARD_ID, engine: new MemoryStorageEngine() });
  /**
   * The boot path C-14 talks about.
   *
   * `RaftGroup` hands raft-core `installSnapshot: (data) => replica.restore(data)`,
   * so a boot that finds a persisted envelope calls the method patched below. The
   * patch records the boundary the envelope covered; it does not change what the
   * restore does, and the method it calls is the product's.
   */
  const install = replica.restore.bind(replica);
  replica.restore = async (data) => {
    await install(data);
    restoredIndex = replica.lastAppliedIndex();
    restoreState = 'complete';
    if (booted) wireInstalls += 1;
  };
  manager.registerShardWithReplica(
    SHARD_ID,
    replica,
    [{ id: cfg.id, host: cfg.host, port: cfg.port }, ...cfg.peers].map((peer) => ({
      nodeId: `node-${peer.id}`,
      raftIndex: peer.id,
    })),
    cfg.id,
    // Durable by default: a log in memory would make the restart cases meaningless.
    {
      storagePath: join(cfg.dataDir, `shard-${SHARD_ID}.db`),
      useInMemoryStorage: false,
      // Only a deployment that asks for a lease gets one: a read that proved itself is
      // a different claim from a read of local state, and the cases state which they
      // are measuring. `electionTick` is exposed for the same reason in reverse: a
      // lease that expires well inside the election window is what makes "the lease
      // expired, the leader has not" a measurable state rather than a race.
      ...(typeof cfg.readLeaseMs === 'number' ? { readLeaseMs: cfg.readLeaseMs } : {}),
      ...(typeof cfg.electionTick === 'number' ? { electionTick: cfg.electionTick } : {}),
      // A suite that wants a lagging peer to be caught up by an envelope has to
      // arrange the compaction: leaving it to the production interval makes the
      // condition depend on how many writes the machine managed to commit.
      ...(typeof cfg.snapshotInterval === 'number' ? { snapshotInterval: cfg.snapshotInterval } : {}),
    },
  );
  await manager.start();
  booted = true;

  /**
   * How many times this process asked the quorum for a read proof.
   *
   * Wrapped rather than replaced: the adapter's own method still decides. The counter
   * exists because the ordering claim in IT-284 is "no barrier before the port check",
   * and a claim about order needs an event log — an error alone cannot distinguish
   * "refused before the proof" from "refused after it".
   */
  const readBarrierProbe = manager.getGroup(SHARD_ID).getRaftAdapter();
  const readBarrier = readBarrierProbe.readBarrier.bind(readBarrierProbe);
  readBarrierProbe.readBarrier = async () => {
    readBarrierCalls += 1;
    return readBarrier();
  };

  /**
   * C-28's source: the registry this process increments as it does its work.
   *
   * Not a fixture with numbers in it: every proposal this process commits moves
   * `dbstack_writes_total`, and C-28 renders the snapshot the registry holds at the
   * moment of the scrape. A test that compares the exposition with the number of
   * writes the process acknowledged is therefore comparing two measurements of the
   * same work.
   */
  metrics = new MetricsRegistry();
  writesCounter = metrics.counter('dbstack_writes_total', { op: 'put' });
  commitGauge = metrics.gauge('dbstack_commit_index');

  /**
   * C-29's source: a real audit trail on disk, written by this process.
   *
   * Every acknowledged proposal appends one entry through the product's own store,
   * so the endpoint reads a segment this node created rather than a page of objects
   * the harness kept in memory.
   */
  audit = new FileAuditStore({ dataDir: join(cfg.dataDir, 'audit'), retentionDays: 1 });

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
      const group = servedGroup();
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
    // C-14's `restore`: what this boot actually did, set by the restore above.
    restoreState: () => restoreState,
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

  if (cfg.rollingUpgrade === true) {
    const group = servedGroup();
    upgradeProfile = createClusterRollingUpgrade({
      group: {
        getRaftAdapter: () => group.getRaftAdapter(),
        getLeader: () => group.getLeader(),
        majorityEvidence: () => group.majorityEvidence(),
      },
      ...(typeof cfg.minBakeMs === 'number' ? { minBakeMs: cfg.minBakeMs } : {}),
      probe: {
        reportedVersion: async (nodeId) => askParent('reportedVersion', { nodeId }),
        requestUpgrade: async (nodeId, version) => {
          const result = await askParent('requestUpgrade', { nodeId, version });
          return result?.fromVersion === undefined ? undefined : { fromVersion: result.fromVersion };
        },
        rollback: async (nodeId, version) => {
          await askParent('rollback', { nodeId, version: version ?? null });
        },
      },
      drain: { timeoutMs: 3_000, waitForInflight: true, connectionDrainMs: 5 },
    });
  }

  server = new ControlServer({
    port: 0,
    host: '127.0.0.1',
    authorize: () => ['read', 'admin', 'audit'],
    capabilities: {
      cluster,
      status,
      errors: errorCataloguePort([
        {
          code: 'E_RAFT_NOT_LEADER',
          meaning: 'The node is not the leader for the named group, so it cannot commit.',
          retryable: true,
        },
      ]),
      audit: auditStorePort(audit),
      ...(upgradeProfile === null ? {} : { upgrades: rollingUpgradesPort(upgradeProfile.controller) }),
    },
    metrics: () => metrics.snapshot(),
    identity: {
      role: 'cluster-node',
      pid: process.pid,
      modules: ['cluster', 'transport', 'engine', 'control'],
    },
  });
  const controlPort = await server.start();

  send({
    type: 'ready',
    data: {
      controlPort,
      peerPort: cfg.port,
      pid: process.pid,
      nodeId: cfg.id,
      version: VERSION,
      restoreState,
      restoredIndex,
    },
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
  if (message?.type === 'rollout-reply') {
    const pending = parentRequests.get(message.data?.id);
    if (pending === undefined) return;
    parentRequests.delete(message.data.id);
    if (message.data.ok === true) pending.resolve(message.data.value);
    else pending.reject(new Error(String(message.data.error ?? 'the lifecycle host refused the request')));
    return;
  }
  if (!message || !message.cmd) return;
  try {
    if (message.cmd === 'propose') {
      const group = servedGroup();
      const key = keyOfPayload(message.data);
      try {
        const position = await group.proposeAt({ data: message.data });
        // Answer after the apply loop has reached the position, so a caller that reads
        // the engine next is reading a state that includes this write.
        await until(
          async () => (await group.getProgress()).applied >= position.index,
          20_000,
          `shard ${SHARD_ID} to apply index ${position.index}`,
        );
        await refreshSnapshot();
        writesCounter.inc();
        commitGauge.set(position.index);
        await audit.write({
          operation: 'kv.put',
          actor: 'manager-node',
          resource: `key:${key ?? 'opaque'}`,
          result: 'success',
          severity: 'info',
          details: { tenant: message.tenant ?? 'default', index: String(position.index) },
        });
        send({ type: 'proposed', data: position });
      } catch (error) {
        await audit.write({
          operation: 'kv.put',
          actor: 'manager-node',
          resource: `key:${key ?? 'opaque'}`,
          result: 'failure',
          severity: 'warning',
          details: { tenant: message.tenant ?? 'default', reason: String(error?.message ?? error) },
        });
        throw error;
      }
    } else if (message.cmd === 'read') {
      // The replica's own read path, not a map this harness keeps: a drill that
      // compared its history against a copy would be judging the copy.
      if (cfg.replica === 'sql') {
        const rows = await replica.sqlQuery('SELECT value FROM kv WHERE key = ?', [message.key]);
        send({ type: 'read', data: { key: message.key, value: rows[0]?.value ?? null } });
      } else {
        const response = await replica.query(Buffer.from(JSON.stringify({ op: 'get', key: message.key }), 'utf8'));
        send({ type: 'read', data: { key: message.key, value: JSON.parse(response.toString('utf8')).value ?? null } });
      }
    } else if (message.cmd === 'proposeRead') {
      /**
       * The SQL read path, through the manager the control plane also fronts.
       *
       * `proposeRead` is what a host holding a SQL engine calls; on the SQL replica
       * this process registered, the statement is executed by SQLite over state the
       * apply loop built. The answer carries the barrier count and the progress the
       * node had reached, so a caller can assert that a read committed nothing and
       * that a refusal happened before the proof rather than after it.
       */
      const group = servedGroup();
      const before = await group.getProgress();
      const barrierBefore = readBarrierCalls;
      try {
        const answer = await manager.proposeRead(SHARD_ID, message.sql, message.params);
        const after = await group.getProgress();
        send({
          type: 'readAnswer',
          data: {
            rows: answer.rows,
            quorumResult: answer.quorumResult,
            proof: null,
            barrierCalls: readBarrierCalls - barrierBefore,
            commitBefore: before.commit,
            commitAfter: after.commit,
            appliedAfter: after.applied,
          },
        });
      } catch (error) {
        send({
          type: 'readRefused',
          data: {
            ...failureOf(error),
            barrierCalls: readBarrierCalls - barrierBefore,
            commitBefore: before.commit,
          },
        });
      }
    } else if (message.cmd === 'read:bounded') {
      /**
       * A read that states how old it may be, answered by the staleness policy.
       *
       * Separate from `proposeRead` because the two are asked different questions:
       * that one asks the leader for a proof of leadership, this one asks the node how
       * fresh it can prove its own state is. The answer carries the witness — the
       * closed timestamp, the index behind it and the staleness — because the point of
       * the mode is that the caller is told the number rather than a reassurance.
       *
       * `nowMs`, when the case sends one, is the caller's clock and travels to the group
       * as `callerNowMs`: reported in the witness as a skew, never used to derive the
       * bound (IT-308, issue #13).
       */
      const group = servedGroup();
      const barrierBefore = readBarrierCalls;
      try {
        const answer = await manager.proposeRead(SHARD_ID, message.sql, message.params, {
          mode: 'bounded_stale',
          maxStaleMs: message.maxStaleMs,
          ...(typeof message.nowMs === 'number' ? { callerNowMs: message.nowMs } : {}),
        });
        const progress = await group.getProgress();
        send({
          type: 'boundedReadAnswer',
          data: {
            rows: answer.rows,
            witness: answer.witness ?? null,
            isLeader: await group.isLeader(),
            appliedAfter: progress.applied,
            barrierCalls: readBarrierCalls - barrierBefore,
          },
        });
      } catch (error) {
        send({
          type: 'boundedReadRefused',
          data: {
            ...failureOf(error),
            // The numbers the refusal was decided on travel beside the prose:
            // a caller across a process boundary must not have to parse a message
            // to learn which clock said the proof was too old (IT-313).
            witness: error?.witness ?? null,
            barrierCalls: readBarrierCalls - barrierBefore,
          },
        });
      }
    } else if (message.cmd === 'leader') {
      const group = servedGroup();
      send({ type: 'leader', data: { isLeader: await group.isLeader(), leader: await group.getLeader() } });
    } else if (message.cmd === 'readPath') {
      // What the group says it can answer, in the group's own words: the resolver is
      // the product's, and a harness that re-derived it could disagree with it.
      const group = servedGroup();
      const path = group.readPath();
      send({ type: 'readPath', data: { kind: path.kind, reason: path.reason ?? null } });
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
    } else if (message.cmd === 'restore') {
      // What this node's engine was given, and whether a peer gave it. Reported
      // apart from C-14 on purpose: the page answers "did this node restore", and
      // this answers "was it caught up by someone else after it came up".
      send({ type: 'restore', data: { state: restoreState, index: restoredIndex, wireInstalls } });
    } else if (message.cmd === 'walFloor') {
      // How much of the log this node still holds, derived from the one fact the view
      // states about compaction: the retained floor begins immediately after the
      // boundary the snapshot covers — the relation `cluster-wal-projection` measures
      // against the entries themselves. A node that has never compacted holds the whole
      // log and has no snapshot, which is why both fields are nullable rather than
      // zeroed: "no snapshot" and "a snapshot of index 0" are different claims, and
      // only one of them means the log is intact.
      const group = servedGroup();
      const { RaftLogWalStorage, adapterLogSource } = await import('@agentix-e/db-cluster');
      const wal = new RaftLogWalStorage(adapterLogSource(group.getRaftAdapter()), `shard-${SHARD_ID}`);
      const snapshot = await wal.latestSnapshot();
      const snapshotIndex = snapshot.data === null ? null : snapshot.data.lastIncludedIndex;
      send({
        type: 'walFloor',
        data: { snapshotIndex, floor: snapshotIndex === null ? 1 : snapshotIndex + 1 },
      });
    } else if (message.cmd === 'outbox') {
      // What the CDC seam was given, from the writer's own bookkeeping: a count
      // that equals the number of proposals means every commit was appended once,
      // and `distinct` below it would mean one entry was appended twice under two
      // identities — which a downstream consumer would deliver twice.
      send({
        type: 'outbox',
        data: { records: outbox.records, lastIndex: outbox.lastIndex, distinct: outbox.msgIds.size },
      });
    } else if (message.cmd === 'planUpgrade') {
      if (upgradeProfile === null) throw new Error('this node was not started with a rolling-upgrade profile');
      const plan = await upgradeProfile.planFor(message.request);
      send({ type: 'planned', data: plan });
    } else if (message.cmd === 'planBatches') {
      // The plan's batches, ordered by the topology-aware planner against the live
      // membership: what the orchestrator will execute, before anything runs.
      if (upgradeProfile === null) throw new Error('this node was not started with a rolling-upgrade profile');
      const batches = await upgradeProfile.planner.plan(message.input);
      send({ type: 'batchPlan', data: batches });
    } else if (message.cmd === 'stop') {
      const failures = (await Promise.all([server, manager, transport].map(stopQuietly))).filter(
        (reason) => reason !== null,
      );
      // Only the SQL replica owns a file handle; closing it flushes WAL and lets the
      // suite delete the data directory without racing a live connection.
      replica?.close?.();
      send({ type: 'stopped', data: { failures } });
      setTimeout(() => process.exit(0), 50);
    }
  } catch (error) {
    send({ type: 'error', data: String(error?.message ?? error) });
  }
});
