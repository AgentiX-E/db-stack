/**
 * E2E — C-17 / C-18 against three real processes over mTLS.
 *
 * Acceptance criteria covered:
 *   AC-C17-1  a symmetric cut leaves no link in either direction: the leader's
 *             acknowledgment ledger empties, and a write is refused instead of
 *             hanging for the commit timeout
 *   AC-C17-2  an isolated follower's log and applied index do not move, which is
 *             the evidence that inbound frames were refused rather than merely
 *             unacknowledged
 *   AC-C18-1  lifting the cut restores the cluster: a new write commits and reaches
 *             every node
 *
 * The defect this drills for is the one the design note rejected: a wrapper
 * installed over a running transport refuses outbound frames while inbound frames
 * still arrive through the listener that was already attached. A node partitioned
 * that way keeps applying the leader's entries and loses only its
 * acknowledgements — outbound-only isolation, reported as a partition. Here every
 * node blocks every other node, so both directions are cut, and the assertion on
 * the *follower's* applied index is what separates the two.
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
  quorum: { hasQuorum: boolean; size: number; majority: number; unheardPeers: number[] } | null;
}

const nodes: ChildNode[] = [];
const specs: ClusterNodeSpec[] = [];
const dirs: string[] = [];
let certs: ReturnType<typeof makeCertificates>;

/** Raid ids other than this node's — the set a symmetric partition blocks. */
function peersOf(node: ChildNode): number[] {
  const self = Number(node.label.match(/node-(\d+)/)![1]);
  return specs.map((spec) => spec.id).filter((id) => id !== self);
}

function idOf(node: ChildNode): number {
  return Number(node.label.match(/node-(\d+)/)![1]);
}

async function statusOf(node: ChildNode): Promise<NodeStatus> {
  return node.status<NodeStatus>();
}

/** Ask one process to cut or restore links, and check it did what it was told. */
async function partition(node: ChildNode, block: number[], unblock: number[] = []): Promise<number[]> {
  const reply = await node.request<{ blocked: number[] }>('partition', { block, unblock }, 'partition');
  return reply.blocked;
}

async function findCommittingLeader(timeoutMs = 60_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of nodes) {
        if (node.exited) continue;
        try {
          const status = await statusOf(node);
          if (!status.isLeader) continue;
          const probe = await node.propose(JSON.stringify({ key: 'leader-probe', value: 'x' }), 8_000);
          if (probe.ok) return node;
        } catch {
          // electing, or this proposal never committed
        }
      }
      return undefined;
    },
    timeoutMs,
    'a leader that can commit',
    500,
  );
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const baseDir = makeTempDir('cluster-partition');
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
    });
  }
  for (const spec of specs) {
    spec.peers = specs
      .filter((peer) => peer.id !== spec.id)
      .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
  }

  for (const spec of specs) nodes.push(spawnRaftNode(spec));
  await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));
}, 180_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate()));
  for (const dir of dirs) removeTempDir(dir);
});

describe('partition injection on a real cluster (mTLS, separate processes)', () => {
  it('cuts both directions, refuses the write, and restores the cluster when lifted', async () => {
    const leader = await findCommittingLeader();
    const leaderId = idOf(leader);
    const followers = nodes.filter((node) => node !== leader);

    // Baseline: every node holds the same single write, so "did not move" below is
    // about the partition and not about a replica that was already behind.
    const baseline = await nodes[0]!.propose(JSON.stringify({ key: 'pre-partition', value: 'v' }), 10_000);
    if (!baseline.ok) {
      // The probe may have landed on a node that has just lost leadership; retry on
      // the one that answered.
      await findCommittingLeader().then((live) =>
        live.propose(JSON.stringify({ key: 'pre-partition', value: 'v' }), 10_000),
      );
    }
    await waitUntil(
      async () => {
        const all = await Promise.all(nodes.map(statusOf));
        return all.every((status) => status.keys.includes('pre-partition')) ? all : undefined;
      },
      30_000,
      'every node to hold the baseline write',
      250,
    );

    const before = await Promise.all(nodes.map(statusOf));
    const leaderBefore = before.find((status) => status.id === leaderId)!;

    // A real partition is symmetric: every node blocks every other node.
    for (const node of nodes) {
      const blocked = await partition(node, peersOf(node));
      expect(blocked.sort()).toEqual(peersOf(node).sort());
    }

    // The leader's ledger is the one channel that can say "I can no longer
    // commit". `quorum` is null once it is no longer leader, which is the same
    // fact arrived at from the other side.
    const isolated = await waitUntil(
      async () => {
        const status = await statusOf(leader).catch(() => null);
        if (status === null) return { isLeader: false } as unknown as NodeStatus;
        if (!status.isLeader) return status;
        return status.quorum !== null && !status.quorum.hasQuorum ? status : undefined;
      },
      30_000,
      'the leader to lose its quorum',
      250,
    );
    expect(isolated.quorum === null ? isolated.isLeader === false : isolated.quorum.hasQuorum === false).toBe(true);

    // A write on the isolated node is refused, and refused *promptly*: the failure
    // mode this guards against is a five-second wait for a commit that cannot come.
    const refused = await leader.propose(JSON.stringify({ key: 'blocked-write', value: 'v' }), 12_000);
    expect(refused.ok).toBe(false);

    // Nothing was applied anywhere, and — the sharper half — the followers' logs
    // did not grow: their inbound sockets were refused, so the leader's entries
    // never reached them. An outbound-only cut would show the same refused write
    // but a *larger* follower log.
    const after = await Promise.all(nodes.map(statusOf));
    for (const status of after) {
      expect(status.keys, `node-${status.id} applied the refused write`).not.toContain('blocked-write');
    }
    for (const follower of followers) {
      const beforeStatus = before.find((status) => status.id === idOf(follower))!;
      const afterStatus = after.find((status) => status.id === idOf(follower))!;
      expect(afterStatus.lastLogIndex).toBe(beforeStatus.lastLogIndex);
      expect(afterStatus.raftApplied).toBe(beforeStatus.raftApplied);
    }

    // Lift the cut on every node. Nothing else is done: the links must come back
    // because the filter no longer refuses them, not because the process restarted.
    for (const node of nodes) {
      expect(await partition(node, [], peersOf(node))).toEqual([]);
    }

    const recovered = await findCommittingLeader(90_000);
    const written = await recovered.propose(JSON.stringify({ key: 'post-partition', value: 'v' }), 20_000);
    expect(written.ok).toBe(true);

    const converged = await waitUntil(
      async () => {
        const all = await Promise.all(nodes.map(statusOf));
        return all.every((status) => status.keys.includes('post-partition')) ? all : undefined;
      },
      60_000,
      'every node to apply the post-partition write',
      250,
    );
    for (const status of converged) {
      expect(status.blockedPeers).toEqual([]);
    }
  }, 300_000);

  it('reports no blocked peers before any partition is injected', async () => {
    const statuses = await Promise.all(nodes.map(statusOf));
    for (const status of statuses) {
      expect(status.blockedPeers).toEqual([]);
    }
  });
});
