/**
 * E2E — the access layer in front of a real Raft group, in real processes.
 *
 * What this suite is for
 * ----------------------
 * `RaftGroupCommandPort` is the seam that turns "a Raft group" into "something a
 * frame client can write to". Its unit tests run a genuine one-voter group in the
 * test process; they cannot show that the same wiring survives a process boundary,
 * a leader election, a leader's death, a lost quorum, or a restart. Those are the
 * conditions an operator meets, and each one is a separate case below.
 *
 * Every process here is an OS process running the published build:
 *
 *   client ──TCP──▶ access face (own process) ──TCP──▶ frame host + Raft group
 *                                                          │
 *                                                          ├─ mTLS ─▶ peers
 *                                                          └─ FileKvEngine ─▶ disk
 *
 * Acceptance criteria:
 *   AC-E1  a face in front of a one-voter group commits and reads back
 *   AC-E2  the answer names the log position, and the coordinate round-trips
 *   AC-E3  a snapshot carries the state; a corrupted one is refused, state intact
 *   AC-E4  the process can be killed and restarted without losing a write
 *   AC-E5  a three-process cluster elects one leader
 *   AC-E6  a write on a follower is refused with `E_NOT_LEADER` and the leader's port
 *   AC-E7  a client follows that hint once and the write commits
 *   AC-E8  killing the leader re-elects and the cluster keeps accepting writes
 *   AC-E9  losing quorum is a named refusal, never a silent success
 *   AC-E10 a read-safety verdict is answered only where it can be proven
 *   AC-E11 two independent clusters do not see each other's writes
 *   AC-E12 a stand-alone face holds no state: kill it and the data is still there
 *   AC-E13 a batch commits as one entry, and the face answers keys and bytes
 *   AC-E14 an empty batch is refused and consumes no log index
 *   AC-E15 the restarted node serves the whole surface: batch, keys, size, both verdicts
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { encodeFrame, FrameDecoder, FramedClient } from '@agentix-e/db-cluster/edge';

import {
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnEdgeNode,
  spawnEdgeFace,
  waitUntil,
  ChildNode,
  type EdgeNodeSpec,
} from '../harness/support';

const dirs: string[] = [];
const children: ChildNode[] = [];

afterAll(async () => {
  // `terminate()`, not `kill('SIGKILL')`: the cases below kill a face and a node on
  // purpose — that is the crash they measure — but the teardown is not a crash, and a
  // SIGKILLed child writes no V8 coverage dump. This file used to leave `edge-face.mjs`
  // and `edge-node.mjs` unmeasurable by `harness/coverage.ts`, which named them as
  // programs no suite loads even though this suite loads both.
  await Promise.all(children.map((child) => (child.exited ? undefined : child.terminate().catch(() => undefined))));
  for (const dir of dirs) removeTempDir(dir);
});

interface NodeStatus {
  id: number;
  pid: number;
  isLeader: boolean;
  term: number;
  leaderId: string | null;
  commitIndex: number;
  appliedIndex: number;
  replicaApplied: number;
  keys: string[];
  edgePort: number;
  face: { requests: number; failures: number };
}

interface Cluster {
  nodes: ChildNode[];
  edgePorts: number[];
  raftPorts: number[];
  base: string;
  certs: ReturnType<typeof makeCertificates>;
}

/** Spawn `count` processes, each running a Raft group and its frame host. */
async function startCluster(label: string, count: number): Promise<Cluster> {
  const base = makeTempDir(label);
  dirs.push(base);
  const raftPorts = await getFreePorts(count);
  const edgePorts = await getFreePorts(count);
  const certs = makeCertificates(count);
  const edgePeers: Record<string, number> = {};
  for (let i = 0; i < count; i += 1) edgePeers[String(i + 1)] = edgePorts[i]!;

  const nodes: ChildNode[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = i + 1;
    const spec: EdgeNodeSpec = {
      id,
      host: '127.0.0.1',
      port: raftPorts[i]!,
      dataDir: join(base, `node-${id}`),
      cert: { cert: certs.nodes[i]!.cert, key: certs.nodes[i]!.key, ca: certs.caPem },
      peers: Array.from({ length: count }, (_, j) => ({ id: j + 1, host: '127.0.0.1', port: raftPorts[j]! })).filter(
        (peer) => peer.id !== id,
      ),
      edgePort: edgePorts[i]!,
      edgePeers,
      electionTick: 10,
      heartbeatTick: 3,
      tickIntervalMs: 40,
      snapshotInterval: 1000,
    };
    const node = spawnEdgeNode(spec);
    children.push(node);
    nodes.push(node);
  }

  await Promise.all(nodes.map((node) => node.waitForType('ready', 90_000)));
  return { nodes, edgePorts, raftPorts, base, certs };
}

/** Start one node from an existing data directory (a restart, not a new node). */
async function restartNode(cluster: Cluster, index: number): Promise<ChildNode> {
  const spec: EdgeNodeSpec = {
    id: index + 1,
    host: '127.0.0.1',
    port: cluster.raftPorts[index]!,
    dataDir: join(cluster.base, `node-${index + 1}`),
    // The certificate is regenerated per suite; a restart reuses what the node had,
    // so the peer list and identity must match the running cluster exactly.
    cert: {
      cert: cluster.certs.nodes[index]!.cert,
      key: cluster.certs.nodes[index]!.key,
      ca: cluster.certs.caPem,
    },
    peers: [],
    edgePort: cluster.edgePorts[index]!,
    edgePeers: {},
    electionTick: 10,
    heartbeatTick: 3,
    tickIntervalMs: 40,
  };
  const node = spawnEdgeNode(spec);
  children.push(node);
  await node.waitForType('ready', 90_000);
  return node;
}

async function leaderOf(nodes: ChildNode[], timeoutMs = 60_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of nodes) {
        if (node.exited) continue;
        try {
          const status = await node.status<NodeStatus>();
          if (status.isLeader) return node;
        } catch {
          // node busy electing — retry
        }
      }
      return undefined;
    },
    timeoutMs,
    'a leader',
    100,
  );
}

async function statusOf(node: ChildNode): Promise<NodeStatus> {
  return await node.status<NodeStatus>(20_000);
}

/**
 * One request on a raw socket, so a refusal can be read as it appears on the wire.
 *
 * `FramedClient` follows a leader hint automatically, which is the behaviour
 * AC-E7 wants and the exact reason AC-E6 cannot use it: the hint would be acted on
 * before the assertion saw it. This helper stops at the first frame.
 */
async function rawRequest(port: number, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const decoder = new FrameDecoder();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`raw request to :${port} produced no frame in 30s`));
    }, 30_000);
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) {
        clearTimeout(timer);
        socket.end();
        resolve(message as Record<string, unknown>);
        return;
      }
    });
    socket.on('error', (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('connect', () => socket.write(encodeFrame(frame)));
  });
}

describe('a one-voter cluster behind its frame host', () => {
  let cluster: Cluster;
  let client: FramedClient;

  beforeAll(async () => {
    cluster = await startCluster('edge-solo', 1);
    await leaderOf(cluster.nodes);
    client = new FramedClient({ port: cluster.edgePorts[0]!, requestTimeoutMs: 30_000 });
  });

  afterAll(() => client.close());

  it('AC-E1: reports the state owner as a different process', async () => {
    const health = await client.request<{ ok: boolean; pid: number; shardId: number; isLeader: boolean }>('health');
    expect(health.ok).toBe(true);
    // The whole point of the boundary: this pid is the node's, not the test's.
    expect(health.pid).not.toBe(process.pid);
    expect(health.shardId).toBe(0);
    expect(health.isLeader).toBe(true);
  });

  it('AC-E1: commits a write and reads it back on the next frame', async () => {
    const position = await client.request<{ index: number; term: number }>('apply', { key: 'alpha', value: 'one' });
    expect(position.index).toBeGreaterThan(0);
    expect(position.term).toBeGreaterThanOrEqual(1);

    const read = await client.request<{ value: string | null }>('query', { op: 'get', key: 'alpha' });
    // Read-your-writes across two frames on one connection: the write answered with
    // a position only after this node applied it.
    expect(read.value).toBe('one');
  });

  it('AC-E2: names the position and round-trips the coordinate', async () => {
    const role = await client.request<{ commitIndex: number; appliedIndex: number }>('role');
    expect(role.commitIndex).toBeGreaterThanOrEqual(role.appliedIndex);

    const formatted = await client.request<{ value: string }>('position', {
      op: 'format',
      groupId: 'shard-0',
      lsn: role.commitIndex,
    });
    expect(formatted.value).toBe(`shard-0|${role.commitIndex}`);

    const parsed = await client.request<{ groupId: string; lsn: number }>('position', {
      op: 'parse',
      value: formatted.value,
    });
    expect(parsed).toEqual({ groupId: 'shard-0', lsn: role.commitIndex });
  });

  it('AC-E3: snapshots the applied state and refuses a corrupted install', async () => {
    const snapshot = await client.request<{ bytes: string; index: number }>('snapshot');
    expect(snapshot.bytes.length).toBeGreaterThan(0);
    expect(snapshot.index).toBeGreaterThan(0);

    const integrity = await client.request<{ rejected: boolean; detail: string }>('snapshotIntegrity');
    expect(integrity.rejected).toBe(true);
    expect(integrity.detail.length).toBeGreaterThan(0);

    // The refusal left the state alone: an install that half-applied would show here.
    const read = await client.request<{ value: string | null }>('query', { op: 'get', key: 'alpha' });
    expect(read.value).toBe('one');
  });

  it('AC-E13: commits a batch as one entry, and answers the keys and bytes it now holds', async () => {
    const batch = await client.request<{ index: number; count: number }>('applyBatch', {
      entries: [
        { key: 'batch-a', value: '1' },
        { key: 'batch-b', value: '2' },
      ],
    });
    expect(batch.count).toBe(2);
    expect(batch.index).toBeGreaterThan(0);

    // Both writes are readable on the same connection, which is what "the batch applied"
    // means; one entry, two keys.
    const keys = await client.request<{ keys: string[] }>('query', { op: 'keys' });
    expect(keys.keys).toEqual(expect.arrayContaining(['alpha', 'batch-a', 'batch-b']));
    const size = await client.request<{ size: number }>('query', { op: 'size' });
    expect(size.size).toBeGreaterThan(0);
  });

  it('AC-E14: an empty batch is refused and consumes no log index', async () => {
    const before = await client.request<{ commitIndex: number }>('role');
    const refusal = await client
      .request<{ code?: string }>('applyBatch', { entries: [] })
      .catch((error: { code?: string }) => error);
    // A committed empty batch would advance the log and replicate nothing, so the caller
    // hears about its bug instead of a success answer.
    expect(refusal.code).toBe('E_PROTOCOL');
    const after = await client.request<{ commitIndex: number }>('role');
    expect(after.commitIndex).toBe(before.commitIndex);
  });

  it('AC-E10: answers a read verdict only where it can be proven', async () => {
    const strong = await client.request<{ allowed: boolean; witness?: Record<string, unknown> }>('verdict', {
      queryId: 'vt-1',
      groupId: 'shard-0',
      nodeId: String((await statusOf(cluster.nodes[0]!)).id),
      mode: 'strong',
    });
    // A leader that still hears its majority can name a read index.
    expect(strong.allowed).toBe(true);
    expect(typeof strong.witness?.['readIndex']).toBe('number');

    // The other half of the same answer, and it used to be a refusal: this harness
    // reported `closedTimestamp: () => undefined`, so every bounded-stale read here was
    // `E_NO_CLOSED_TS` — a capability gap the product no longer has. A leader's proof is
    // now and a follower's is the last instant the leader confirmed, so a bound of the
    // epoch is provable, and the witness states what proved it.
    const bounded = await client.request<{ allowed: boolean; witness?: Record<string, unknown> }>('verdict', {
      queryId: 'vt-2',
      groupId: 'shard-0',
      nodeId: '1',
      mode: 'bounded_stale',
      minTs: 1,
    });
    expect(bounded.allowed).toBe(true);
    expect(typeof bounded.witness?.['closedTs']).toBe('number');
    expect(typeof bounded.witness?.['requiredTs']).toBe('number');
    expect(typeof bounded.witness?.['nowMs']).toBe('number');

    // A bound this node cannot prove is still a named refusal: "provable" is the rule,
    // not "always yes".
    const future = await client.request<{ allowed: boolean; reason?: string }>('verdict', {
      queryId: 'vt-3',
      groupId: 'shard-0',
      nodeId: '1',
      mode: 'bounded_stale',
      minTs: Date.now() + 3_600_000,
    });
    expect(future.allowed).toBe(false);
    expect(future.reason).toBe('E_STALE_BOUND_EXCEEDED');
  });

  it('AC-E12: a stand-alone face holds no state', async () => {
    const [facePort] = await getFreePorts(1);
    const face = spawnEdgeFace({ listenPort: facePort!, upstreamPort: cluster.edgePorts[0]! });
    children.push(face);
    await face.waitForType('ready', 60_000);

    const throughFace = new FramedClient({ port: facePort!, requestTimeoutMs: 30_000 });
    await throughFace.request('apply', { key: 'through-face', value: 'yes' });
    const read = await throughFace.request<{ value: string | null }>('query', { op: 'get', key: 'through-face' });
    expect(read.value).toBe('yes');

    const stats = await face.request<{ served: number; cachedStateEntries: number }>('status', {}, 'status');
    // Two frames went through: the apply and the query.
    expect(stats.served).toBeGreaterThanOrEqual(2);
    // The face's own answer to "do you hold any application state?".
    expect(stats.cachedStateEntries).toBe(0);

    // Kill the face where it stands, then replace it with a new process on the same
    // port: the write is still readable, because the face never held it.
    face.process.kill('SIGKILL');
    await waitUntil(async () => face.exited, 20_000, 'the face to die');
    throughFace.close();

    const replacement = spawnEdgeFace({ listenPort: facePort!, upstreamPort: cluster.edgePorts[0]! });
    children.push(replacement);
    await replacement.waitForType('ready', 60_000);
    const second = new FramedClient({ port: facePort!, requestTimeoutMs: 30_000 });
    const afterRestart = await second.request<{ value: string | null }>('query', { op: 'get', key: 'through-face' });
    expect(afterRestart.value).toBe('yes');
    second.close();
  });

  it('AC-E4: survives a kill and a restart with its state intact', async () => {
    await client.request('apply', { key: 'durable', value: 'survives' });
    client.close();

    const node = cluster.nodes[0]!;
    node.process.kill('SIGKILL');
    await waitUntil(async () => node.exited, 20_000, 'the node to die');

    const restarted = await restartNode(cluster, 0);
    cluster.nodes[0] = restarted;
    await leaderOf([restarted]);

    const fresh = new FramedClient({ port: cluster.edgePorts[0]!, requestTimeoutMs: 30_000 });
    const read = await fresh.request<{ value: string | null }>('query', { op: 'get', key: 'durable' });
    // Both halves recovered: the journal was replayed into the engine, and raft
    // resumed from its own storage.
    expect(read.value).toBe('survives');
    fresh.close();
  });

  it('AC-E15: the restarted node serves the whole surface, not just reads', async () => {
    // AC-E4 proves the data survived. This proves the *node* did: a recovery that brings
    // back the state but leaves the frame surface half-wired would pass a read and fail an
    // operator's first batch write, and each frame below is a different path through the
    // port — batch commit, key listing, byte count, and both read-safety verdicts.
    const recovered = new FramedClient({ port: cluster.edgePorts[0]!, requestTimeoutMs: 30_000 });

    const batch = await recovered.request<{ index: number; count: number }>('applyBatch', {
      entries: [
        { key: 'after-crash-a', value: '1' },
        { key: 'after-crash-b', value: '2' },
      ],
    });
    expect(batch.count).toBe(2);
    expect(batch.index).toBeGreaterThan(0);

    const keys = await recovered.request<{ keys: string[] }>('query', { op: 'keys' });
    expect(keys.keys).toEqual(expect.arrayContaining(['durable', 'after-crash-a', 'after-crash-b']));
    expect((await recovered.request<{ size: number }>('query', { op: 'size' })).size).toBeGreaterThan(0);

    const status = await statusOf(cluster.nodes[0]!);
    const strong = await recovered.request<{ allowed: boolean; witness?: { readIndex?: number } }>('verdict', {
      queryId: 'post-crash-strong',
      groupId: 'shard-0',
      nodeId: String(status.id),
      mode: 'strong',
    });
    expect(strong.allowed).toBe(true);
    expect(typeof strong.witness?.readIndex).toBe('number');

    const bounded = await recovered.request<{ allowed: boolean; witness?: Record<string, unknown> }>('verdict', {
      queryId: 'post-crash-bounded',
      groupId: 'shard-0',
      nodeId: String(status.id),
      mode: 'bounded_stale',
      minTs: 1,
    });
    // The proof capability came back with the process: this node can state an instant
    // again, which is the part of "the node recovered" that a read cannot show.
    expect(bounded.allowed).toBe(true);
    expect(typeof bounded.witness?.['closedTs']).toBe('number');
    recovered.close();
  });

  it('AC-E29: an IPC message with no command is ignored, and the node keeps serving', async () => {
    // The IPC channel carries both harness commands and the parent's own chatter. An
    // empty object or an empty command string is not a stop and not a status: the
    // guard drops it, and the next real status request is answered by the same process.
    const node = cluster.nodes[0]!;
    node.send({});
    node.send({ cmd: '' });
    const status = await statusOf(node);
    expect(status.pid).toBe(node.process.pid);
    expect(status.isLeader).toBe(true);
  });

  it('AC-E16: a supervisor stops the node with SIGTERM, and it exits cleanly', async () => {
    // What a container runtime does at the end of every pod's life. A node that needs
    // SIGKILL to stop loses its verdict, its logs and — on a real filesystem — whatever the
    // engine had buffered, so the exit code is part of the operational contract.
    const node = cluster.nodes[0]!;
    node.process.kill('SIGTERM');
    await waitUntil(async () => node.exited, 20_000, 'the node to honour SIGTERM');
    expect(node.process.exitCode).toBe(0);
  });

  it('AC-E17: a node that cannot create its data directory says so and exits 1', async () => {
    // The data directory is a file, so `mkdirSync` fails. The alternative to a named fatal
    // error is a node that boots, listens, and answers "not ready" forever.
    const base = makeTempDir('edge-unusable');
    dirs.push(base);
    const occupied = join(base, 'not-a-directory');
    writeFileSync(occupied, 'this is a file');

    const [port, edgePort] = await getFreePorts(2);
    const certs = makeCertificates(1);
    const node = spawnEdgeNode({
      id: 1,
      host: '127.0.0.1',
      port: port!,
      dataDir: occupied,
      cert: certs.nodes[0]!,
      peers: [],
      edgePort: edgePort!,
      edgePeers: {},
    });
    children.push(node);

    const failure = await node.waitForType('error', 60_000).catch((error: Error) => error);
    expect(failure).toMatchObject({ fatal: true });
    await waitUntil(async () => node.exited, 20_000, 'the node to give up');
    expect(node.process.exitCode).toBe(1);
  });

  it('AC-E30: a node started without its configuration names the variable and exits 2', async () => {
    // The unit file lost its environment line. A node that booted into defaults would
    // claim ports and a data directory no operator configured; the boot refusal is the
    // one thing that turns the misconfiguration into an immediate, named failure.
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'EDGE_NODE_CONFIG'));
    const harness = join(import.meta.dirname, '..', 'harness', 'edge-node.mjs');
    const bare = new ChildNode(
      'edge-node-bare',
      spawn(process.execPath, [harness], { env: environment, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }),
    );
    await bare.waitForExit(15_000);
    expect(bare.exitStatus).toBe(2);
    expect(bare.stderrTail.join('\n')).toContain('EDGE_NODE_CONFIG');
  }, 60_000);
});

describe('a three-process cluster behind its faces', () => {
  let cluster: Cluster;
  let port: number;

  beforeAll(async () => {
    cluster = await startCluster('edge-three', 3);
    await leaderOf(cluster.nodes);
  });

  it('AC-E5: exactly one leader, and every node agrees who it is', async () => {
    const statuses = await Promise.all(cluster.nodes.map(statusOf));
    const leaders = statuses.filter((status) => status.isLeader);
    expect(leaders).toHaveLength(1);

    const leaderId = String(leaders[0]!.id);
    // A node that has not heard the leader yet reports null; wait for agreement
    // rather than asserting on one sample of a moving value.
    await waitUntil(
      async () => (await Promise.all(cluster.nodes.map(statusOf))).every((status) => status.leaderId === leaderId),
      30_000,
      'every node to agree on the leader',
      150,
    );
  });

  it('AC-E6: a write on a follower is refused by name, with the leader’s port', async () => {
    const statuses = await Promise.all(cluster.nodes.map(statusOf));
    const followerIndex = statuses.findIndex((status) => !status.isLeader);
    port = cluster.edgePorts[followerIndex]!;

    const response = await rawRequest(port, { id: 1, cmd: 'apply', key: 'follower-write', value: 'nope' });
    expect(response['ok']).toBe(false);
    expect(response['error']).toBe('E_NOT_LEADER');
    // The hint is what turns a refusal into a one-hop retry; a code without it is
    // an error a client can only page a human about.
    expect(typeof response['leaderPort']).toBe('number');
    expect(response['leaderPort']).not.toBe(port);
    expect(cluster.edgePorts).toContain(response['leaderPort']);
  });

  it('AC-E7: a client follows the hint once and commits', async () => {
    const statuses = await Promise.all(cluster.nodes.map(statusOf));
    const followerIndex = statuses.findIndex((status) => !status.isLeader);
    const client = new FramedClient({ port: cluster.edgePorts[followerIndex]!, requestTimeoutMs: 30_000 });

    const position = await client.request<{ index: number }>('apply', { key: 'redirected', value: 'committed' });
    expect(position.index).toBeGreaterThan(0);
    // Exactly one hop: a second redirect would mean the topology disagrees with
    // itself, and the client refuses to loop.
    expect(client.stats().redirects).toBe(1);
    expect(client.stats().targetPort).toBe(cluster.edgePorts[statuses.findIndex((status) => status.isLeader)]);

    const read = await client.request<{ value: string | null }>('query', { op: 'get', key: 'redirected' });
    expect(read.value).toBe('committed');
    client.close();
  });

  it('AC-E5: the committed value reaches every face', async () => {
    await waitUntil(
      async () => {
        for (const [index, node] of cluster.nodes.entries()) {
          if (node.exited) continue;
          const client = new FramedClient({ port: cluster.edgePorts[index]!, requestTimeoutMs: 10_000 });
          try {
            const read = await client.request<{ value: string | null }>('query', { op: 'get', key: 'redirected' });
            if (read.value !== 'committed') return false;
          } finally {
            client.close();
          }
        }
        return true;
      },
      40_000,
      'every face to serve the committed value',
      250,
    );
  });

  it('AC-E10: a follower cannot prove a read and says so instead of guessing', async () => {
    const statuses = await Promise.all(cluster.nodes.map(statusOf));
    const followerIndex = statuses.findIndex((status) => !status.isLeader);
    const verdict = await rawRequest(cluster.edgePorts[followerIndex]!, {
      id: 2,
      cmd: 'verdict',
      queryId: 'follower-read',
      groupId: 'shard-0',
      nodeId: String(statuses[followerIndex]!.id),
      mode: 'strong',
    });
    // A verdict is an answer, not a fault: the frame succeeds and carries the
    // decision, because "this read cannot be proven safe" is information a router
    // acts on rather than an error it has to page someone about.
    expect(verdict['ok']).toBe(true);
    const decision = verdict['data'] as { allowed: boolean; reason?: string };
    expect(decision.allowed).toBe(false);
    // raft-core exposes no way to obtain a leader's read index from a follower, so
    // the honest answer is a capability gap — not an optimistic "safe".
    expect(decision.reason).toBe('E_CAPABILITY_GAP');
  });

  it('AC-E8: killing the leader re-elects and writes continue', async () => {
    const statuses = await Promise.all(cluster.nodes.map(statusOf));
    const leaderIndex = statuses.findIndex((status) => status.isLeader);
    const oldLeader = cluster.nodes[leaderIndex]!;
    const oldTerm = statuses[leaderIndex]!.term;

    oldLeader.process.kill('SIGKILL');
    await waitUntil(async () => oldLeader.exited, 20_000, 'the leader to die');

    const survivors = cluster.nodes.filter((node) => !node.exited);
    const newLeader = await leaderOf(survivors);
    const newStatus = await statusOf(newLeader);
    expect(newStatus.term).toBeGreaterThan(oldTerm);

    const client = new FramedClient({ port: newStatus.edgePort, requestTimeoutMs: 30_000 });
    const position = await client.request<{ index: number }>('apply', { key: 'after-failover', value: 'ok' });
    expect(position.index).toBeGreaterThan(0);
    const read = await client.request<{ value: string | null }>('query', { op: 'get', key: 'after-failover' });
    expect(read.value).toBe('ok');
    client.close();
  });

  it('AC-E9: losing quorum is a named refusal, never a silent success', async () => {
    const survivors = cluster.nodes.filter((node) => !node.exited);
    const victim = survivors[survivors.length - 1]!;
    victim.process.kill('SIGKILL');
    await waitUntil(async () => victim.exited, 20_000, 'the second node to die');

    const remaining = cluster.nodes.filter((node) => !node.exited);
    expect(remaining).toHaveLength(1);
    const status = await statusOf(remaining[0]!);

    const response = await rawRequest(status.edgePort, { id: 3, cmd: 'apply', key: 'no-quorum', value: 'x' });
    expect(response['ok']).toBe(false);
    // Three honest shapes, all refusals: the node noticed it is alone
    // (`E_QUORUM_UNAVAILABLE`), it stopped claiming leadership outright
    // (`E_NOT_LEADER`), or the proposal outlived its commit deadline
    // (`E_COMMAND_FAILED` / `E_TIMEOUT`). What must never appear is a success.
    expect(['E_QUORUM_UNAVAILABLE', 'E_NOT_LEADER', 'E_COMMAND_FAILED', 'E_TIMEOUT']).toContain(response['error']);
    expect(typeof response['detail']).toBe('string');
  });
});

describe('two independent clusters', () => {
  let first: Cluster;
  let second: Cluster;

  beforeAll(async () => {
    first = await startCluster('edge-multi-a', 1);
    second = await startCluster('edge-multi-b', 1);
    await leaderOf(first.nodes);
    await leaderOf(second.nodes);
  });

  it('AC-E11: each cluster holds only its own writes', async () => {
    const a = new FramedClient({ port: first.edgePorts[0]!, requestTimeoutMs: 20_000 });
    const b = new FramedClient({ port: second.edgePorts[0]!, requestTimeoutMs: 20_000 });

    await a.request('apply', { key: 'only-in-a', value: 'a' });
    await b.request('apply', { key: 'only-in-b', value: 'b' });

    expect(await a.request('query', { op: 'get', key: 'only-in-a' })).toMatchObject({ value: 'a' });
    expect(await b.request('query', { op: 'get', key: 'only-in-a' })).toMatchObject({ value: null });
    expect(await a.request('query', { op: 'get', key: 'only-in-b' })).toMatchObject({ value: null });
    expect(await b.request('query', { op: 'get', key: 'only-in-b' })).toMatchObject({ value: 'b' });

    // Same shard id in both clusters, so a position alone does not identify a
    // cluster: the group id is the dimension that separates them.
    const positionA = await a.request<{ index: number }>('apply', { key: 'coordinate', value: 'a' });
    const positionB = await b.request<{ index: number }>('apply', { key: 'coordinate', value: 'b' });
    expect(positionA.index).toBe(positionB.index);

    a.close();
    b.close();
  });
});
