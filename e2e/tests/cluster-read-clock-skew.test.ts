/**
 * E2E — the bound the SQL read path judges, in real processes.
 *
 * What this suite adds
 * --------------------
 * `cluster-edge-clock-skew` measured the frame's `verdict` and found a caller's clock
 * being used to derive the bound (issue #12, IT-304). Issue #13 measured the same
 * arithmetic one layer below, on the path a SQL client actually takes: `proposeRead()`
 * with `mode: 'bounded_stale'` forwarded the caller's `nowMs` to
 * `RaftGroup.readBoundedStale()`, which used it as *the* clock — for the required
 * instant, for the witness's `nowMs`, and for the age it reported. A caller five seconds
 * behind was served a three-second-old proof under a five-hundred-millisecond bound, and
 * its witness said `stalenessMs: 0` while carrying a `closedTs` after its own `nowMs`.
 *
 * Shape of the measurement
 * ------------------------
 * Three OS processes, each a `RaftGroupManager` over mTLS with a SQLite replica behind
 * it. A write goes through the leader; the leader and one follower are then killed, which
 * leaves one survivor holding a proof it can never refresh. Every read below crosses a
 * real IPC hop into that process and is executed by `better-sqlite3` over the state its
 * apply loop built. The proof is the survivor's own `ClosedTimestampTracker`, fed by the
 * leader's heartbeats before it died; the caller's clock is stated by this suite and is
 * five seconds off in either direction.
 *
 *   client (nowMs) ──IPC──▶ manager.proposeRead ──▶ group.readBoundedStale ──▶ barrier
 *                                                                              │
 *                                                        group's monotonic clock ┘
 *
 * Acceptance criteria:
 *   AC-C85  a caller behind the node is refused the bound the deployment chose
 *   AC-C86  a caller ahead of the node is served, and told how old the answer is
 *   AC-C87  one proof, one bound, three caller clocks: one verdict and one required
 *           instant, with each caller's skew named
 *   AC-C88  the witness states this node's clock, never the caller's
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
/** Long enough that a suite that has just lost two nodes is not fighting an election. */
const ELECTION_TICK = 40;
const KEY = 'quota:read-clock-skew';
const SQL = 'SELECT value FROM kv WHERE key = ?';
/** How far off this client claims to be, in each direction. */
const SKEW_MS = 5_000;
/** A bound nothing about this cluster can meet once its leader is gone. */
const IMPOSSIBLE_BOUND_MS = 500;
/** A bound the aged proof is comfortably inside. */
const WIDE_BOUND_MS = 20_000;
/** The proof must be at least this old before the refusal is unambiguous. */
const AGED_MS = 3_500;

const dirs: string[] = [];
const nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;

async function findLeader(active: ChildNode[], timeoutMs = 90_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of active) {
        if (node.exited) continue;
        if ((await node.request<{ isLeader: boolean }>('leader', {}, 'leader', 10_000)).isLeader) return node;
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
    const dataDir = makeTempDir(`read-clock-skew-${index + 1}`);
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
      // The SQL replica is what makes `proposeRead()` ask the read path at all: every
      // other replica installs an engine hook, and the SQL branch refuses by design.
      replica: 'sql',
      // No lease: a bounded-stale read must not need one, and a suite that configured
      // one could not tell which mechanism answered it.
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

describe('AC-C85..C88 — the read path judges the bound on the node’s clock', () => {
  let survivor: ChildNode;
  /** The survivor's own instant, as the first wide read reported it. */
  let nodeNow: number;

  it('leaves one survivor holding a proof that ages, and reads it', async () => {
    const key = KEY;
    const index = await writeEventually(key, 'clock-independent');
    const leader = await findLeader(nodes);
    const follower = await followerAt(leader, index);

    // Cut the leader and the third node: the survivor can still read its own state, but
    // nothing will tell it anything new, which is the condition a bound exists for. Two
    // nodes are stopped so no election can produce a new leader inside this suite.
    for (const node of nodes) {
      if (node === follower) continue;
      await node.terminate();
    }
    survivor = follower;

    // The witness is the only clock this suite is allowed to believe: it is the node's,
    // by the contract these cases exist to hold it to.
    const wide = await waitUntil(
      async () => {
        const outcome = await survivor.readBounded(SQL, WIDE_BOUND_MS, [key]);
        if (!outcome.ok) return undefined;
        return outcome.witness.stalenessMs > AGED_MS ? outcome : undefined;
      },
      45_000,
      `the survivor's proof to age past ${AGED_MS} ms`,
      250,
    );

    expect((wide.rows[0] as { value: string }).value).toBe('clock-independent');
    // No barrier was asked for: the mode buys freshness with a proof, not with a round of
    // contact, and a suite that let a barrier count of one pass would be measuring the
    // leader read path by accident.
    expect(wide.barrierCalls).toBe(0);
    expect(wide.isLeader).toBe(false);
    nodeNow = wide.witness.nowMs;
  }, 180_000);

  it('AC-C85 · refuses a caller five seconds behind the bound the deployment chose', async () => {
    // Before IT-308 this read was served: `requiredTs` was derived as
    // (nodeNow − 5 000) − 500, which an answer several seconds old satisfies.
    const outcome = await survivor.readBounded(SQL, IMPOSSIBLE_BOUND_MS, [KEY], 20_000, nodeNow - SKEW_MS);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('E_STALE_READ_REFUSED');
    expect(outcome.reason).toBe('E_STALE_BOUND_EXCEEDED');
    // The refusal names the clock it was judged on, so a caller can tell "your bound is
    // too tight" from "your clock is wrong" without guessing which one to change.
    expect(outcome.message).toMatch(/from nodeNow=\d+/);
    expect(outcome.message).toMatch(/closedTs=\d+ below requiredTs=\d+/);
  }, 60_000);

  it('AC-C86 · serves a caller five seconds ahead, and says how old the answer is', async () => {
    const stated = nodeNow + SKEW_MS;
    // Before IT-308 this read was refused for the same proof the case above served: the
    // bound was converted with the caller's clock, so the promise changed per client.
    const outcome = await survivor.readBounded(SQL, WIDE_BOUND_MS, [KEY], 20_000, stated);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect((outcome.rows[0] as { value: string }).value).toBe('clock-independent');
    // The number the caller is buying is in the reply, measured on the node's clock.
    expect(outcome.witness.stalenessMs).toBe(outcome.witness.nowMs - outcome.witness.closedTs);
    expect(outcome.witness.stalenessMs).toBeGreaterThanOrEqual(AGED_MS);
    expect(outcome.witness.requiredTs).toBe(outcome.witness.nowMs - WIDE_BOUND_MS);
    // The skew is the difference between two clocks, so it is `stated − nowMs` exactly;
    // a range would let a per-call clock shift back in without any case noticing.
    const skew = outcome.witness.clockSkewMs;
    expect(skew).toBe(stated - outcome.witness.nowMs);
    // A range, because the two clocks were read milliseconds apart: the exact identity
    // above is the contract, and this is the direction it has to be off in.
    expect(Math.abs((skew ?? 0) - SKEW_MS)).toBeLessThan(1_000);
  }, 60_000);

  it('AC-C87 · three callers, three clocks, one bound: one verdict and one required instant', async () => {
    const callers: ReadonlyArray<[string, number | undefined]> = [
      ['behind', nodeNow - SKEW_MS],
      ['in step', undefined],
      ['ahead', nodeNow + SKEW_MS],
    ];

    const answers = [];
    for (const [label, callerNowMs] of callers) {
      const outcome = await survivor.readBounded(SQL, WIDE_BOUND_MS, [KEY], 20_000, callerNowMs);
      expect(outcome.ok, label).toBe(true);
      if (!outcome.ok) return;
      answers.push({ label, stated: callerNowMs, witness: outcome.witness });
    }

    // The proof did not move between the three reads, so neither may the numbers the
    // verdict was reached on: the same closed instant, the same offset from the bound.
    const closedTs = answers.map((answer) => answer.witness.closedTs);
    expect(new Set(closedTs).size).toBe(1);
    for (const answer of answers) {
      expect(answer.witness.requiredTs, answer.label).toBe(answer.witness.nowMs - WIDE_BOUND_MS);
      if (answer.stated === undefined) continue;
      // Each caller is told its own drift, exactly: the node's clock moved between the
      // calls, and the reported difference moved with it rather than with the caller.
      expect(answer.witness.clockSkewMs, answer.label).toBe(answer.stated - answer.witness.nowMs);
      expect(Math.abs(answer.witness.clockSkewMs ?? 0), answer.label).toBeGreaterThan(SKEW_MS - 1_000);
    }
    // And the one caller that stated nothing is reported as having stated nothing.
    expect('clockSkewMs' in answers[1]!.witness).toBe(false);
  }, 90_000);

  it('AC-C88 · states this node’s clock in the witness, never the caller’s instant', async () => {
    const stated = nodeNow - SKEW_MS;
    const outcome = await survivor.readBounded(SQL, WIDE_BOUND_MS, [KEY], 20_000, stated);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    // Same host, so the node's clock and this process's agree to well within a second;
    // the stated instant is five seconds away from both, and must not appear anywhere in
    // the witness as "now".
    expect(Math.abs(outcome.witness.nowMs - Date.now())).toBeLessThan(3_000);
    expect(outcome.witness.clockSkewMs).toBe(stated - outcome.witness.nowMs);
    expect(Math.abs(outcome.witness.clockSkewMs ?? 0)).toBeGreaterThan(SKEW_MS - 1_000);
    // The self-contradiction the issue reported: `closedTs` after `nowMs`, with the age
    // clamped to zero. A witness whose two numbers can be checked against each other is
    // the whole reason the number is published.
    expect(outcome.witness.closedTs).toBeLessThanOrEqual(outcome.witness.nowMs);
    expect(outcome.witness.stalenessMs).toBe(outcome.witness.nowMs - outcome.witness.closedTs);
  }, 60_000);
});
