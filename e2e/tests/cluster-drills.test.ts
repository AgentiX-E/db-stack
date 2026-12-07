/**
 * E2E — the four cluster drills, over HTTP, on three real manager processes.
 *
 * Acceptance criteria covered:
 *   AC-C42  C-19 decides a history this cluster actually produced, rejects a history
 *           it could not have produced, and refuses an unreadable one by naming the
 *           entry rather than answering `false`
 *   AC-C43  C-20 corrupts the envelope *this process's engine wrote* and the real
 *           decoder refuses it
 *   AC-C44  C-21 reports a burst it measured: no failed commit, one distinct index
 *           per operation, and overlap it observed rather than restated
 *   AC-C45  C-22 measures a serial commit cost and takes boundaries over the stream
 *
 * Why a second suite on the same harness
 * --------------------------------------
 * `cluster-control-plane.test.ts` holds what the endpoints *describe*. These four
 * endpoints do work: they commit, they snapshot, they corrupt a byte on purpose.
 * Keeping them apart means the read-only claims are judged by a cluster that has
 * not been written through by a drill, and the drills are judged by a cluster whose
 * log they own from the first case on.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { controlCall } from '../harness/control-http';
import {
  type ChildNode,
  type ManagerNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnManagerNode,
} from '../harness/support';

const NODE_COUNT = 3;
const SHARD_ID = 1;
const GROUP_ID = String(SHARD_ID);

interface Addresses {
  controlPort: number;
  peerPort: number;
  pid: number;
  nodeId: number;
}

interface LeaderInfo {
  leaderId: string | null;
  partitioned: boolean | null;
}

const nodes: ChildNode[] = [];
const addresses: Addresses[] = [];
const dirs: string[] = [];

function call(index: number, method: string, path: string, body?: unknown) {
  return controlCall(addresses[index]!.controlPort, method, path, body);
}

async function leaderOf(index: number): Promise<LeaderInfo> {
  const answer = await call(index, 'GET', `/control/cluster/groups/${GROUP_ID}/leader`);
  expect(answer.status).toBe(200);
  return answer.body as LeaderInfo;
}

async function findLeaderIndex(timeoutMs = 60_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let seen = '';
  while (Date.now() < deadline) {
    const answers = await Promise.all(nodes.map((_, index) => leaderOf(index)));
    seen = answers.map((answer, at) => `node-${addresses[at]!.nodeId}:${answer.leaderId ?? 'null'}`).join(' ');
    for (const [index, answer] of answers.entries()) {
      if (answer.leaderId === `node-${addresses[index]!.nodeId}` && answer.partitioned !== true) return index;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no node named itself leader within ${timeoutMs} ms (${seen})`);
}

/** One write through a named leader, with the wall-clock interval it occupied. */
async function timedWrite(
  leader: number,
  key: string,
  value: string,
): Promise<{ index: number; startedAt: number; returnedAt: number }> {
  const startedAt = Date.now();
  const answer = await nodes[leader]!.propose(JSON.stringify({ op: 'put', key, value }), 20_000);
  if (!answer.ok) throw new Error(`the leader refused the write: ${answer.error}`);
  return { index: answer.index, startedAt, returnedAt: Date.now() };
}

/** One read from the engine of a named node, with the interval it occupied. */
async function timedRead(
  node: number,
  key: string,
): Promise<{ value: string | null; startedAt: number; returnedAt: number }> {
  const startedAt = Date.now();
  const answer = await nodes[node]!.request<{ key: string; value: string | null }>('read', { key }, 'read', 20_000);
  return { value: answer.value, startedAt, returnedAt: Date.now() };
}

beforeAll(async () => {
  const certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const specs: ManagerNodeSpec[] = [];
  for (let index = 0; index < NODE_COUNT; index += 1) {
    const dataDir = makeTempDir(`drills-${index + 1}`);
    dirs.push(dataDir);
    specs.push({
      id: index + 1,
      shardId: SHARD_ID,
      host: '127.0.0.1',
      port: ports[index]!,
      dataDir,
      cert: certs.nodes[index]!,
      peers: ports
        .map((port: number, other: number) => ({ id: other + 1, host: '127.0.0.1', port }))
        .filter((peer: { id: number }) => peer.id !== index + 1),
      tickMs: 50,
    });
  }

  for (const spec of specs) nodes.push(spawnManagerNode(spec));
  for (const [index, node] of nodes.entries()) {
    const ready = await node.waitForType('ready', 120_000);
    addresses[index] = ready.data as Addresses;
  }
  await findLeaderIndex(120_000);
}, 240_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
  for (const dir of dirs) removeTempDir(dir);
});

describe('the cluster drills, over a socket, on three processes', () => {
  it('AC-C42: the linearizability drill decides a history this cluster produced', async () => {
    const leader = await findLeaderIndex();
    const key = 'history-key';
    const write = await timedWrite(leader, key, 'v1');
    const read = await timedRead(leader, key);
    expect(read.value).toBe('v1');

    // The register model carries a write's value on the *call* and a read's value on
    // the *return*, because a write has nothing to answer and a read has nothing to
    // ask. A history that put the value on the write's return leaves the write set
    // empty and makes every read look fabricated — which is what the first version of
    // this case did, and the drill said so with `linearizable: false`.
    const history = [
      { type: 'call', clientId: 'writer', operation: 'write', key, time: write.startedAt, value: 'v1' },
      { type: 'return', clientId: 'writer', operation: 'write', key, time: write.returnedAt },
      { type: 'call', clientId: 'reader', operation: 'read', key, time: read.startedAt },
      { type: 'return', clientId: 'reader', operation: 'read', key, time: read.returnedAt, value: read.value },
    ];

    // A history no register could explain: the read returns a value that was never
    // written. Without it, a checker that accepts everything would pass this case
    // and the pass would mean nothing.
    const impossible = [
      { type: 'call', clientId: 'writer', operation: 'write', key, time: 0, value: 'v1' },
      { type: 'return', clientId: 'writer', operation: 'write', key, time: 1 },
      { type: 'call', clientId: 'reader', operation: 'read', key, time: 2 },
      { type: 'return', clientId: 'reader', operation: 'read', key, time: 3, value: 'never-written' },
    ];

    const answer = await call(leader, 'POST', '/control/cluster/verify/linearizability', {
      history,
      negative: impossible,
    });
    expect(answer.status).toBe(200);
    expect(answer.body.linearizable).toBe(true);
    expect(answer.body.detail).toBeNull();
    expect(answer.body.negativeCase.detected).toBe(true);
    expect(answer.body.negativeCase.detail).toContain('rejected');

    // A history the checker cannot read is a refusal about the request, not a
    // violation: `false` would accuse the cluster of a bug nobody observed.
    const unreadable = await call(leader, 'POST', '/control/cluster/verify/linearizability', {
      // A return with no call before it: the checker refuses to guess which
      // operation it belongs to. An unmatched *call* is a different shape — the
      // operation may still be in flight — and the register model accepts it.
      history: [{ type: 'return', clientId: 'writer', operation: 'write', key, time: 1 }],
    });
    expect(unreadable.status).toBe(200);
    expect(unreadable.body.linearizable).toBeNull();
    expect(unreadable.body.detail).toContain('not a sequence of paired operations');

    const malformed = await call(leader, 'POST', '/control/cluster/verify/linearizability', { history: 'nope' });
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('E_PROTOCOL');
  }, 120_000);

  it('AC-C43: the snapshot drill corrupts the envelope this engine wrote', async () => {
    const leader = await findLeaderIndex();
    // Ensure the engine has a state worth sealing, and that a boundary exists.
    await timedWrite(leader, 'snapshot-key', 'v1');
    const checkpoint = await call(leader, 'POST', '/control/cluster/checkpoint', { groupId: GROUP_ID });
    expect(checkpoint.status).toBe(200);

    const answer = await call(leader, 'POST', '/control/cluster/verify/snapshot');
    expect(answer.status).toBe(200);
    expect(answer.body.corruptRejected).toBe(true);
    expect(answer.body.version).toBeGreaterThan(0);
    // The bytes came from this process's replica, so the drill reached the payload
    // rather than a synthesized header; a synthesized envelope says so instead.
    expect(answer.body.detail).toContain('the payload');
    expect(answer.body.detail).not.toContain('a synthesized envelope');

    // The entity that must not have changed: the node still serves its log.
    const groups = await call(leader, 'GET', '/control/cluster/groups');
    expect(groups.status).toBe(200);
    expect((groups.body as Array<{ commitIndex: number }>)[0]!.commitIndex).toBeGreaterThan(0);
  }, 120_000);

  it('AC-C44: the burst drill measures overlap and one index per operation', async () => {
    const leader = await findLeaderIndex();
    const before = (await call(leader, 'GET', '/control/cluster/groups')).body as Array<{ commitIndex: number }>;

    const answer = await call(leader, 'POST', '/control/cluster/verify/burst', { operations: 20, concurrency: 8 });
    expect(answer.status).toBe(200);
    const report = answer.body as { failed: number; maxObservedInFlight: number; distinctIndices: number };

    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(20);
    // Observed, not restated: the seam answers the peak it saw, and it is bounded by
    // the concurrency the caller asked for.
    expect(report.maxObservedInFlight).toBeGreaterThanOrEqual(2);
    expect(report.maxObservedInFlight).toBeLessThanOrEqual(8);

    const after = (await call(leader, 'GET', '/control/cluster/groups')).body as Array<{ commitIndex: number }>;
    expect(after[0]!.commitIndex).toBeGreaterThanOrEqual(before[0]!.commitIndex + 20);
  }, 180_000);

  it('AC-C45: the persistence drill takes boundaries across a serial stream', async () => {
    const leader = await findLeaderIndex();
    const answer = await call(leader, 'POST', '/control/cluster/verify/persistence', { commits: 8, checkpoints: 2 });
    expect(answer.status).toBe(200);
    const report = answer.body as { perCommitCompleted: number; checkpointCompleted: number; elapsedMs: number };

    expect(report.perCommitCompleted).toBe(8);
    expect(report.checkpointCompleted).toBeGreaterThanOrEqual(1);
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0);

    // The cost is a per-commit measurement, so it must be a number a caller pays:
    // eight serial commits took at least one millisecond in total on any host.
    expect(report.elapsedMs).toBeGreaterThan(0);
  }, 180_000);
});
