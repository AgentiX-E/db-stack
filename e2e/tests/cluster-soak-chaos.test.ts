/**
 * E2E — compressed soak and chaos over a three-process cluster (real mTLS).
 *
 * The nightly soak runs for minutes and is not on the pull-request path; the
 * partition, drill and lifecycle suites each exercise one fault in isolation. This
 * suite runs a bounded sequence of real faults on one live cluster — a symmetric
 * follower partition, a SIGKILL of the leader, a graceful restart — while writes
 * continue, with a small snapshot interval so a restarted node must catch up across
 * snapshot compaction. Every mutation of state goes through real child processes
 * and TLS 1.3 sockets; nothing is simulated in-process.
 *
 * Acceptance criteria:
 *   SOAK.1  sustained writes commit on the elected leader and reach every replica
 *   SOAK.2  a partitioned follower stops moving while writes continue on the majority,
 *           and converges after the cut is lifted
 *   SOAK.3  a SIGKILL of the leader elects a successor, writes continue, and the
 *           restarted node rebuilds its state and catches up across compaction
 *   SOAK.4  a graceful stop of the leader is equally survivable and the replacement
 *           processes rejoin with complete state
 *   SOAK.5  after all faults every live replica holds every committed key, a leader
 *           still commits a final write, and no child exited unexpectedly
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
const SNAPSHOT_INTERVAL = 8;

interface NodeStatus {
  id: number;
  isLeader: boolean;
  term: number;
  commitIndex: number;
  lastLogIndex: number;
  raftApplied: number;
  stateSize: number;
  keys: string[];
  blockedPeers: number[] | null;
}

const specs: ClusterNodeSpec[] = [];
const byId = new Map<number, ChildNode>();
const committed = new Set<string>();
const dirs: string[] = [];
let baseDir = '';
let certs: ReturnType<typeof makeCertificates>;

function spawn(id: number): ChildNode {
  const spec = specs[id - 1]!;
  const node = spawnRaftNode(spec);
  byId.set(id, node);
  return node;
}

function liveNodes(): ChildNode[] {
  return [...byId.values()].filter((node) => !node.exited);
}

function idOf(node: ChildNode): number {
  return Number(node.label.match(/node-(\d+)@/)![1]);
}

async function statusOf(node: ChildNode): Promise<NodeStatus> {
  return node.status<NodeStatus>();
}

async function awaitLeader(timeoutMs = 60_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of liveNodes()) {
        try {
          const status = await statusOf(node);
          if (status.isLeader) return node;
        } catch {
          // electing, or this node is unreachable
        }
      }
      return undefined;
    },
    timeoutMs,
    'a live leader',
    250,
  );
}

/** Commit `count` distinct keys, retrying on whichever node currently leads. */
async function commitBatch(label: string, count: number): Promise<string[]> {
  const keys: string[] = [];
  for (let i = 0; i < count; i++) {
    const key = `${label}-${i}`;
    const deadline = Date.now() + 60_000;
    let committedOk = false;
    while (!committedOk) {
      if (Date.now() > deadline) throw new Error(`no leader committed ${key}`);
      try {
        const leader = await awaitLeader(15_000);
        const answer = await leader.propose(JSON.stringify({ key, value: `value-of-${key}` }), 8_000);
        if (answer.ok) {
          committedOk = true;
          committed.add(key);
          keys.push(key);
        }
      } catch {
        // leader changed between the lookup and the proposal; retry
      }
    }
  }
  return keys;
}

async function awaitConvergence(targets: ChildNode[] = liveNodes(), timeoutMs = 90_000): Promise<void> {
  const expected = [...committed].sort();
  await waitUntil(
    async () => {
      for (const node of targets) {
        if (node.exited) return undefined;
        try {
          const status = await statusOf(node);
          if (status.keys.length < expected.length) return undefined;
          const held = new Set(status.keys);
          if (!expected.every((key) => held.has(key))) return undefined;
        } catch {
          return undefined;
        }
      }
      return true;
    },
    timeoutMs,
    'every live replica to hold every committed key',
    500,
  );
}

async function restart(id: number, timeoutMs = 90_000): Promise<ChildNode> {
  // Wait for the old process object to be fully gone before rebinding its port.
  const old = byId.get(id);
  if (old && !old.exited) {
    old.kill();
    await old.waitForExit();
  }
  const replacement = spawn(id);
  await replacement.waitForType('ready', timeoutMs);
  return replacement;
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  baseDir = makeTempDir('cluster-soak-chaos');
  dirs.push(baseDir);

  for (let i = 0; i < NODE_COUNT; i++) {
    specs.push({
      id: i + 1,
      host: '127.0.0.1',
      port: ports[i]!,
      dataDir: join(baseDir, `node-${i + 1}`),
      cert: certs.nodes[i]!,
      peers: [],
      electionTick: 10,
      heartbeatTick: 3,
      snapshotInterval: SNAPSHOT_INTERVAL,
      enableInstallSnapshot: true,
    });
  }
  for (const spec of specs) {
    spec.peers = specs
      .filter((peer) => peer.id !== spec.id)
      .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
  }
  for (const spec of specs) spawn(spec.id);
  await Promise.all(liveNodes().map((node) => node.waitForType('ready', 90_000)));
}, 180_000);

afterAll(async () => {
  await Promise.all([...byId.values()].map((node) => node.terminate().catch(() => undefined)));
  if (baseDir) removeTempDir(baseDir);
});

describe('compressed soak and chaos (three real processes over mTLS)', () => {
  it('SOAK.1: sustains writes on the elected leader and replicates them to every node', async () => {
    await commitBatch('baseline', 6);
    await awaitConvergence();
    for (const node of liveNodes()) {
      const status = await statusOf(node);
      expect(status.keys.length).toBe(committed.size);
      expect(status.commitIndex).toBeGreaterThanOrEqual(committed.size);
    }
  }, 120_000);

  it('SOAK.2: a symmetric follower partition freezes that replica and heals without loss', async () => {
    const leader = await awaitLeader();
    const follower = liveNodes().find((node) => node !== leader)!;
    const selfId = idOf(follower);
    const peers = specs.map((spec) => spec.id).filter((id) => id !== selfId);
    const before = await statusOf(follower);

    const reply = await follower.request<{ blocked: number[] }>(
      'partition',
      { block: peers, unblock: [] },
      'partition',
    );
    expect(reply.blocked.slice().sort()).toEqual(peers.slice().sort());

    await commitBatch('partitioned', 6);
    // The cut is symmetric: the isolated process cannot apply what the majority commits.
    const frozen = await statusOf(follower);
    expect(frozen.keys.length).toBe(before.keys.length);
    expect(frozen.commitIndex).toBe(before.commitIndex);

    const healed = await follower.request<{ blocked: number[] }>(
      'partition',
      { block: [], unblock: peers },
      'partition',
    );
    expect(healed.blocked).toEqual([]);
    await awaitConvergence();
  }, 120_000);

  it('SOAK.3: a SIGKILL of the leader elects a successor and the restarted node catches up', async () => {
    const leader = await awaitLeader();
    const victimId = idOf(leader);
    leader.kill();
    await leader.waitForExit();

    const survivor = await awaitLeader();
    expect(idOf(survivor)).not.toBe(victimId);
    // Enough writes to cross the snapshot interval while the victim is down.
    await commitBatch('after-kill', SNAPSHOT_INTERVAL + 2);
    await awaitConvergence(liveNodes());

    const restarted = await restart(victimId);
    expect(restarted.exited).toBe(false);
    await awaitConvergence([restarted]);
    const status = await statusOf(restarted);
    expect(status.keys.length).toBe(committed.size);
    expect(status.commitIndex).toBeGreaterThanOrEqual(committed.size);
  }, 180_000);

  it('SOAK.4: a graceful leader stop is survivable and the replacement rejoins complete', async () => {
    const leader = await awaitLeader();
    const victimId = idOf(leader);
    await leader.terminate();

    const survivor = await awaitLeader();
    expect(idOf(survivor)).not.toBe(victimId);
    await commitBatch('after-graceful', 4);
    await awaitConvergence(liveNodes());

    const replacement = await restart(victimId);
    await awaitConvergence([replacement]);
  }, 180_000);

  it('SOAK.5: after every fault all replicas agree and a leader still commits', async () => {
    const finalKey = await commitBatch('final', 1);
    await awaitConvergence();
    const nodes = liveNodes();
    expect(nodes).toHaveLength(NODE_COUNT);
    const leader = await awaitLeader();
    expect((await statusOf(leader)).isLeader).toBe(true);
    for (const node of nodes) {
      const status = await statusOf(node);
      expect(status.keys).toEqual(expect.arrayContaining([...committed, ...finalKey]));
      expect(status.stateSize).toBe(status.keys.length);
      expect(status.term).toBeGreaterThan(0);
      expect(status.raftApplied).toBeLessThanOrEqual(status.commitIndex);
    }
  }, 120_000);
});
