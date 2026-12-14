/**
 * E2E — the bounded-stale read, on three processes, over mTLS.
 *
 * IT-287 supplies the fact a follower can prove about the leader's log and wires the
 * staleness policy to it. This suite is the measurement that the fact survives a real
 * socket: the follower is a separate OS process, the leader's messages reach it through
 * TLS 1.3 with mutual verification, and the read is executed by `better-sqlite3` over
 * state the apply loop built.
 *
 *   S60  a follower serves a read inside the bound, reports the numbers it was served
 *        at, and pays for no leader proof at all;
 *   S61  the same follower refuses the same read when the bound is tighter than its
 *        evidence — and still serves it when the bound is widened. Same node, same
 *        rows, two bounds, two outcomes: the bound is what decides, not a guess.
 *
 * S61 is the one that matters. A "stale read" that always answers is indistinguishable
 * from a wrong answer until the day it is wrong; the assertion that the *same* node can
 * answer at 60 s and refuse at 1 s is what turns the mode into a contract.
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
/** Four seconds, so a suite that has just lost two nodes is not fighting an election. */
const ELECTION_TICK = 40;
const KEY = 'quota:bounded-stale';

const dirs: string[] = [];
const nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;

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
    const dataDir = makeTempDir(`bounded-stale-${index + 1}`);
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
      // No lease on purpose: a bounded-stale read must not need one, and a suite that
      // configured one could not tell which mechanism answered it.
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

describe('S60 · a follower answers inside the bound, and says at which numbers', () => {
  it('serves the rows, reports the witness, and pays for no proof', async () => {
    const key = `${KEY}:s60`;
    const index = await writeEventually(key, 'bounded-visible');
    const leader = await findLeader(nodes);
    const follower = await followerAt(leader, index);

    const outcome = await follower.readBounded('SELECT value FROM kv WHERE key = ?', 5_000, [key]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.rows).toHaveLength(1);
    expect((outcome.rows[0] as { value: string }).value).toBe('bounded-visible');
    // The proof is the follower's own, so no barrier was asked for: this is the whole
    // cost argument for the mode, and a suite that let a barrier count of one pass would
    // be measuring the leader-read path by accident.
    expect(outcome.barrierCalls).toBe(0);
    expect(outcome.isLeader).toBe(false);

    const witness = outcome.witness;
    expect(witness.mode).toBe('bounded_stale');
    // The read is complete at least as far as the row it just answered with, which is
    // the follower's own applied state rather than a number the harness supplied.
    expect(witness.closedIndex).toBeGreaterThanOrEqual(index);
    expect(witness.requiredTs).toBe(witness.nowMs - 5_000);
    expect(witness.closedTs).toBeGreaterThanOrEqual(witness.requiredTs);
    // Staleness is measured, not assumed: it can never be below the margin, because the
    // margin is what the proof already gives away.
    expect(witness.marginMs).toBeGreaterThan(0);
    expect(witness.stalenessMs).toBe(witness.nowMs - witness.closedTs);
    expect(witness.stalenessMs).toBeGreaterThanOrEqual(witness.marginMs);
  }, 120_000);

  it('answers from the leader with zero staleness, because its own state is current', async () => {
    const key = `${KEY}:s60-leader`;
    await writeEventually(key, 'leader-visible');
    const leader = await findLeader(nodes);

    const outcome = await leader.readBounded('SELECT value FROM kv WHERE key = ?', 1, [key]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect((outcome.rows[0] as { value: string }).value).toBe('leader-visible');
    // A bound of one millisecond is honoured on the leader: there is nothing to be stale
    // about once the apply has caught up, so the mode costs an apply wait and no margin.
    expect(outcome.witness.stalenessMs).toBe(0);
    expect(outcome.witness.marginMs).toBe(0);
    expect(outcome.isLeader).toBe(true);
  }, 120_000);
});

describe('S61 · the bound is enforced, not decorative', () => {
  it('refuses the same rows at a tighter bound once the leader has gone', async () => {
    const key = `${KEY}:s61`;
    const index = await writeEventually(key, 'still-here');
    const leader = await findLeader(nodes);
    const follower = await followerAt(leader, index);

    // Before anything is cut: the follower is inside a one-second bound.
    const fresh = await follower.readBounded('SELECT value FROM kv WHERE key = ?', 1_000, [key]);
    expect(fresh.ok).toBe(true);

    // Cut the leader and the third node: the survivor can still read its own state, but
    // nothing is going to tell it anything new, which is the condition the bound exists
    // for. Two nodes are stopped so no election can produce a new leader inside the
    // window this case waits in.
    for (const node of nodes) {
      if (node === follower) continue;
      await node.terminate();
    }

    // The tracker ages past the bound while the node is otherwise healthy.
    const refusal = await waitUntil(
      async () => {
        const outcome = await follower.readBounded('SELECT value FROM kv WHERE key = ?', 1_000, [key]);
        return outcome.ok ? undefined : outcome;
      },
      20_000,
      'the one-second bound to be exceeded',
      250,
    );

    expect(refusal.code).toBe('E_STALE_READ_REFUSED');
    expect(refusal.reason).toBe('E_STALE_BOUND_EXCEEDED');
    // Both numbers, so an operator can see what to change rather than only that
    // something is old.
    expect(refusal.message).toMatch(/closedTs=\d+ below requiredTs=\d+/);
    // The refusal carries the same numbers as data: a caller across a process
    // boundary can branch on them without parsing the sentence (IT-313).
    expect(refusal.witness).not.toBeNull();
    const numbers = refusal.witness!;
    expect(numbers.closedTs).toBeTypeOf('number');
    expect(numbers.requiredTs).toBeTypeOf('number');
    expect(numbers.nowMs).toBeTypeOf('number');
    expect(numbers.requiredTs).toBe(numbers.nowMs! - 1_000);
    expect(numbers.closedTs!).toBeLessThan(numbers.requiredTs!);
    expect(numbers.nowMs! - numbers.closedTs!).toBeGreaterThan(1_000);
    expect('clockSkewMs' in numbers).toBe(false);

    // A caller that states its clock gets its skew back in the refusal too, signed
    // against the node's instant that judged the proof.
    const callerNow = Date.now() - 5_000;
    const skewed = await follower.readBounded('SELECT value FROM kv WHERE key = ?', 1_000, [key], 20_000, callerNow);
    expect(skewed.ok).toBe(false);
    if (skewed.ok) return;
    expect(skewed.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(skewed.witness?.clockSkewMs).toBe(callerNow - skewed.witness!.nowMs!);
    expect(skewed.witness?.clockSkewMs).toBeLessThan(-4_000);

    // And the same node, the same rows, a bound it can meet: it answers. The refusal was
    // about the promise, not about the ability to read.
    const widened = await follower.readBounded('SELECT value FROM kv WHERE key = ?', 60_000, [key]);
    expect(widened.ok).toBe(true);
    if (!widened.ok) return;
    expect((widened.rows[0] as { value: string }).value).toBe('still-here');
    // Nobody has spoken to this node for longer than a second, and the witness says so.
    expect(widened.witness.stalenessMs).toBeGreaterThan(1_000);
  }, 180_000);
});
