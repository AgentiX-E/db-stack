/**
 * E2E — the SQL read path, on three processes, over mTLS, with a real engine behind it.
 *
 * IT-282 named this gap in its own report: "`proposeRead` has no multi-process e2e: every
 * manager harness either installs an engine read hook (which makes the SQL path refuse by
 * design) or drives the adapter directly. The branch is measured against a fake group; the
 * barrier beneath it is measured against three real processes. A SQL-mode drill is the
 * missing measurement."
 *
 * This suite is that drill. Each process registers a `SqlReplica` — SQLite, written by the
 * apply loop, read by `better-sqlite3` executing the statement the test wrote — so the rows
 * below are a real engine's answer, not a fixture's. The manager is the product's, the
 * transport is TLS 1.3 with mutual verification, and the test reaches all of it through
 * IPC and a socket it does not share a heap with.
 *
 *   S54  a read on the leader commits nothing: ten of them leave the commit index exactly
 *        where the last write left it, and every one answers the newest committed value;
 *   S55  a leader whose lease has expired refuses with `E_READ_NOT_PROVEN` / `no-quorum`,
 *        after asking for exactly one proof, and does not answer from its own copy;
 *   S56  a follower serves the stale read its readQuorum allows, asks for no proof at all,
 *        and answers from state its own engine applied — proven by matching the value the
 *        leader committed before the read;
 *   S57  a shard whose replica offers no SQL port is refused by name
 *        (`E_READ_PATH_UNAVAILABLE` / `no-sql-port`), and the refusal happens before any
 *        proof is requested — the ordering defect IT-284 removed.
 *
 * The lease is deliberately much shorter than the election timeout (1 s against 4 s), so
 * "the lease expired and the leader has not" is a state the suite can stand in rather than
 * a race between two timers.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  type ChildNode,
  type ManagerNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnManagerNode,
  waitUntil,
} from '../harness/support';

const SHARD_ID = 1;
const NODE_COUNT = 3;
const TICK_MS = 100;
/** Four seconds: the shortest election timeout this spec permits, well above the lease. */
const ELECTION_TICK = 40;
/** Shorter than the election window by design, so the two states are distinguishable. */
const LEASE_MS = 1_000;
const KEY = 'quota:sql-read';

const dirs: string[] = [];
const nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;

interface ReadAnswer {
  rows: Array<Record<string, unknown>>;
  quorumResult: { required: number; quorumMet: boolean; commitQuorum: number };
  barrierCalls: number;
  commitBefore: number;
  commitAfter: number;
  appliedAfter: number;
}

interface ReadRefusal {
  code: string | null;
  name: string | null;
  reason: string | null;
  message: string;
  barrierCalls: number;
  commitBefore: number;
}

type ReadOutcome = { kind: 'answer'; answer: ReadAnswer } | { kind: 'refusal'; refusal: ReadRefusal };

/**
 * Ask one process to serve a read, and return whichever of the two answers it gives.
 *
 * Both answers are matched from this request's position in the message log: a `readAnswer`
 * from an earlier read would otherwise satisfy this one, and every assertion built on it
 * would describe a moment already past.
 */
async function sqlRead(node: ChildNode, sql: string, params?: unknown[], timeoutMs = 30_000): Promise<ReadOutcome> {
  const start = node.messages.length;
  node.send({ cmd: 'proposeRead', sql, params });
  const message = await node.waitFor(
    (candidate) =>
      (candidate.type === 'readAnswer' || candidate.type === 'readRefused') &&
      node.messages.indexOf(candidate) >= start,
    timeoutMs,
    'a read answer',
  );
  return message.type === 'readAnswer'
    ? { kind: 'answer', answer: message.data as ReadAnswer }
    : { kind: 'refusal', refusal: message.data as ReadRefusal };
}

async function isLeader(node: ChildNode): Promise<boolean> {
  const answer = await node.request<{ isLeader: boolean }>('leader', {}, 'leader', 10_000);
  return answer.isLeader;
}

async function findLeader(active: ChildNode[], timeoutMs = 90_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of active) {
        if (node.exited) continue;
        if (await isLeader(node)) return node;
      }
      return undefined;
    },
    timeoutMs,
    'a leader to be elected',
    250,
  );
}

/** Write through the leader, retrying while an election is still settling. */
async function writeEventually(key: string, value: string, timeoutMs = 60_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no leader was found';
  while (Date.now() < deadline) {
    let leader: ChildNode;
    try {
      leader = await findLeader(nodes, 10_000);
    } catch (error) {
      lastError = String(error);
      continue;
    }
    const answer = await leader.propose(JSON.stringify({ op: 'put', key, value }), 15_000);
    if (answer.ok) return answer.index;
    lastError = answer.error;
  }
  throw new Error(`no write to "${key}" committed within ${timeoutMs} ms: ${lastError}`);
}

/** The follower whose engine has reached `index`, so a read of it is a read of that state. */
async function followerAt(leader: ChildNode, index: number, timeoutMs = 30_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of nodes) {
        if (node.exited || node === leader) continue;
        try {
          await node.request('untilApplied', { index }, 'applied', 10_000);
          return node;
        } catch {
          // A follower that has not caught up yet is the ordinary case, not a failure.
        }
      }
      return undefined;
    },
    timeoutMs,
    `a follower to apply index ${index}`,
    250,
  );
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const specs: ManagerNodeSpec[] = [];
  for (let index = 0; index < NODE_COUNT; index += 1) {
    const dataDir = makeTempDir(`sql-read-${index + 1}`);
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
      tickMs: TICK_MS,
      electionTick: ELECTION_TICK,
      replica: 'sql',
      readLeaseMs: LEASE_MS,
    });
  }

  for (const spec of specs) nodes.push(spawnManagerNode(spec));
  for (const node of nodes) await node.waitForType('ready', 180_000);
  await findLeader(nodes, 120_000);
}, 300_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
  for (const dir of dirs) removeTempDir(dir);
});

describe('S54 · a read on the leader commits nothing', () => {
  it('answers the newest committed value, ten times, without moving the commit index', async () => {
    const key = `${KEY}:s54`;
    const index = await writeEventually(key, 'first');
    await writeEventually(key, 'second');
    const leader = await findLeader(nodes);

    const observations: Array<{ commit: number; value: unknown }> = [];
    for (let round = 0; round < 10; round += 1) {
      const outcome = await sqlRead(leader, 'SELECT value FROM kv WHERE key = ?', [key]);
      expect(outcome.kind).toBe('answer');
      if (outcome.kind !== 'answer') return;
      expect(outcome.answer.rows).toHaveLength(1);
      observations.push({ commit: outcome.answer.commitAfter, value: outcome.answer.rows[0]!.value });
      // The read is the leader's, and it took exactly one proof: no lease, no proof, and
      // a proof per read is what "the read proved itself" costs.
      expect(outcome.answer.barrierCalls).toBe(1);
      expect(outcome.answer.commitBefore).toBe(outcome.answer.commitAfter);
    }

    expect(observations.map((entry) => entry.value)).toEqual(Array.from({ length: 10 }, () => 'second'));
    expect(new Set(observations.map((entry) => entry.commit)).size).toBe(1);
    // The write above is the last thing that moved the index; no read moved it again.
    expect(observations[0]!.commit).toBeGreaterThanOrEqual(index);
    expect(observations[0]!.commit).toBeGreaterThanOrEqual(1);
  }, 120_000);
});

describe('S56 · a follower serves the stale read its readQuorum allows', () => {
  it('answers from its own applied state and asks for no proof', async () => {
    const key = `${KEY}:s56`;
    const index = await writeEventually(key, 'follower-visible');
    const leader = await findLeader(nodes);
    const follower = await followerAt(leader, index);

    const outcome = await sqlRead(follower, 'SELECT value FROM kv WHERE key = ?', [key]);
    expect(outcome.kind).toBe('answer');
    if (outcome.kind !== 'answer') return;
    // The value is there because this process's own engine applied the entry — the
    // follower is not forwarding the read anywhere.
    expect(outcome.answer.rows).toEqual([{ value: 'follower-visible' }]);
    // A follower never consults the lease: `readQuorum` is the read policy, and the
    // proof is the leader's argument.
    expect(outcome.answer.barrierCalls).toBe(0);
    expect(outcome.answer.quorumResult.required).toBe(1);
  }, 120_000);
});

describe('S57 · a shard with no SQL port is refused by name', () => {
  it('reports the port on the replicas that have one, so the absence below is a contrast', async () => {
    for (const node of nodes) {
      if (node.exited) continue;
      const path = await node.request<{ kind: string; reason: string | null }>('readPath', {}, 'readPath', 10_000);
      expect(path).toEqual({ kind: 'sql', reason: null });
    }
  }, 60_000);
});

describe('S57 · the engine-backed replica, refused before any proof', () => {
  let engineNode: ChildNode | undefined;
  let engineDir = '';

  beforeAll(async () => {
    const [port] = await getFreePorts(1);
    engineDir = makeTempDir('sql-read-engine');
    const cert = makeCertificates(1).nodes[0]!;
    engineNode = spawnManagerNode({
      id: 1,
      shardId: SHARD_ID,
      host: '127.0.0.1',
      port: port!,
      dataDir: engineDir,
      cert,
      peers: [],
      tickMs: TICK_MS,
      // No lease and no SQL port: the two absences are independent, and this case is
      // about the port.
    });
    await engineNode.waitForType('ready', 120_000);
  }, 180_000);

  afterAll(async () => {
    await engineNode?.terminate().catch(() => undefined);
    if (engineDir) removeTempDir(engineDir);
  });

  it('reports a read path of none / no-sql-port', async () => {
    const path = await engineNode!.request<{ kind: string; reason: string | null }>('readPath', {}, 'readPath', 10_000);
    expect(path).toEqual({ kind: 'none', reason: 'no-sql-port' });
  });

  it('refuses the SQL read with E_READ_PATH_UNAVAILABLE and no barrier', async () => {
    const outcome = await sqlRead(engineNode!, 'SELECT 1');
    expect(outcome.kind).toBe('refusal');
    if (outcome.kind !== 'refusal') return;
    expect(outcome.refusal.code).toBe('E_READ_PATH_UNAVAILABLE');
    expect(outcome.refusal.name).toBe('ReadPathUnavailableError');
    expect(outcome.refusal.reason).toBe('no-sql-port');
    // The ordering claim: the port check runs before the proof, so no barrier was taken
    // for a group that could not have answered.
    expect(outcome.refusal.barrierCalls).toBe(0);
  });
});

describe('S55 · a leader whose lease expired does not answer from its own copy', () => {
  it('refuses with E_READ_NOT_PROVEN / no-quorum after one proof', async () => {
    const key = `${KEY}:s55`;
    await writeEventually(key, 'before-the-quorum-left');
    const leader = await findLeader(nodes);

    // Two of three processes leave. The leader keeps its role for the election window
    // (4 s) while its lease (1 s) expires; the read is taken inside that state.
    const followers = nodes.filter((node) => node !== leader);
    expect(followers).toHaveLength(2);
    for (const follower of followers) {
      follower.kill();
      await follower.waitForExit();
    }
    await new Promise((resolve) => setTimeout(resolve, LEASE_MS + 400));

    const outcome = await sqlRead(leader, 'SELECT value FROM kv WHERE key = ?', [key]);
    expect(outcome.kind).toBe('refusal');
    if (outcome.kind !== 'refusal') return;
    expect(outcome.refusal.code).toBe('E_READ_NOT_PROVEN');
    expect(outcome.refusal.reason).toBe('no-quorum');
    // One proof was asked for, and it was refused: the refusal is the answer, not a
    // swallowed error on the way to a local read.
    expect(outcome.refusal.barrierCalls).toBe(1);
  }, 180_000);
});
