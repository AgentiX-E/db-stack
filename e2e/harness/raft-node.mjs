/**
 * Real Raft cluster node process.
 *
 * Spawned as a separate OS process by the e2e suite. It imports the *published*
 * entry point (`@agentix-e/db-cluster`, i.e. `dist/`), binds a real TLS 1.3
 * listener with mutual certificate verification, and talks to its peers over
 * real TCP sockets. Nothing here is in-process or faked: killing this process
 * is a genuine node crash from the cluster's point of view.
 *
 * IPC contract
 * ------------
 *   parent → node : { cmd: 'propose', data } | { cmd: 'status' } | { cmd: 'stop' }
 *                 | { cmd: 'add' | 'promote' | 'remove', nodeId, address? }
 *   node → parent : { type: 'ready' | 'applied' | 'status' | 'error' | 'leader'
 *                         | 'membership', ... }
 *
 * The membership commands exist because a configuration change is the one
 * operation no single-node unit test can judge: the answer ("committed",
 * "refused because there is no quorum", "refused after the commit timeout") is a
 * property of how the *other* processes answer, and only a real cluster produces
 * one.
 */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  RaftAdapter,
  BatchedRaftTransport,
  MemoryStorageEngine,
  EngineBackedReplica,
  AnchorWitness,
  ArtifactRegister,
  AuditAnchorPublisher,
  AuditRegister,
  ClusterArtifactStore,
  ClusterAuditTrail,
  DecisionRegister,
  RaftDecisionLog,
  frameArtifacts,
  frameAudits,
  frameDecisions,
  raftAdapterArtifactPort,
  raftAdapterAuditPort,
  parseFencingToken,
  formatFencingToken,
  raftAdapterPort,
  stampFencingTokenOnEntry,
  unframeArtifacts,
  unframeAudits,
  unframeDecisions,
} from '@agentix-e/db-cluster';
import { CarriageInbox, CarriageRelay, HLC, OutboxStore, TcpSecureTransport } from '@agentix-e/db-federation';

const RAW = process.env.RAFT_NODE_CONFIG;
if (!RAW) {
  process.stderr.write('[raft-node] RAFT_NODE_CONFIG missing\n');
  process.exit(2);
}

const cfg = JSON.parse(RAW);
const applied = [];
/**
 * One record per engine-bound apply: `{ index, term, key }`.
 *
 * The acceptance suite already compares key *counts* across nodes. A count cannot
 * say whether a node applied a duplicate payload at one index and never saw the
 * real one, which is the shape of a log divergence — the records can.
 */
const appliedRecords = [];
// Entries proposed through the gated path carry the quorum position the product
// stamped on them. Kept separately so an acceptance case can prove the token
// survived Raft replication and reached the application, not just the leader's
// return value.
const fencedApplied = [];

/**
 * The node's data lives in an engine behind the published SPI, not in a map owned
 * by this script. Everything the acceptance suite asserts about state therefore
 * goes through the same apply/query/snapshot/restore path a real database engine
 * would implement — an in-process map would have hidden a broken SPI.
 */
const engine = new MemoryStorageEngine();
const replica = new EngineBackedReplica({ shardId: 0, engine });

/**
 * The decision register, and the log that proposes into it.
 *
 * A decision is an ordinary entry: the register consumes it before the engine sees it, and
 * the client half reads its answer from the register once this process has applied the
 * entry. Three of these processes therefore share one budget without sharing memory — the
 * only thing between them is the Raft log and a TLS link.
 */
const register = new DecisionRegister();

/**
 * The replicated artifact registry. A put is an ordinary log entry carrying the digest,
 * the size and the bytes; every replica's register computes `stored` from the same position.
 */
const artifacts = new ArtifactRegister();

/**
 * The replicated audit register. An append is an ordinary log entry: every replica seals
 * the same writer chain at the same LSN, and retries with the same idempotency key resolve
 * to the original position.
 */
const audits = new AuditRegister();

/**
 * Translate this node's command format into the engine's.
 *
 * A payload that is not a `{key, value}` object is replicated but not interpreted;
 * it still consumes an index (`nop`) so the applied index stays contiguous.
 */
function encodeCommand(data) {
  try {
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed.key === 'string' && typeof parsed.value === 'string') {
      return Buffer.from(JSON.stringify({ op: 'put', key: parsed.key, value: parsed.value }), 'utf8');
    }
  } catch {
    // Not JSON: an opaque entry.
  }
  return Buffer.from(JSON.stringify({ op: 'nop' }), 'utf8');
}

/** The key an entry is about, or null when it carries none (an opaque entry). */
function keyOf(data) {
  try {
    const parsed = JSON.parse(data);
    return parsed && typeof parsed.key === 'string' ? parsed.key : null;
  } catch {
    return null;
  }
}

/** Encode a key/value read for the reference engine. */
function readRequest(key) {
  return Buffer.from(JSON.stringify({ op: 'get', key }), 'utf8');
}

async function readValue(key) {
  const response = await replica.query(readRequest(key));
  return JSON.parse(response.toString('utf8')).value ?? null;
}

/** Every key the engine currently holds, sorted. */
async function listKeys() {
  const response = await replica.query(Buffer.from(JSON.stringify({ op: 'keys' }), 'utf8'));
  return JSON.parse(response.toString('utf8')).keys;
}

/** Every key applied more than once, with the indexes that applied it. */
function duplicated(records) {
  const byKey = new Map();
  for (const record of records) {
    if (record.key === null) continue;
    const seen = byKey.get(record.key) ?? [];
    seen.push(record.index);
    byKey.set(record.key, seen);
  }
  return [...byKey.entries()].filter(([, indexes]) => indexes.length > 1).map(([key, indexes]) => ({ key, indexes }));
}

let adapter;
let stopped = false;

function send(message) {
  process.send?.(message);
}

async function main() {
  mkdirSync(dirname(cfg.dataDir), { recursive: true });
  mkdirSync(cfg.dataDir, { recursive: true });

  const tcpConfig = {
    node: { id: cfg.id, host: cfg.host, port: cfg.port },
    peers: cfg.peers,
    tls: { cert: cfg.cert.cert, key: cfg.cert.key, ca: cfg.cert.ca },
    connectTimeoutMs: 5000,
    initialRetryMs: 100,
    maxRetryMs: 5000,
  };
  // A transport passed as `transport` still speaks TLS 1.3 and mTLS, but the
  // adapter did not build it and therefore exposes no partition seam. That is
  // a real deployment shape (a host-owned transport), and the node must say so
  // rather than pretending it cut links it cannot reach.
  const opaqueTransport = cfg.opaqueTransport === true ? new BatchedRaftTransport(tcpConfig, 15_000) : undefined;

  adapter = new RaftAdapter({
    id: cfg.id,
    peers: cfg.peers.map((p) => p.id),
    electionTick: cfg.electionTick ?? 10,
    heartbeatTick: cfg.heartbeatTick ?? 3,
    tickIntervalMs: cfg.tickIntervalMs ?? 50,
    storagePath: `${cfg.dataDir}/raft.db`,
    snapshotInterval: cfg.snapshotInterval ?? 1000,
    environment: 'development',
    preVote: true,
    checkQuorum: true,
    enableInstallSnapshot: cfg.enableInstallSnapshot ?? false,
    // Absent means "no lease", which is the shipped default: the process reports what every
    // deployment gets unless a suite asks for the fast path by name.
    readLeaseMs: cfg.readLeaseMs,
    ...(opaqueTransport ? { transport: opaqueTransport } : {}),
  });

  const artifactStore = new ClusterArtifactStore({
    port: raftAdapterArtifactPort(adapter),
    register: artifacts,
  });

  const auditTrail = new ClusterAuditTrail({
    port: raftAdapterAuditPort(adapter),
    register: audits,
  });

  // Cross-datacenter carriage of this cluster's audit envelopes and artifacts through a
  // federation outbox over mTLS. The mirror lives in this process; the relay publishes
  // from this cluster's committed log and receives the peer's committed records.
  let carriageInbox;
  let carriageRelay;
  let carriageOutbox;
  let carriageTransport;
  if (cfg.carriage) {
    mkdirSync(cfg.carriage.outboxDir, { recursive: true });
    carriageInbox = new CarriageInbox({ home: cfg.carriage.home, epoch: cfg.carriage.epoch });
    carriageOutbox = new OutboxStore({
      dataDir: cfg.carriage.outboxDir,
      ttlMs: 300_000,
      maxRetries: 5,
      deadLetterTtlMs: 300_000,
      mapSize: 16 * 1024 * 1024,
    });
    carriageTransport = new TcpSecureTransport({
      nodeId: cfg.carriage.nodeId,
      transportNodeId: cfg.carriage.transportNodeId,
      listen: { host: cfg.carriage.listen.host, port: cfg.carriage.listen.port },
      peers: cfg.carriage.peers.map((peer) => ({
        nodeId: peer.nodeId,
        host: peer.host,
        port: peer.port,
        transportNodeId: peer.transportNodeId,
      })),
      tls: cfg.carriage.cert,
      connectTimeoutMs: 5000,
      initialRetryMs: 100,
      maxRetryMs: 5000,
    });
    await carriageTransport.start();
    carriageRelay = new CarriageRelay({
      transport: carriageTransport,
      outbox: carriageOutbox,
      nodeId: cfg.carriage.nodeId,
      targets: cfg.carriage.peers.map((peer) => peer.nodeId),
      inbox: carriageInbox,
      hlc: new HLC(cfg.carriage.nodeId),
      home: cfg.carriage.home,
      epoch: cfg.carriage.epoch,
      tickMs: 20,
      ackTimeoutMs: cfg.carriage.ackTimeoutMs ?? 3000,
    });
    carriageRelay.start();
  }

  // The engine's applied state, not the log, is what has to survive a restart.
  adapter.setApplicationSnapshotHandlers({
    // The boundary is Raft's log position, not the engine's watermark: the two
    // differ by every CONFIG/NOOP entry Raft applied without calling the
    // application, and an envelope stamped below the snapshot's own boundary makes
    // the first post-restore apply look like a jump.
    // The register travels in front of the engine's bytes. Without it a node that
    // installs a snapshot comes back with no decisions, and the next first decision on a
    // key compares against absence and takes a budget that was already spent.
    takeSnapshot: async (boundaryIndex) => {
      const engineBytes = await replica.snapshot(boundaryIndex);
      // `unframedSnapshots` reproduces a snapshot produced by an engine (or a
      // build) that carries no decision envelope. The receiver must still be
      // able to restore the engine state through the unframed compatibility
      // branch, which is what the acceptance case exercises across processes.
      const base = cfg.unframedSnapshots === true ? engineBytes : frameDecisions(register.encode(), engineBytes);
      // Artifacts are framed only when one has been stored, so a snapshot from a
      // deployment that never used them stays byte-identical to the earlier format.
      const wrapped = artifacts.state().artifacts === 0 ? base : frameArtifacts(artifacts.encode(), base);
      return audits.state().entries === 0 ? wrapped : frameAudits(audits.encode(), wrapped);
    },
    installSnapshot: async (data) => {
      const auditFrame = unframeAudits(data);
      const afterAudit = auditFrame === null ? data : auditFrame.inner;
      if (auditFrame !== null) audits.decode(auditFrame.audits);
      const artifactFrame = unframeArtifacts(afterAudit);
      const inner = artifactFrame === null ? afterAudit : artifactFrame.inner;
      if (artifactFrame !== null) artifacts.decode(artifactFrame.artifacts);
      const framed = unframeDecisions(inner);
      if (framed === null) {
        await replica.restore(inner);
        return;
      }
      register.decode(framed.decisions);
      await replica.restore(framed.engine);
    },
    // The highest position this process has applied, engine and decisions together. The
    // adapter compares it with Raft's at startup and refuses the node when it is behind
    // the log: those entries are already compacted away, so a node that starts anyway
    // answers reads out of a hole.
    appliedIndex: () =>
      Math.max(
        replica.lastAppliedIndex(),
        register.state().appliedIndex,
        artifacts.state().appliedIndex,
        audits.state().appliedIndex,
      ),
  });

  await adapter.init(
    async (data, index, term) => {
      // An audit entry is consumed here and never reaches the engine below: the trail is
      // middleware state, not a row of the database behind it.
      if (audits.absorbProposed(data, index ?? 0)) {
        send({ type: 'applied', nodeId: cfg.id, data });
        return;
      }
      // An artifact entry is consumed here and never reaches the engine below: the
      // engine's state is the database, and a content-addressed manifest is middleware.
      if (artifacts.absorbProposed(data, index ?? 0)) {
        send({ type: 'applied', nodeId: cfg.id, data });
        return;
      }
      // A decision is consumed here and never reaches the engine below: the engine's
      // state is the database, and a decision about a budget is not a row in it.
      if (register.absorbProposed(data, index ?? 0)) {
        send({ type: 'applied', nodeId: cfg.id, data });
        return;
      }
      applied.push(data);
      // The position and the key together, so a failure can name the index where
      // two nodes stopped agreeing instead of reporting a key count. A count says
      // "one write is missing"; this says *which entry* carried the wrong payload.
      appliedRecords.push({ index, term, key: keyOf(data) });
      // Read the stamped position back off the wire, the way an engine would
      // before admitting the write to its own resource. Parsing is done with the
      // published reader, not a hand-written split, so a malformed token cannot
      // pass this seam unnoticed.
      try {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed.fencingToken === 'string') {
          fencedApplied.push({
            token: formatFencingToken(parseFencingToken(parsed.fencingToken)),
            key: parsed.key ?? null,
            index,
            term,
          });
        }
      } catch {
        // An opaque payload is a valid entry; it simply carries no token.
      }
      // The node's encoder. The engine is deliberately strict — an unparseable
      // payload is a bug, not a write — so interpreting the application's command
      // format is this process's job, not the middleware's.
      const command = encodeCommand(data);
      await replica.apply({ index, term, command: 'kv', data: command });
      send({ type: 'applied', nodeId: cfg.id, data });
    },
    opaqueTransport ? undefined : tcpConfig,
  );

  const decisionLog = new RaftDecisionLog({ port: raftAdapterPort(adapter), register });

  /**
   * S48 — a decision taken through the *store*, which is the layer a caller catches errors
   * from. Built on first use and not at boot: only one suite asks, and the other cluster
   * suites should not pay a store's boot for a case they never measure.
   */
  let decisionStore = null;

  send({ type: 'ready', nodeId: cfg.id, data: { port: cfg.port } });

  process.on('message', async (msg) => {
    if (!msg || !msg.cmd) return;
    try {
      if (msg.cmd === 'propose') {
        if (!(await adapter.isLeader())) {
          send({ type: 'error', nodeId: cfg.id, data: 'not leader' });
          return;
        }
        const result = await adapter.propose(msg.data);
        send({ type: 'proposed', nodeId: cfg.id, data: result });
      } else if (msg.cmd === 'propose:gated') {
        // A write that goes through the product's stamping seam: the token is
        // minted from the quorum position the adapter reports, by the same
        // function RaftGroup.propose uses. This is the hot path the acceptance
        // case exercises over real TLS replication.
        if (!(await adapter.isLeader())) {
          send({ type: 'error', nodeId: cfg.id, data: 'not leader' });
          return;
        }
        const [term, commitIndex] = await Promise.all([adapter.getTerm(), adapter.getCommitIndex()]);
        let stamped;
        try {
          const presented = msg.fencingToken === undefined ? {} : { fencingToken: msg.fencingToken };
          stamped = stampFencingTokenOnEntry(
            { ...presented, key: msg.key, value: msg.value, msgId: msg.msgId },
            term,
            commitIndex,
          );
        } catch (error) {
          send({ type: 'error', nodeId: cfg.id, data: String(error instanceof Error ? error.message : error) });
          return;
        }
        const result = await adapter.propose(JSON.stringify(stamped));
        send({ type: 'proposed:gated', nodeId: cfg.id, data: { ...result, token: stamped.fencingToken } });
      } else if (msg.cmd === 'read') {
        send({
          type: 'read',
          nodeId: cfg.id,
          data: { key: msg.key, value: await readValue(msg.key) },
        });
      } else if (msg.cmd === 'wal') {
        // The product's own read-only view over this node's log, run in the process
        // that holds the log. A view that worked only against an in-process stand-in
        // would say nothing about a restart, which is the case this exists for.
        const { RaftLogWalStorage, adapterLogSource } = await import('@agentix-e/db-cluster');
        const wal = new RaftLogWalStorage(adapterLogSource(adapter), `shard-${cfg.shardId ?? 1}`);
        const length = await wal.length();
        const last = await wal.lastEntry();
        const snapshot = await wal.latestSnapshot();
        const from = msg.from ?? 1;
        const to = msg.to ?? (last.data === null ? from : last.data.index + 1);
        const range = to > from ? await wal.readRange(from, to) : { success: true, data: [] };
        const entries = (range.data ?? []).map((entry) => ({
          index: entry.index,
          term: entry.term,
          data: entry.data,
        }));
        send({
          type: 'wal',
          nodeId: cfg.id,
          data: {
            length: length.data ?? 0,
            // The retained floor, derived from what the view actually returned rather
            // than from a second read: after compaction the first served entry *is*
            // the floor, and a caller that assumed index 1 would read a hole as data.
            first: entries.length === 0 ? null : entries[0].index,
            last: last.data === null ? null : last.data.index,
            snapshot: snapshot.data ?? null,
            entries,
          },
        });
      } else if (msg.cmd === 'wal:append') {
        // A consumer handed the log to *read* must not be able to move it. The
        // refusal is asserted here in a real process because the consequence is
        // process-wide: a second writer would create an index consensus never
        // assigned, and every peer would reject the node's next append.
        const { RaftLogWalStorage, adapterLogSource } = await import('@agentix-e/db-cluster');
        const wal = new RaftLogWalStorage(adapterLogSource(adapter), `shard-${cfg.shardId ?? 1}`);
        const before = await wal.lastEntry();
        const answer = await wal.append({
          term: await adapter.getTerm(),
          command: 'kv',
          data: msg.data ?? '{"key":"intruder","value":"1"}',
        });
        const after = await wal.lastEntry();
        send({
          type: 'wal',
          nodeId: cfg.id,
          data: {
            append: { success: answer.success, error: answer.error ?? null },
            // The head either moved or it did not; a refusal that still appended
            // would be the one outcome the wording cannot save.
            before: before.data === null ? null : before.data.index,
            after: after.data === null ? null : after.data.index,
          },
        });
      } else if (msg.cmd === 'partition') {
        // The drill's own seam, driven the way the control plane drives it: the
        // filter is mutated, then reconciled with the transport so sockets that
        // already exist are closed and refused ones are re-armed. A real partition
        // is symmetric, so a caller normally sends this to every node — blocking
        // one side would only stop that side's sends, which the drill must not be
        // able to call a partition by accident.
        const seam = adapter.partitionSeam();
        if (!seam) {
          send({ type: 'error', nodeId: cfg.id, data: 'this transport has no peer filter' });
          return;
        }
        const reason = msg.reason ?? 'drill';
        for (const peerId of msg.block ?? []) seam.filter.block(Number(peerId), reason);
        for (const peerId of msg.unblock ?? []) seam.filter.unblock(Number(peerId));
        seam.apply();
        send({ type: 'partition', nodeId: cfg.id, data: { blocked: seam.filter.snapshot().map((b) => b.peerId) } });
      } else if (msg.cmd === 'decide') {
        // The whole decision, in the process that will apply it: read through the log,
        // compute from what it read, compare-and-set. A member that does not order is
        // refused by the product's own error, which is what the suite asserts on.
        try {
          const current = await decisionLog.read(msg.key);
          const next = msg.mode === 'increment' ? { held: (current?.held ?? 0) + (msg.amount ?? 60) } : msg.next;
          const outcome = await decisionLog.compareAndSet(msg.key, current, next);
          send({ type: 'decision', nodeId: cfg.id, data: { ...outcome, read: current ?? null, request: msg.request } });
        } catch (error) {
          send({
            type: 'decision:refused',
            nodeId: cfg.id,
            data: { code: error?.code ?? null, message: String(error?.message ?? error), request: msg.request },
          });
        }
      } else if (msg.cmd === 'decision:grant') {
        // The whole path a deployment uses: `decide` on a mirrored store whose log is the
        // consensus group. A follower's refusal is the store's, and the store is where issue
        // #5 measured `leaderId` going missing — the field was on `cause`, one level down.
        if (decisionStore === null) {
          const { FileStoreBackend, MirroredStore, sharedStore } = await import('@agentix-e/db-node/extension');
          decisionStore = new MirroredStore(
            sharedStore(),
            await FileStoreBackend.open({ directory: join(cfg.dataDir, 'decisions') }),
            { writer: `node-${cfg.id}`, log: decisionLog },
          );
        }
        try {
          const outcome = await decisionStore.decide(msg.key, (held) => ({
            held: (held?.held ?? 0) + (msg.amount ?? 60),
          }));
          send({ type: 'decision:grant', nodeId: cfg.id, data: { ...outcome, request: msg.request } });
        } catch (error) {
          send({
            type: 'decision:grant:refused',
            nodeId: cfg.id,
            data: {
              code: error?.code ?? null,
              // Read from the error the caller catches, never from its cause: that indirection
              // is the defect, and a harness that unwrapped it would hide a regression.
              leaderId: error?.leaderId ?? null,
              site: error?.site ?? null,
              message: String(error?.message ?? error),
              request: msg.request,
            },
          });
        }
      } else if (msg.cmd === 'decision:read') {
        try {
          send({
            type: 'decision',
            nodeId: cfg.id,
            data: { read: (await decisionLog.read(msg.key)) ?? null, request: msg.request },
          });
        } catch (error) {
          send({
            type: 'decision:refused',
            nodeId: cfg.id,
            data: { code: error?.code ?? null, message: String(error?.message ?? error), request: msg.request },
          });
        }
      } else if (msg.cmd === 'decision:state') {
        // This replica's own copy, without asking the log: the answer a follower should
        // agree with, and the one that proves replication rather than routing.
        send({
          type: 'decision:state',
          nodeId: cfg.id,
          data: { value: register.value(msg.key) ?? null, request: msg.request, ...register.state() },
        });
      } else if (msg.cmd === 'audit:append') {
        try {
          const result = await auditTrail.append({
            writer: msg.writer,
            idempotencyKey: msg.idempotencyKey,
            entry: msg.entry,
            causalParentHash: msg.causalParentHash ?? null,
            epoch: msg.epoch ?? 0,
          });
          send({ type: 'audit:append', nodeId: cfg.id, data: { ...result, request: msg.request } });
        } catch (error) {
          send({
            type: 'audit:refused',
            nodeId: cfg.id,
            data: {
              code: error?.code ?? null,
              leaderId: error?.leaderId ?? null,
              currentEpoch: error?.currentEpoch ?? null,
              message: String(error?.message ?? error),
              request: msg.request,
            },
          });
        }
      } else if (msg.cmd === 'audit:read') {
        send({
          type: 'audit:read',
          nodeId: cfg.id,
          data: { envelope: (await auditTrail.entry(msg.lsn)) ?? null, request: msg.request },
        });
      } else if (msg.cmd === 'audit:range') {
        send({
          type: 'audit:range',
          nodeId: cfg.id,
          data: { envelopes: await auditTrail.range(msg.from, msg.to), request: msg.request },
        });
      } else if (msg.cmd === 'audit:heads') {
        send({
          type: 'audit:heads',
          nodeId: cfg.id,
          data: { heads: await auditTrail.heads(), request: msg.request },
        });
      } else if (msg.cmd === 'audit:verify') {
        const anchor = Array.isArray(msg.anchor) ? new Map(msg.anchor.map((head) => [head.writer, head])) : undefined;
        const report = await auditTrail.verify({
          ...(anchor === undefined ? {} : { anchor }),
          ...(Array.isArray(msg.anchors) ? { anchors: msg.anchors } : {}),
          ...(msg.requireAnchors === true ? { requireAnchors: true } : {}),
        });
        send({ type: 'audit:verify', nodeId: cfg.id, data: { report, request: msg.request } });
      } else if (msg.cmd === 'audit:project') {
        const projection = await auditTrail.project({
          ...(msg.upTo === undefined ? {} : { upTo: msg.upTo }),
          ...(msg.vocabulary === undefined ? {} : { vocabulary: msg.vocabulary }),
        });
        send({ type: 'audit:project', nodeId: cfg.id, data: { projection, request: msg.request } });
      } else if (msg.cmd === 'audit:anchor-publish') {
        const publisher = new AuditAnchorPublisher({
          trail: auditTrail,
          witness: new AnchorWitness({ path: msg.path }),
        });
        const publication = await publisher.publish();
        send({ type: 'audit:anchor-publish', nodeId: cfg.id, data: { publication, request: msg.request } });
      } else if (msg.cmd === 'audit:anchor-verify') {
        const publisher = new AuditAnchorPublisher({
          trail: auditTrail,
          witness: new AnchorWitness({ path: msg.path }),
        });
        const report = await publisher.verify(msg.requireAnchors === true ? { requireAnchors: true } : {});
        send({ type: 'audit:anchor-verify', nodeId: cfg.id, data: { report, request: msg.request } });
      } else if (msg.cmd === 'audit:anchor-records') {
        const records = await new AnchorWitness({ path: msg.path }).records();
        send({ type: 'audit:anchor-records', nodeId: cfg.id, data: { records, request: msg.request } });
      } else if (msg.cmd === 'audit:state') {
        send({
          type: 'audit:state',
          nodeId: cfg.id,
          data: { ...audits.state(), heads: audits.heads(), request: msg.request },
        });
      } else if (msg.cmd === 'artifact:put') {
        try {
          const result = await artifactStore.put(Buffer.from(msg.content ?? '', 'base64'));
          send({ type: 'artifact:put', nodeId: cfg.id, data: { ...result, request: msg.request } });
        } catch (error) {
          send({
            type: 'artifact:refused',
            nodeId: cfg.id,
            data: {
              code: error?.code ?? null,
              leaderId: error?.leaderId ?? null,
              message: String(error?.message ?? error),
              request: msg.request,
            },
          });
        }
      } else if (msg.cmd === 'artifact:get') {
        try {
          const bytes = await artifactStore.get(msg.digest);
          send({
            type: 'artifact:get',
            nodeId: cfg.id,
            data: { bytes: bytes === undefined ? null : Buffer.from(bytes).toString('base64'), request: msg.request },
          });
        } catch (error) {
          send({
            type: 'artifact:refused',
            nodeId: cfg.id,
            data: {
              code: error?.code ?? null,
              leaderId: error?.leaderId ?? null,
              message: String(error?.message ?? error),
              request: msg.request,
            },
          });
        }
      } else if (msg.cmd === 'artifact:verify') {
        try {
          const result = await artifactStore.verify(msg.digest, Buffer.from(msg.content ?? '', 'base64'));
          send({ type: 'artifact:verify', nodeId: cfg.id, data: { ...result, request: msg.request } });
        } catch (error) {
          send({
            type: 'artifact:refused',
            nodeId: cfg.id,
            data: {
              code: error?.code ?? null,
              leaderId: error?.leaderId ?? null,
              message: String(error?.message ?? error),
              request: msg.request,
            },
          });
        }
      } else if (msg.cmd === 'artifact:list') {
        send({
          type: 'artifact:list',
          nodeId: cfg.id,
          data: { manifests: await artifactStore.list(), request: msg.request },
        });
      } else if (msg.cmd === 'artifact:state') {
        send({
          type: 'artifact:state',
          nodeId: cfg.id,
          data: {
            ...artifacts.state(),
            digests: artifacts.list().map((manifest) => manifest.digest),
            request: msg.request,
          },
        });
      } else if (msg.cmd === 'carriage:publish') {
        try {
          let payload;
          if (msg.kind === 'audit') {
            const envelope = await auditTrail.entry(msg.lsn);
            if (envelope === undefined) throw new Error(`audit lsn ${msg.lsn} is not committed on this node`);
            payload = { kind: 'audit', envelope };
          } else if (msg.kind === 'artifact') {
            const bytes = await artifactStore.get(msg.digest);
            if (bytes === undefined) throw new Error(`artifact ${msg.digest} is not stored on this node`);
            payload = {
              kind: 'artifact',
              artifact: {
                digest: msg.digest,
                sizeBytes: bytes.byteLength,
                content: Buffer.from(bytes).toString('base64'),
              },
            };
          } else {
            throw new Error(`unknown carriage kind ${String(msg.kind)}`);
          }
          const result = await carriageRelay.publish(payload, msg.targets ? { targets: msg.targets } : undefined);
          send({ type: 'carriage', nodeId: cfg.id, data: { ok: true, ...result, request: msg.request } });
        } catch (error) {
          send({
            type: 'carriage',
            nodeId: cfg.id,
            data: {
              ok: false,
              code: error?.code ?? null,
              error: String(error?.message ?? error),
              request: msg.request,
            },
          });
        }
      } else if (msg.cmd === 'carriage:state') {
        send({
          type: 'carriage',
          nodeId: cfg.id,
          data: {
            ok: true,
            relay: carriageRelay ? carriageRelay.status() : null,
            inbox: carriageInbox ? carriageInbox.state() : null,
            verify: carriageInbox ? carriageInbox.verify() : null,
            audits: carriageInbox ? carriageInbox.auditEntries() : [],
            artifacts: carriageInbox ? carriageInbox.artifacts() : [],
            request: msg.request,
          },
        });
      } else if (msg.cmd === 'carriage:set-home') {
        carriageRelay?.setHome(msg.home, msg.epoch);
        send({ type: 'carriage', nodeId: cfg.id, data: { ok: true, request: msg.request } });
      } else if (msg.cmd === 'carriage:promote') {
        try {
          carriageInbox.promote(msg.home, msg.epoch);
          send({ type: 'carriage', nodeId: cfg.id, data: { ok: true, request: msg.request } });
        } catch (error) {
          send({
            type: 'carriage',
            nodeId: cfg.id,
            data: {
              ok: false,
              code: error?.code ?? null,
              error: String(error?.message ?? error),
              request: msg.request,
            },
          });
        }
      } else if (msg.cmd === 'raft:snapshot') {
        const snapshot = await adapter.requestSnapshot();
        send({ type: 'raft:snapshot', nodeId: cfg.id, data: { snapshot, request: msg.request } });
      } else if (msg.cmd === 'status') {
        // `getStatus` refreshes the snapshot view along the way; `getSnapshotMeta`
        // alone is a cache.
        const [isLeader, term, commitIndex, progress, raftStatus, membership, quorum, keys] = await Promise.all([
          adapter.isLeader(),
          adapter.getTerm(),
          adapter.getCommitIndex(),
          adapter.getProgress(),
          adapter.getStatus(),
          adapter.getMembership(),
          adapter.getQuorumHealth(),
          listKeys(),
        ]);
        send({
          type: 'status',
          nodeId: cfg.id,
          data: {
            id: cfg.id,
            isLeader,
            term,
            commitIndex,
            lastLogIndex: progress.lastLog ?? 0,
            raftApplied: progress.applied ?? 0,
            snapshot: raftStatus?.snapshot ?? null,
            appliedCount: applied.length,
            applied: applied.slice(),
            fencedApplied: fencedApplied.slice(),
            stateSize: keys.length,
            keys,
            appliedIndex: replica.lastAppliedIndex(),
            // The pair the adapter checks at startup and reports on every status:
            // where the application says its state is, and how far that is from the
            // position Raft declares. A non-zero gap means the writes in between are
            // not in the engine and are no longer in the log.
            applicationApplied: raftStatus?.applicationApplied ?? null,
            appliedGap: raftStatus?.appliedGap ?? null,
            engineName: engine.name,
            // The engine's own record of which index it was handed each command
            // at. Comparing it with `applied` separates "raft never gave the
            // command to the application" from "the application was handed it and
            // dropped it", which a key count alone cannot do — and an apply that
            // the replica suppresses as a replay leaves no trace in the log.
            engineIndexes: engine.appliedContexts.map((context) => context.index),
            // The same list with the key each entry carried. Two nodes that applied
            // the same number of commands and hold different key sets differ here,
            // and the record names the index at which their logs disagreed.
            appliedRecords: appliedRecords.slice(),
            /** Keys this node applied more than once — a duplicated log entry. */
            duplicateKeys: duplicated(appliedRecords),
            // Suppressed replays and accepted forward jumps are normal in small
            // numbers; they become the explanation when the key count disagrees
            // with the applied list, because a suppressed apply is silent.
            skippedReplays: replica.skippedReplays,
            forwardJumps: replica.forwardJumps,
            /** Peers this node's transport refuses in both directions, when it can. */
            blockedPeers:
              adapter
                .partitionSeam()
                ?.filter.snapshot()
                .map((entry) => entry.peerId) ?? null,
            restoreFailure: replica.restoreFailure === null ? null : String(replica.restoreFailure),
            // The two answers a membership change is judged by: what this node
            // believes the committed configuration is, and whether it can still
            // hear a majority. Read from every node, because a change that only
            // one process knows about is not a cluster configuration.
            membership,
            quorum,
          },
        });
      } else if (msg.cmd === 'add' || msg.cmd === 'promote' || msg.cmd === 'remove') {
        const startedAt = Date.now();
        const nodeId = Number(msg.nodeId);
        const result =
          msg.cmd === 'add'
            ? await adapter.addServer(nodeId, String(msg.address ?? ''), msg.asLearner !== false)
            : msg.cmd === 'promote'
              ? await adapter.promoteServer(nodeId)
              : await adapter.removeServer(nodeId);
        send({
          type: 'membership',
          nodeId: cfg.id,
          data: {
            command: msg.cmd,
            request: { nodeId, address: msg.address },
            result,
            // How long the answer took is part of the answer: a refusal that arrives
            // in six milliseconds ("there is no quorum") and one that arrives after
            // five seconds ("the entry never committed") are different facts about
            // the cluster, and only the duration separates them.
            elapsedMs: Date.now() - startedAt,
            membership: await adapter.getMembership(),
          },
        });
      } else if (msg.cmd === 'stop') {
        stopped = true;
        carriageRelay?.stop();
        carriageTransport?.stop();
        carriageOutbox?.close();
        adapter.stop();
        send({ type: 'stopped', nodeId: cfg.id });
        setTimeout(() => process.exit(0), 50);
      }
    } catch (err) {
      send({
        type: 'error',
        nodeId: cfg.id,
        data: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

process.on('SIGTERM', () => {
  if (!stopped) {
    try {
      adapter?.stop();
    } catch {
      /* shutting down anyway */
    }
  }
  process.exit(0);
});

main().catch((err) => {
  process.stderr.write(`[raft-node] fatal: ${err?.stack ?? err}\n`);
  send({
    type: 'error',
    nodeId: cfg.id,
    data: String(err?.message ?? err),
    fatal: true,
  });
  process.exit(1);
});
