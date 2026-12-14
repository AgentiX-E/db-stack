/**
 * IT-313 — a refused bounded read states its numbers as data.
 *
 * IT-304 moved the bound onto the node's clock and IT-308 removed the caller's clock
 * from the arithmetic. The refusal still carried the two timestamps only inside a
 * prose `detail` string, so a caller across a wire or in-process had to parse a
 * sentence to learn which instant exceeded which bound, and could not see its own
 * skew at all. `FollowerReadVerdict` already held those numbers; the error discarded
 * them.
 *
 * The cases below pin the structured refusal: same numbers as the verdict that
 * decided it, present only when two numbers were compared, and consistent with the
 * witness a served read reports.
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
const NODE_NOW = 100_000;
const MARGIN_MS = 160;
const PROOF_AT = NODE_NOW - 3_000;
const PROOF_TS = PROOF_AT - MARGIN_MS;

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

function follower(replica: MapReplica, at: number): RaftGroup {
  const group = new RaftGroup(0, CONFIG, replica, OUTBOX, undefined, undefined, undefined, undefined, {
    clock: { now: () => NODE_NOW },
  });
  group.getRaftAdapter().observeRaftMessage({ msgType: 8, from: '2', to: '1', term: '3', commit: '7' }, at);
  replica.applied = 7;
  return group;
}

async function refused(
  raft: RaftGroup,
  maxStaleMs: number | undefined,
  callerNowMs?: number,
): Promise<BoundedStaleReadError> {
  const error = await raft
    .readBoundedStale('SELECT 1', undefined, {
      ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
      ...(callerNowMs === undefined ? {} : { callerNowMs }),
    })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BoundedStaleReadError);
  return error as BoundedStaleReadError;
}

describe('IT-313 — the refusal witness is the verdict that refused it', () => {
  it('.1 carries closedTs, requiredTs and nowMs on E_STALE_BOUND_EXCEEDED', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);

    const refusal = await refused(raft, 500);

    expect(refusal.code).toBe('E_STALE_READ_REFUSED');
    expect(refusal.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(refusal.witness).toEqual({
      closedTs: PROOF_TS,
      requiredTs: NODE_NOW - 500,
      nowMs: NODE_NOW,
    });
    expect(refusal.witness?.closedTs).toBeLessThan(refusal.witness!.requiredTs!);
    expect(refusal.witness?.requiredTs).toBe(refusal.witness!.nowMs! - 500);
    // The prose still names the same numbers; the structured record is additive.
    expect(refusal.detail).toContain(`closedTs=${PROOF_TS} below requiredTs=${NODE_NOW - 500}`);
    expect(replica.queries).toEqual([]);
  });

  it('.2 carries the caller’s skew with its sign when the caller stated a clock', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);

    const behind = await refused(raft, 500, NODE_NOW - 5_000);
    const ahead = await refused(raft, 500, NODE_NOW + 2_500);

    expect(behind.witness?.clockSkewMs).toBe(-5_000);
    expect(ahead.witness?.clockSkewMs).toBe(2_500);
    expect(behind.witness?.closedTs).toBe(ahead.witness?.closedTs);
    expect(behind.witness?.requiredTs).toBe(ahead.witness?.requiredTs);
    expect(behind.witness?.nowMs).toBe(ahead.witness?.nowMs);
  });

  it('.3 omits clockSkewMs rather than reporting zero when no clock was stated', async () => {
    const replica = new MapReplica();
    const raft = follower(replica, PROOF_AT);

    const refusal = await refused(raft, 500);

    expect(refusal.witness).toBeDefined();
    expect('clockSkewMs' in refusal.witness!).toBe(false);
  });

  it('.4 omits the witness when there was nothing to compare', async () => {
    const replica = new MapReplica();

    const noLeader = await refused(follower(replica, PROOF_AT), 500);
    expect(noLeader.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(noLeader.witness).toBeDefined();

    const noSignal = await refused(new RaftGroup(0, CONFIG, replica, OUTBOX), 5_000);
    expect(noSignal.reason).toBe('E_NO_CLOSED_TS');
    expect(noSignal.witness).toBeUndefined();

    const noBound = await refused(follower(new MapReplica(), PROOF_AT), undefined);
    expect(noBound.reason).toBe('E_CAPABILITY_GAP');
    expect(noBound.witness).toBeUndefined();
  });

  it('.5 the refusal and a served read of the same proof describe one clock', async () => {
    const refusedReplica = new MapReplica();
    const servedReplica = new MapReplica();
    servedReplica.rows = [{ value: 'ok' }];

    const refusal = await refused(follower(refusedReplica, PROOF_AT), 500, NODE_NOW - 1_500);
    const served = await follower(servedReplica, PROOF_AT).readBoundedStale('SELECT 1', undefined, {
      maxStaleMs: 5_000,
      callerNowMs: NODE_NOW - 1_500,
    });

    expect(refusal.witness?.nowMs).toBe(served.witness.nowMs);
    expect(refusal.witness?.closedTs).toBe(served.witness.closedTs);
    expect(refusal.witness?.clockSkewMs).toBe(served.witness.clockSkewMs);
    expect(refusal.witness?.requiredTs).toBe(NODE_NOW - 500);
    expect(served.witness.requiredTs).toBe(NODE_NOW - 5_000);
    expect(served.witness.marginMs).toBe(MARGIN_MS);
  });
});
