/**
 * E2E — the bounded-stale bound, judged on the node's clock, in real processes.
 *
 * What this suite is for
 * ----------------------
 * Acceptance criterion `bounded_stale` is a promise with two numbers in it: the age of
 * the answer, and the age the deployment tolerates. Issue #12 measured what happens when
 * the second number is derived from a clock the judge does not hold: a caller five
 * seconds behind the node was served a three-second-old proof under a five-hundred-
 * millisecond bound, and a caller five seconds ahead was refused a five-second bound for
 * the same proof. The unit cases in `packages/cluster` prove the arithmetic; this proves
 * it survives a process boundary, a real frame, and a real partition.
 *
 * Shape of the measurement
 * ------------------------
 * Three OS processes, each a `RaftGroup` over mTLS with a `FrameHost` in front of it. A
 * write goes through the leader; the leader and one follower are then killed, which
 * leaves one survivor holding a proof it can never refresh — the state a partition leaves
 * a replica in, and the only way to obtain a stale proof that is not a hand-made number.
 * The surviving node is asked, over its own frame socket, by three callers whose stated
 * clocks differ by five seconds in each direction.
 *
 *   client clocks ──▶ frame host ──▶ port.verdict ──▶ FollowerReadBarrier
 *                                                          │
 *                                                          └─ group.closedTimestamp()
 *                                                             (this process's clock)
 *
 * Nothing here is faked: the proof comes from `ClosedTimestampTracker`, fed by the
 * leader's own heartbeats before it died, and `nowMs` is the node's `Date.now`.
 *
 * Acceptance criteria:
 *   AC-C62  a caller behind the node is refused the bound the deployment chose
 *   AC-C63  a caller ahead of the node is served when the proof is inside its bound
 *   AC-C64  three callers, three clocks, one proof: one verdict, and the skew named
 *   AC-C65  a frame that states a duration and no instant is judged, not refused
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';

import { encodeFrame, FrameDecoder, FramedClient } from '@agentix-e/db-cluster/edge';

import {
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnEdgeNode,
  waitUntil,
  type ChildNode,
  type EdgeNodeSpec,
} from '../harness/support';

const dirs: string[] = [];
const children: ChildNode[] = [];

afterAll(async () => {
  await Promise.all(children.map((child) => (child.exited ? undefined : child.terminate().catch(() => undefined))));
  for (const dir of dirs) removeTempDir(dir);
});

interface SurvivorStatus {
  id: number;
  isLeader: boolean;
  commitIndex: number;
  /** The node's own clock, reported by the node. */
  nowMs: number;
  closedTimestamp: { ts: number; index: number; marginMs: number } | null;
}

interface Cluster {
  nodes: ChildNode[];
  edgePorts: number[];
  raftPorts: number[];
  base: string;
  certs: ReturnType<typeof makeCertificates>;
}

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
      dataDir: `${base}/node-${id}`,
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

async function statusOf(node: ChildNode): Promise<SurvivorStatus> {
  return await node.status<SurvivorStatus>(20_000);
}

/**
 * One frame on a raw socket, so the answer is read exactly as a client would see it.
 *
 * `FramedClient` follows a leader hint, which a verdict has no use for; the reason for
 * the raw frame here is that the *only* thing that differs between the three callers
 * below is a field this helper puts on the wire.
 */
async function verdict(port: number, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const decoder = new FrameDecoder();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`verdict on :${port} produced no frame in 30s`));
    }, 30_000);
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) {
        clearTimeout(timer);
        socket.end();
        resolve(message as Record<string, unknown>);
        return;
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('connect', () => socket.write(encodeFrame(frame)));
  });
}

describe('the bounded-stale bound is judged on the node’s clock', () => {
  let cluster: Cluster;
  let survivor: ChildNode;
  let survivorPort: number;
  let survivorId = '';
  /** The survivor's instant and proof at the moment the questions are asked. */
  let nodeNow = 0;
  let closedTs = 0;

  beforeAll(async () => {
    cluster = await startCluster('edge-clock-skew', 3);

    // A write through the leader, so the proof the survivor will hold covers real state.
    const leader = await waitUntil(
      async () => {
        for (const node of cluster.nodes) {
          const status = await statusOf(node).catch(() => undefined);
          if (status?.isLeader) return node;
        }
        return undefined;
      },
      60_000,
      'a leader',
    );
    // Through the product's own surface, not the harness's IPC: the write has to reach the
    // log the proof is about.
    const leaderIndexForWrite = cluster.nodes.indexOf(leader);
    const writer = new FramedClient({ port: cluster.edgePorts[leaderIndexForWrite]!, requestTimeoutMs: 30_000 });
    const written = await writer.request<{ index: number }>('apply', { key: 'skew', value: 'committed' });
    writer.close();
    expect(written.index).toBeGreaterThan(0);

    // Wait for every node to apply it, so a proof that covers the write is a proof every
    // node can hold — otherwise the survivor might be asked about state it never had.
    await waitUntil(
      async () => {
        for (const node of cluster.nodes) {
          const status = await statusOf(node).catch(() => undefined);
          if (!status || status.commitIndex === 0) return false;
        }
        return true;
      },
      60_000,
      'every node to commit the write',
    );

    // Cut the cluster down to one: the leader and one follower die, so the survivor is a
    // follower with no leader to hear from and no way to refresh what it knows.
    const statuses = await Promise.all(cluster.nodes.map(statusOf));
    const leaderIndex = statuses.findIndex((status) => status.isLeader);
    const victimIndex = statuses.findIndex((status, index) => index !== leaderIndex);
    for (const index of [leaderIndex, victimIndex]) {
      const node = cluster.nodes[index]!;
      node.process.kill('SIGKILL');
      await waitUntil(async () => node.exited, 20_000, `node ${String(index + 1)} to die`);
    }

    const remainingIndex = [0, 1, 2].find((index) => index !== leaderIndex && index !== victimIndex)!;
    survivor = cluster.nodes[remainingIndex]!;
    survivorPort = cluster.edgePorts[remainingIndex]!;

    // A proof is only interesting once it is older than the bound it is asked about. The
    // age is measured on the node's clock, which is the whole point: a suite that measured
    // it on its own clock would be asserting the defect back into existence.
    const aged = await waitUntil(
      async () => {
        const status = await statusOf(survivor).catch(() => undefined);
        if (!status?.closedTimestamp) return undefined;
        const age = status.nowMs - status.closedTimestamp.ts;
        return age >= 3_000 ? status : undefined;
      },
      60_000,
      'the survivor to hold a proof at least 3 s old',
      250,
    );
    nodeNow = aged.nowMs;
    closedTs = aged.closedTimestamp!.ts;
    survivorId = String(aged.id);
  }, 180_000);

  it('AC-C62: refuses a caller behind the node, for the proof the node can see', async () => {
    // The defect: this caller's `nowMs` is 5 s behind the node's, so the bound it used to
    // be judged against was `nodeNow − 5500` — an instant this 3 s-old proof satisfies
    // while the deployment asked for 500 ms. It was served.
    const frame = await verdict(survivorPort, {
      id: 1,
      cmd: 'verdict',
      queryId: 'behind',
      groupId: 'shard-0',
      nodeId: survivorId,
      mode: 'bounded_stale',
      nowMs: nodeNow - 5_000,
      maxStaleMs: 500,
    });

    expect(frame['ok']).toBe(true);
    const answer = frame['data'] as { allowed: boolean; reason?: string; witness?: Record<string, number> };
    expect(answer.allowed).toBe(false);
    expect(answer.reason).toBe('E_STALE_BOUND_EXCEEDED');
    // Judged on the node's clock: the bound is the one the deployment chose, measured
    // from the instant the node itself reported — not from the caller's 5 s-old one.
    const witnessNow = answer.witness?.['nowMs'] ?? 0;
    expect(witnessNow).toBeGreaterThanOrEqual(nodeNow);
    expect(answer.witness?.['requiredTs']).toBe(witnessNow - 500);
    expect(answer.witness?.['clockSkewMs']).toBe(nodeNow - 5_000 - witnessNow);
    expect(answer.witness?.['closedTs']).toBe(closedTs);
  });

  it('AC-C63: serves a caller ahead of the node when the proof is inside its bound', async () => {
    // The other direction of the same defect: the same proof refused a 5 s bound because
    // the caller's clock was ahead. A refusal here would be a false one.
    const frame = await verdict(survivorPort, {
      id: 2,
      cmd: 'verdict',
      queryId: 'ahead',
      groupId: 'shard-0',
      nodeId: survivorId,
      mode: 'bounded_stale',
      nowMs: nodeNow + 5_000,
      maxStaleMs: 30_000,
    });

    expect(frame['ok']).toBe(true);
    const answer = frame['data'] as { allowed: boolean; witness?: Record<string, number> };
    expect(answer.allowed).toBe(true);
    const aheadNow = answer.witness?.['nowMs'] ?? 0;
    expect(aheadNow).toBeGreaterThanOrEqual(nodeNow);
    expect(answer.witness?.['clockSkewMs']).toBe(nodeNow + 5_000 - aheadNow);
    // The proof in the witness is the one the node holds, not one derived from the frame.
    expect(answer.witness?.['closedTs']).toBe(closedTs);
  });

  it('AC-C64: three callers, three clocks, one proof — and the skew is named', async () => {
    // One node, one proof, one question, three claimed clocks. The node cannot tell a
    // frame field from a machine that drifts, so the verdict must not depend on it.
    const id = survivorId;
    const ask = (label: string, nowMs: number) =>
      verdict(survivorPort, {
        id: 3,
        cmd: 'verdict',
        queryId: label,
        groupId: 'shard-0',
        nodeId: id,
        mode: 'bounded_stale',
        nowMs,
        maxStaleMs: 500,
      });

    const stated = [nodeNow - 5_000, nodeNow, nodeNow + 5_000];
    const answers = await Promise.all([
      ask('behind-5s', stated[0]!),
      ask('on-clock', stated[1]!),
      ask('ahead-5s', stated[2]!),
    ]);

    const verdicts = answers.map(
      (frame) => frame['data'] as { allowed: boolean; reason?: string; witness?: Record<string, number> },
    );
    for (const answer of verdicts) {
      expect(answer.allowed).toBe(false);
      expect(answer.reason).toBe('E_STALE_BOUND_EXCEEDED');
    }
    // The same proof is cited by all three: the state under judgement did not change,
    // only the clock the question was asked with.
    expect(new Set(verdicts.map((answer) => answer.witness?.['closedTs']))).toEqual(new Set([closedTs]));

    // Each caller's skew is its own stated clock minus the instant the node judged on.
    // Asserted as a relation rather than as three constants: the three frames may be
    // judged a millisecond apart, and a case that required one shared instant would be
    // testing the scheduler.
    for (const [index, answer] of verdicts.entries()) {
      const judgedAt = answer.witness?.['nowMs'] ?? 0;
      expect(judgedAt).toBeGreaterThanOrEqual(nodeNow);
      expect(answer.witness?.['clockSkewMs']).toBe(stated[index]! - judgedAt);
    }
  });

  it('AC-C65: judges a frame that states a duration and no instant', async () => {
    // This used to be `E_CAPABILITY_GAP` before any proof was read: a request that stated
    // a complete policy was refused for not also stating a clock it must not use.
    const frame = await verdict(survivorPort, {
      id: 4,
      cmd: 'verdict',
      queryId: 'duration-only',
      groupId: 'shard-0',
      nodeId: survivorId,
      mode: 'bounded_stale',
      maxStaleMs: 500,
    });

    expect(frame['ok']).toBe(true);
    const answer = frame['data'] as { allowed: boolean; reason?: string; witness?: Record<string, number> };
    expect(answer.allowed).toBe(false);
    expect(answer.reason).toBe('E_STALE_BOUND_EXCEEDED');
    // No instant was stated, so no skew: the field is absent rather than zero.
    expect(answer.witness?.['clockSkewMs']).toBeUndefined();
    expect(answer.witness?.['nowMs']).toBeGreaterThanOrEqual(nodeNow);
  });
});
