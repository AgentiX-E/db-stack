/**
 * E2E — the adapter-level node's remaining surface, over mTLS, in real processes.
 *
 * Acceptance criteria covered:
 *   AC-C89  a transport the adapter did not build exposes no partition seam: a
 *           partition request is refused by name, while the same three processes
 *           keep committing over TLS 1.3 with mutual verification
 *   AC-C90  a leader snapshot written without the decision-register envelope is
 *           installed by a lagging follower after compaction, and the follower's
 *           engine answers with the writes it never applied itself
 *   AC-C91  a dispatcher arm that throws is reported as `error` without ending the
 *           process, and the next command is answered
 *   AC-C92  the gated proposal path stamps a token from the leader's own position,
 *           refuses a stale token and a follower, and the stamped entry is replicated
 *
 * Each case is a real cluster of independent OS processes and real certificates.
 * The arms these cases reach are the refusal and compatibility paths on
 * `harness/raft-node.mjs` that an ordinary replicated write never takes.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type ChildNode,
  type ClusterNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnRaftNode,
  waitUntil,
} from '../harness/support';

const NODE_COUNT = 3;
const TICK_INTERVAL_MS = 50;
const SNAPSHOT_INTERVAL = 5;
const WRITES_WHILE_DOWN = 14;

interface AdapterStatus {
  id: number;
  isLeader: boolean;
  term: number;
  commitIndex: number;
  lastLogIndex: number;
  raftApplied: number;
  appliedCount: number;
  applied: string[];
  stateSize: number;
  keys: string[];
  appliedIndex: number;
  snapshot: { lastIncludedIndex: number; lastIncludedTerm: number } | null;
  blockedPeers: number[] | null;
  membership: { voters: number[]; learners: number[] };
}

function specFor(
  id: number,
  port: number,
  dataDir: string,
  cert: ClusterNodeSpec['cert'],
  peers: ClusterNodeSpec['peers'],
  extra: Partial<ClusterNodeSpec> = {},
): ClusterNodeSpec {
  return {
    id,
    host: '127.0.0.1',
    port,
    dataDir,
    cert,
    peers,
    electionTick: 10,
    heartbeatTick: 3,
    tickIntervalMs: TICK_INTERVAL_MS,
    ...extra,
  };
}

function peerList(specs: ClusterNodeSpec[]): Array<{ id: number; host: string; port: number }> {
  return specs.map((spec) => ({ id: spec.id, host: spec.host, port: spec.port }));
}

async function findLeader(nodes: ChildNode[], timeoutMs = 60_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of nodes) {
        if (node.exited) continue;
        try {
          const status = await node.status<AdapterStatus>();
          if (status.isLeader) return node;
        } catch {
          // A node in an election answers nothing for a moment; poll again.
        }
      }
      return undefined;
    },
    timeoutMs,
    'a leader among the live adapter nodes',
    250,
  );
}

async function commitWrite(leader: ChildNode, key: string, value: string): Promise<number> {
  const answer = await leader.propose(JSON.stringify({ key, value }), 20_000);
  expect(answer.ok, `the leader refused the write to ${key}`).toBe(true);
  if (!answer.ok) throw new Error(answer.error);
  return answer.index;
}

describe('an adapter node whose transport has no partition seam', () => {
  const nodes: ChildNode[] = [];
  const dirs: string[] = [];
  let specs: ClusterNodeSpec[] = [];

  beforeAll(async () => {
    const certs = makeCertificates(NODE_COUNT);
    const ports = await getFreePorts(NODE_COUNT);
    const baseDir = makeTempDir('adapter-opaque');
    dirs.push(baseDir);

    specs = Array.from({ length: NODE_COUNT }, (_, i) =>
      specFor(i + 1, ports[i]!, join(baseDir, `node-${i + 1}`), certs.nodes[i]!, [], { opaqueTransport: true }),
    );
    for (const spec of specs) {
      spec.peers = peerList(specs).filter((peer) => peer.id !== spec.id);
    }
    for (const spec of specs) nodes.push(spawnRaftNode(spec));
    await Promise.all(nodes.map((node) => node.waitForType('ready', 90_000)));
  }, 180_000);

  afterAll(async () => {
    await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
    for (const dir of dirs) removeTempDir(dir);
  });

  it('AC-C89: refuses a partition by name, and the cluster still commits over mTLS', async () => {
    const leader = await findLeader(nodes);
    const follower = nodes.find((node) => node !== leader)!;

    // The transport is TLS 1.3 with mutual verification; only the seam the
    // adapter would use to cut sockets is absent.
    const refusal = await follower.request<unknown>(
      'partition',
      { block: [Number(leader.label.match(/node-(\d+)/)![1])] },
      'error',
      15_000,
    );
    expect(String(refusal)).toContain('this transport has no peer filter');

    const status = await follower.status<AdapterStatus>();
    expect(status.blockedPeers).toBeNull();

    const index = await commitWrite(leader, 'opaque/after-refusal', 'committed');
    await waitUntil(
      async () => {
        const all = await Promise.all(nodes.map((node) => node.status<AdapterStatus>()));
        return all.every((row) => row.keys.includes('opaque/after-refusal') && row.raftApplied >= index)
          ? all
          : undefined;
      },
      40_000,
      'every process to apply the write after the refused partition',
      250,
    );
  }, 90_000);

  it('AC-C92: the gated proposal stamps from the leader position and refuses a stale token', async () => {
    const leader = await findLeader(nodes);
    const follower = nodes.find((node) => node !== leader)!;
    const key = `gated/${Date.now()}`;

    const answer = await leader.proposeGated(key, 'authorised-by-quorum');
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.token).toMatch(/^\d+\/\d+$/);

    // The product's stamping function is the seam a real engine enters through; a
    // token behind the quorum's position must be refused before the entry exists.
    const stale = await leader.proposeGated(`${key}/stale`, 'must-not-commit', '0/0');
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error).toMatch(/behind/i);

    const followerRefusal = await follower.proposeGated(`${key}/follower`, 'must-not-commit');
    expect(followerRefusal.ok).toBe(false);
    if (followerRefusal.ok) return;
    expect(followerRefusal.error).toBe('not leader');

    // `propose` resolves on commit, not on apply: the stamped entry reaches the
    // apply handler a moment later, so the check waits for replication and
    // application instead of reading one asynchronous snapshot.
    type FencedStatus = AdapterStatus & { fencedApplied: Array<{ token: string; key: string }> };
    const applied = await waitUntil(
      async () => {
        const all = await Promise.all(nodes.filter((node) => !node.exited).map((node) => node.status<FencedStatus>()));
        return all.every((row) => row.fencedApplied.some((entry) => entry.key === key && entry.token === answer.token))
          ? all
          : undefined;
      },
      30_000,
      'every process to apply the gated entry with its stamped token',
      200,
    );
    expect(applied.some((row) => row.fencedApplied.some((entry) => entry.key === `${key}/stale`))).toBe(false);
  }, 90_000);
});

describe('a snapshot without the decision envelope', () => {
  const nodes: ChildNode[] = [];
  const dirs: string[] = [];
  let paths: string[] = [];
  let certs: ReturnType<typeof makeCertificates>;
  let specs: ClusterNodeSpec[] = [];

  beforeAll(async () => {
    certs = makeCertificates(NODE_COUNT);
    const ports = await getFreePorts(NODE_COUNT);
    const baseDir = makeTempDir('adapter-unframed');
    dirs.push(baseDir);
    paths = Array.from({ length: NODE_COUNT }, (_, i) => join(baseDir, `node-${i + 1}`));

    specs = Array.from({ length: NODE_COUNT }, (_, i) =>
      specFor(i + 1, ports[i]!, paths[i]!, certs.nodes[i]!, [], {
        snapshotInterval: SNAPSHOT_INTERVAL,
        enableInstallSnapshot: true,
        unframedSnapshots: true,
        electionTick: 20,
      }),
    );
    for (const spec of specs) {
      spec.peers = peerList(specs).filter((peer) => peer.id !== spec.id);
    }
    for (const spec of specs) nodes.push(spawnRaftNode(spec));
    await Promise.all(nodes.map((node) => node.waitForType('ready', 90_000)));
  }, 180_000);

  afterAll(async () => {
    await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
    for (const dir of dirs) removeTempDir(dir);
  });

  it('AC-C90: a lagging follower installs an unframed snapshot and holds writes made while it was down', async () => {
    const leader = await findLeader(nodes);
    await commitWrite(leader, 'unframed/baseline', 'before');
    await waitUntil(
      async () => {
        const all = await Promise.all(nodes.map((node) => node.status<AdapterStatus>()));
        return all.every((row) => row.keys.includes('unframed/baseline')) ? all : undefined;
      },
      40_000,
      'every node to hold the baseline write',
      250,
    );

    const victim = nodes.find((node) => node !== leader)!;
    const victimStatus = await victim.status<AdapterStatus>();
    const victimApplied = victimStatus.appliedIndex;
    const victimIndex = nodes.indexOf(victim);
    await victim.terminate();

    const expectedKeys: string[] = [];
    let lastIndex = 0;
    for (let i = 0; i < WRITES_WHILE_DOWN; i += 1) {
      const key = `unframed/write-${i}`;
      expectedKeys.push(key);
      lastIndex = await commitWrite(leader, key, `value-${i}`);
    }

    // The leader must have compacted past the victim's position; otherwise the
    // follower could catch up from the retained log and never install a snapshot.
    await waitUntil(
      async () => {
        const status = await leader.status<AdapterStatus>();
        const wal = await leader.request<{ first: number | null; snapshot: { lastIncludedIndex: number } | null }>(
          'wal',
          { from: 1, to: Math.max(1, status.lastLogIndex + 1) },
          'wal',
          20_000,
        );
        const snapshotIndex = wal.snapshot?.lastIncludedIndex ?? 0;
        return snapshotIndex > victimApplied ? status : undefined;
      },
      60_000,
      'the leader to compact beyond the stopped follower',
      250,
    );

    const revived = spawnRaftNode(specs[victimIndex]!);
    nodes[victimIndex] = revived;
    await revived.waitForType('ready', 90_000);

    const converged = await waitUntil(
      async () => {
        const status = await revived.status<AdapterStatus>();
        return expectedKeys.every((key) => status.keys.includes(key)) && status.appliedIndex >= lastIndex
          ? status
          : undefined;
      },
      90_000,
      'the revived follower to install the snapshot and hold every write',
      250,
    );
    expect(converged.keys).toContain('unframed/baseline');
    expect(converged.snapshot?.lastIncludedIndex ?? 0).toBeGreaterThan(victimApplied);
    expect(converged.membership.voters).toEqual([1, 2, 3]);
  }, 180_000);
});

describe('a dispatcher arm that throws', () => {
  const nodes: ChildNode[] = [];
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
    for (const dir of dirs) removeTempDir(dir);
  });

  it('AC-C91: reports the failure as an error and keeps answering the next command', async () => {
    const certs = makeCertificates(1);
    const [port] = await getFreePorts(1);
    const dataDir = makeTempDir('adapter-dispatch-error');
    dirs.push(dataDir);
    const node = spawnRaftNode(specFor(1, port!, dataDir, certs.nodes[0]!, []));
    nodes.push(node);
    await node.waitForType('ready', 90_000);

    // The decision store opens lazily into `<dataDir>/decisions`; a file at that
    // path makes the open throw on the dispatcher's generic arm.
    writeFileSync(join(dataDir, 'decisions'), 'occupied by a file\n');

    const failure = await node.request<unknown>(
      'decision:grant',
      { key: 'budget', amount: 60, request: 1 },
      'error',
      15_000,
    );
    expect(String(failure).length).toBeGreaterThan(0);

    const status = await node.status<AdapterStatus>();
    expect(status.membership.voters).toEqual([1]);
    expect(status.id).toBe(1);
  }, 90_000);
});
