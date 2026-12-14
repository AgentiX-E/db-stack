/**
 * IT-308 — a duration is judged on one clock.
 *
 * IT-304 moved a `bounded_stale` bound onto the node's clock at the frame: the opinion a
 * caller states about its own clock travels no further than the witness. The same
 * arithmetic still ran one layer below, where the SQL read path took `nowMs` from its
 * caller and used it as *the* clock — the one the required instant was derived from, the
 * one the witness reported, and the one the age was measured against.
 *
 * Measured on `96aa176` with three real processes: a caller five seconds behind the node
 * was served a three-second-old proof under a five-hundred-millisecond bound, and its
 * witness said `stalenessMs: 0` while carrying a `closedTs` two seconds *after* its own
 * `nowMs`. A caller five seconds ahead was refused a five-second bound for that same
 * proof. One policy, two callers, two contradictory answers, nothing in either answer
 * saying which clock had been asked.
 *
 * The rule these cases hold the API to: a bound is `nodeNow - maxStaleMs`, where
 * `nodeNow` is the clock that stamped the proof. A caller's instant is evidence about the
 * caller, so it is reported as `clockSkewMs` and is never an input to the arithmetic.
 * `IT-308.3` is the property that makes the rule observable: the same proof and the same
 * bound must produce the same verdict for every stated caller clock.
 *
 * Real objects throughout: a real `RaftGroup`, a real `RaftAdapter` whose tracker is fed
 * the leader's own heartbeat shape, and a replica that is a map with a SQL port.
 */

import { describe, expect, it } from 'vitest';

import { RaftGroup } from '../../consensus/core/RaftGroup';
import { BoundedStaleReadError } from '../../consensus/core/ClosedTimestamp';
import type { ApplyEntry, IShardReplica } from '../../interfaces/IShardReplica';

const CONFIG = {
  id: 1,
  peers: [1, 2, 3],
  electionTick: 10,
  heartbeatTick: 2,
  tickIntervalMs: 40,
  snapshotInterval: 100,
  maxLogEntries: 0,
} as never;

const OUTBOX = { append: async () => undefined } as never;

/** The instant this node believes it is, for every case that is about arithmetic. */
const NODE_NOW = 100_000;
/** 2 × heartbeatTick × tickIntervalMs: the margin the proof already gives away. */
const MARGIN_MS = 160;

class MapReplica implements IShardReplica {
  applied = 0;
  rows: unknown[] = [];
  readonly queries: string[] = [];

  async apply(_entry: ApplyEntry): Promise<void> {
    this.applied++;
  }
  async getAppliedIndex(): Promise<number> {
    return this.applied;
  }
  lastAppliedIndex(): number {
    return this.applied;
  }
  shardId(): number {
    return 0;
  }
  async snapshot(): Promise<Buffer> {
    return Buffer.alloc(0);
  }
  async restore(): Promise<void> {
    return undefined;
  }
  async dataSize(): Promise<number> {
    return 0;
  }
  async sqlQuery(sql: string): Promise<unknown[]> {
    this.queries.push(sql);
    return this.rows;
  }
}

/**
 * A group whose clock is an ordinary variable.
 *
 * Injected at construction rather than passed per call: the clock a node judges on is a
 * property of the node, which is exactly what the defect was — a per-call clock that
 * arrived from outside the process.
 */
function group(replica: MapReplica, nowMs = NODE_NOW): RaftGroup {
  return new RaftGroup(0, CONFIG, replica, OUTBOX, undefined, undefined, undefined, undefined, {
    clock: { now: () => nowMs },
  });
}

/** A follower that heard from the leader once, at `at`, and never again. */
function follower(replica: MapReplica, at: number): RaftGroup {
  const raft = group(replica);
  raft.getRaftAdapter().observeRaftMessage({ msgType: 8, from: '2', to: '1', term: '3', commit: '7' }, at);
  replica.applied = 7;
  return raft;
}

/** The proof a follower holds when the leader spoke three seconds before `NODE_NOW`. */
const PROOF_AT = NODE_NOW - 3_000;
const PROOF_TS = PROOF_AT - MARGIN_MS;

describe('IT-308.1–.2 — the two rows the issue measured, answered the other way round', () => {
  it('.1 a caller five seconds behind is refused the bound the deployment chose', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);

    // The old code derived `requiredTs` from this instant: 95 000 − 500 = 94 500, which
    // the three-second-old proof (96 840) satisfies. The caller then held a 3 000 ms-old
    // answer under a 500 ms promise.
    const refusal = (await raft
      .readBoundedStale('SELECT 1', undefined, { maxStaleMs: 500, callerNowMs: NODE_NOW - 5_000 })
      .catch((error: unknown) => error)) as BoundedStaleReadError;

    expect(refusal).toBeInstanceOf(BoundedStaleReadError);
    expect(refusal.reason).toBe('E_STALE_BOUND_EXCEEDED');
    // The decisive numbers, and the clock they were derived from: a refusal that named
    // only the bound would leave an operator guessing whose clock it was judged on.
    expect(refusal.detail).toContain(`closedTs=${PROOF_TS} below requiredTs=${NODE_NOW - 500}`);
    expect(refusal.detail).toContain(`from nodeNow=${NODE_NOW}`);
    // Nothing was read: a refusal is not a read that happens to be reported as refused.
    expect(replica.queries).toEqual([]);
  });

  it('.2 a caller five seconds ahead is served the bound it can actually meet', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);
    replica.rows = [{ value: 'served' }];

    // The old code derived `requiredTs` as 110 000 − 5 000 = 105 000 and refused a proof
    // stamped 96 840, although the proof was three seconds old and the caller had asked
    // for five. The node was punished for the caller's clock.
    const { rows, witness } = await raft.readBoundedStale('SELECT 1', undefined, {
      maxStaleMs: 5_000,
      callerNowMs: NODE_NOW + 5_000,
    });

    expect(rows).toEqual([{ value: 'served' }]);
    expect(witness.nowMs).toBe(NODE_NOW);
    expect(witness.requiredTs).toBe(NODE_NOW - 5_000);
    expect(witness.closedTs).toBe(PROOF_TS);
    expect(witness.stalenessMs).toBe(NODE_NOW - PROOF_TS);
    // The caller's instant is not lost: it is reported as the difference it is, which is
    // the number that lets a client correct its own clock instead of buying freshness.
    expect(witness.clockSkewMs).toBe(5_000);
    expect(replica.queries).toEqual(['SELECT 1']);
  });
});

describe('IT-308.3 — one proof, one bound, one verdict, whatever clock the caller states', () => {
  const clocks: ReadonlyArray<[string, number | undefined]> = [
    ['no clock', undefined],
    ['five seconds behind', NODE_NOW - 5_000],
    ['in step', NODE_NOW],
    ['five seconds ahead', NODE_NOW + 5_000],
  ];

  it('.3a a bound the proof meets is met for every stated clock', async () => {
    const verdicts = [];
    for (const [label, callerNowMs] of clocks) {
      const replica = new MapReplica();
      const raft = follower(replica, PROOF_AT);
      replica.rows = [{ value: label }];
      const { witness } = await raft.readBoundedStale('SELECT 1', undefined, {
        maxStaleMs: 5_000,
        ...(callerNowMs === undefined ? {} : { callerNowMs }),
      });
      verdicts.push({ label, nowMs: witness.nowMs, requiredTs: witness.requiredTs, closedTs: witness.closedTs });
    }
    // Every number the decision was made on is identical; only the reported skew differs.
    expect(verdicts.map((verdict) => verdict.nowMs)).toEqual(clocks.map(() => NODE_NOW));
    expect(verdicts.map((verdict) => verdict.requiredTs)).toEqual(clocks.map(() => NODE_NOW - 5_000));
    expect(verdicts.map((verdict) => verdict.closedTs)).toEqual(clocks.map(() => PROOF_TS));
  });

  it('.3b a bound the proof misses is missed for every stated clock', async () => {
    for (const [label, callerNowMs] of clocks) {
      const replica = new MapReplica();
      const raft = follower(replica, PROOF_AT);
      const refusal = (await raft
        .readBoundedStale('SELECT 1', undefined, {
          maxStaleMs: 500,
          ...(callerNowMs === undefined ? {} : { callerNowMs }),
        })
        .catch((error: unknown) => error)) as BoundedStaleReadError;
      // The label is in the assertion so a failure names which caller was judged
      // differently rather than only that one of four was.
      expect(refusal, label).toBeInstanceOf(BoundedStaleReadError);
      expect(refusal.reason, label).toBe('E_STALE_BOUND_EXCEEDED');
      expect(refusal.detail, label).toContain(`requiredTs=${NODE_NOW - 500}`);
    }
  });
});

describe('IT-308.4–.6 — the witness is an account of this node, not of its caller', () => {
  it('.4 never reports a proof newer than its own clock', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);
    replica.rows = [];

    const { witness } = await raft.readBoundedStale('SELECT 1', undefined, {
      maxStaleMs: 5_000,
      callerNowMs: NODE_NOW - 5_000,
    });

    // The shape the issue reported: `closedTs` 2 000 ms *after* `nowMs`, with
    // `stalenessMs: 0` — a witness that contradicted itself and clamped the evidence
    // away. Two numbers in one record can be checked against each other, and are here.
    expect(witness.closedTs).toBeLessThanOrEqual(witness.nowMs);
    expect(witness.stalenessMs).toBe(witness.nowMs - witness.closedTs);
    expect(witness.stalenessMs).toBeGreaterThanOrEqual(MARGIN_MS);
  });

  it('.5 reports no skew when the caller stated no clock', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);

    const { witness } = await raft.readBoundedStale('SELECT 1', undefined, { maxStaleMs: 5_000 });

    // Absent rather than zero: "the caller said nothing" and "the caller is in step" are
    // different facts, and a consumer that cannot tell them apart cannot tell which one
    // it is acting on.
    expect('clockSkewMs' in witness).toBe(false);
    expect(witness.nowMs).toBe(NODE_NOW);
  });

  it('.6 reports the skew with its sign', async () => {
    const behind = await follower(new MapReplica(), PROOF_AT).readBoundedStale('SELECT 1', undefined, {
      maxStaleMs: 5_000,
      callerNowMs: NODE_NOW - 1_500,
    });
    const ahead = await follower(new MapReplica(), PROOF_AT).readBoundedStale('SELECT 1', undefined, {
      maxStaleMs: 5_000,
      callerNowMs: NODE_NOW + 2_500,
    });
    // Sign preserved: a caller that is behind and one that is ahead need opposite
    // corrections, and an absolute difference would hide which one it is.
    expect(behind.witness.clockSkewMs).toBe(-1_500);
    expect(ahead.witness.clockSkewMs).toBe(2_500);
  });
});

describe('IT-308.7–.9 — the clock is not a substitute for the promise', () => {
  it('.7 still refuses a bounded read that states no bound, clock or no clock', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);

    const refusal = (await raft
      .readBoundedStale('SELECT 1', undefined, { callerNowMs: NODE_NOW })
      .catch((error: unknown) => error)) as BoundedStaleReadError;

    // A stated instant is not a stale window. The old API accepted both on the same
    // option bag; the new one refuses the read that has a clock and no promise.
    expect(refusal.reason).toBe('E_CAPABILITY_GAP');
    expect(replica.queries).toEqual([]);
  });

  it('.8 a leader honours a one-millisecond bound, and still reports the caller’s skew', async () => {
    const replica = new MapReplica();
    const raft = group(replica);
    raft.setForceLeader(true);
    replica.rows = [{ value: 'leader' }];

    const { rows, witness } = await raft.readBoundedStale('SELECT 1', undefined, {
      maxStaleMs: 1,
      callerNowMs: NODE_NOW - 5_000,
    });

    expect(rows).toEqual([{ value: 'leader' }]);
    // A leader's proof is its own commit index, so there is nothing to be stale about;
    // the caller's five-second lag does not turn that into a refusal.
    expect(witness.nowMs).toBe(NODE_NOW);
    expect(witness.stalenessMs).toBe(0);
    expect(witness.clockSkewMs).toBe(-5_000);
  });

  it('.9 the node’s clock, not the caller’s, decides when the proof is exactly at the bound', async () => {
    // A proof stamped exactly `maxStaleMs` before this node's now: the boundary the
    // comparison is made on. Five seconds behind, the old arithmetic put `requiredTs`
    // 4 500 ms below the proof and served it; a caller in step put `requiredTs` exactly
    // on it and served it too — the same case, two different reasons, one of them wrong.
    const replica = new MapReplica();
    const raft = follower(replica, NODE_NOW - 5_000);

    const inStep = await raft.readBoundedStale('SELECT 1', undefined, {
      maxStaleMs: 5_000 + MARGIN_MS,
      callerNowMs: NODE_NOW,
    });
    expect(inStep.witness.closedTs).toBe(NODE_NOW - 5_000 - MARGIN_MS);
    expect(inStep.witness.requiredTs).toBe(NODE_NOW - 5_000 - MARGIN_MS);
    // At the boundary the proof is still sufficient: `closedTs < requiredTs` is the
    // refusal, so equality is served. Asserted because a `<=` here would refuse a read
    // that is exactly as old as the caller allowed.
    expect(inStep.witness.closedTs).toBeGreaterThanOrEqual(inStep.witness.requiredTs);

    const behind = (await raft
      .readBoundedStale('SELECT 1', undefined, { maxStaleMs: 5_000 + MARGIN_MS - 1, callerNowMs: NODE_NOW - 5_000 })
      .catch((error: unknown) => error)) as BoundedStaleReadError;
    expect(behind.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(behind.detail).toContain(`requiredTs=${NODE_NOW - 5_000 - MARGIN_MS + 1}`);
  });
});
