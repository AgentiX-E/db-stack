/**
 * E2E — the read that costs a comparison, and the leader that stops answering when it can
 * no longer prove it is one.
 *
 * `RaftAdapter.readBarrier()` shipped as an empty method documented as "a linearizable
 * barrier", and three user documents built a read pattern on it. What replaces it is a
 * lease: the leader may answer from its own register while a majority has answered it
 * inside a window shorter than the shortest election timeout, and answers `null` — "I
 * cannot prove it" — otherwise.
 *
 * Two claims, and both are about OS processes over TLS rather than about an object:
 *
 *   S50  a read on the leader commits nothing. Ten reads leave the commit index exactly
 *        where the last decision left it, and every one of them answers the ordered value;
 *   S51  a leader that cannot hear a majority does not answer from its own copy. With two
 *        of three processes gone the lease is the first thing to expire, and the read that
 *        follows is a refusal — not a value from a node that may already have been replaced.
 *
 * S51 is the reason the barrier returns `null` instead of throwing: the ordered fallback is
 * correct in that state, it simply fails one step later and names the reason a caller can act
 * on. A value here would be the stale read the whole decision layer exists to remove.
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
const KEY = 'quota:e2e-lease';
const BUDGET = 60;
/** Inside the ceiling these specs imply: 10 ticks × 50ms = 500ms, less one tick. */
const LEASE_MS = 300;

const dirs: string[] = [];
const nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;

interface LeaseAnswer {
  read?: { held: number } | null;
  value?: { held: number } | null;
  code?: string | null;
  message?: string;
  request?: string;
}

let sequence = 0;
function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

async function statusOf(node: ChildNode): Promise<{ id: number; isLeader: boolean; commitIndex: number }> {
  return node.status<{ id: number; isLeader: boolean; commitIndex: number }>();
}

async function findLeader(active: ChildNode[], timeoutMs = 30_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of active) {
        if (node.exited) continue;
        if ((await statusOf(node)).isLeader) return node;
      }
      return undefined;
    },
    timeoutMs,
    'a leader to be elected',
    250,
  );
}

/** One command, answered by the message that carries its own request id. */
async function ask<T>(node: ChildNode, message: Record<string, unknown>, types: string[]): Promise<T> {
  const request = nextId('lease');
  node.send({ ...message, request });
  const answer = await node.waitFor(
    (m) => types.includes(m.type) && (m.data as LeaseAnswer)?.request === request,
    30_000,
    `${message.cmd} for ${request}`,
  );
  return answer.data as T;
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const baseDir = makeTempDir('cluster-decision-lease');
  dirs.push(baseDir);

  const specs: ClusterNodeSpec[] = Array.from({ length: NODE_COUNT }, (_, i) => ({
    id: i + 1,
    host: '127.0.0.1',
    port: ports[i]!,
    dataDir: join(baseDir, `node-${i + 1}`),
    cert: certs.nodes[i]!,
    peers: [],
    electionTick: 10,
    heartbeatTick: 3,
    readLeaseMs: LEASE_MS,
  }));
  for (const spec of specs) {
    spec.peers = specs
      .filter((peer) => peer.id !== spec.id)
      .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
  }

  for (const spec of specs) nodes.push(spawnRaftNode(spec));
  await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));
}, 120_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate()));
  for (const dir of dirs) removeTempDir(dir);
});

describe('a lease read on a real cluster', () => {
  it('S50: ten reads on the leader commit nothing', async () => {
    const leader = await findLeader(nodes);
    await ask<LeaseAnswer>(leader, { cmd: 'decide', key: KEY, mode: 'increment', amount: BUDGET }, [
      'decision',
      'decision:refused',
    ]);

    // The index has to be still before it can be measured: a NOOP from the election, or a
    // configuration entry committed late, would otherwise be counted as the read's cost.
    const settled = await waitUntil(
      async () => {
        const first = (await statusOf(leader)).commitIndex;
        await new Promise((resolve) => setTimeout(resolve, 250));
        const second = (await statusOf(leader)).commitIndex;
        return first === second ? first : undefined;
      },
      30_000,
      'the commit index to stand still',
      100,
    );

    for (let i = 0; i < 10; i += 1) {
      const answer = await ask<LeaseAnswer>(leader, { cmd: 'decision:read', key: KEY }, [
        'decision',
        'decision:refused',
      ]);
      expect(answer.read).toEqual({ held: BUDGET });
    }

    // The whole point of the lease: ten answers, zero entries. Ordered reads would have
    // taken ten positions and ten replication round trips to say the same number.
    expect((await statusOf(leader)).commitIndex).toBe(settled);
  }, 120_000);

  it('S51: a leader without a majority refuses instead of answering from its own copy', async () => {
    const leader = await findLeader(nodes);
    const followers = nodes.filter((node) => node !== leader);

    // Before the majority goes away the leader answers. This is the control for the claim
    // below: the same read, on the same process, with the same value in its register.
    const before = await ask<LeaseAnswer>(leader, { cmd: 'decision:read', key: KEY }, ['decision', 'decision:refused']);
    expect(before.read).toEqual({ held: BUDGET });

    await Promise.all(followers.map((node) => node.terminate()));
    // The lease is 300ms; the contact window that would survive it is 600ms. A second of
    // silence is past both, so nothing here depends on which of the two expired first.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const after = await ask<LeaseAnswer>(leader, { cmd: 'decision:read', key: KEY }, ['decision', 'decision:refused']);

    // A refusal, not a value: `E_NOT_ORDERED` is the answer a member gives when it cannot
    // order a decision, and a leader that has lost its majority is exactly that member.
    expect(after.code).toBe('E_NOT_ORDERED');
    expect(after.read).toBeUndefined();
    expect(after.message).toMatch(/does not order decisions/);
  }, 120_000);
});
