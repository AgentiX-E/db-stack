/**
 * IT-287 — a stale read states its bound.
 *
 * The middleware has had two ways to answer a read: ask the leader for a lease
 * (`readBarrier()`), or — if `readQuorum <= 1` — read whatever the replica happens to
 * hold. The second is the problem. "Stale" was not a number: a follower that had been
 * cut off for an hour answered exactly like one that had heard from the leader a
 * millisecond ago, and no caller could tell the difference.
 *
 * `FollowerReadBarrier` already knew how to decide a bounded-stale read (IT-178), and
 * it was wired to nothing: the `closedTimestamp` signal it asks for did not exist
 * anywhere in the middleware, so every `bounded_stale` decision in a live cluster
 * answered `E_NO_CLOSED_TS`.
 *
 * This iteration supplies the missing fact. A follower learns, from the leader's own
 * messages, the newest index the leader had committed and when it learned it; the
 * closed timestamp is that moment less a margin that covers one round of
 * communicate-and-notice. The read then has a number attached to it, and the number is
 * reported in the witness rather than assumed.
 *
 * These cases drive the real tracker, the real adapter and a real `RaftGroup`. The
 * replica is a real object (an in-memory map with a SQL port); nothing is mocked.
 */

import { describe, expect, it } from 'vitest';
import type { MessageHandler, NodeId, RPCMessage, Transport } from '../../raft-core/index.js';
import { SwappableTransport } from '../../consensus/transport/SwappableTransport';

import { RaftGroup } from '../../consensus/core/RaftGroup';
import { RaftAdapter } from '../../consensus/core/RaftAdapter';
import {
  BoundedStaleReadError,
  ClosedTimestampTracker,
  closedTimestampFrom,
  resolveClosedTimestampMarginMs,
} from '../../consensus/core/ClosedTimestamp';
import { ReadPathUnavailableError } from '../../consensus/core/ReadPath';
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

/**
 * A replica that is a map, with the SQL port the read path needs.
 *
 * `applied` and `rows` are separate on purpose: a read is served from `rows`, and a
 * case that is about *waiting* for the apply advances `applied` and rewrites `rows`
 * to prove the read happened after the wait rather than before it.
 */
class MapReplica implements IShardReplica {
  applied = 0;
  rows: unknown[] = [];
  readonly queries: string[] = [];
  /** Called before each query, so a case can apply an entry mid-read. */
  beforeQuery: (() => void) | null = null;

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
    this.beforeQuery?.();
    return this.rows;
  }
}

function group(replica: MapReplica): RaftGroup {
  return new RaftGroup(0, CONFIG, replica, OUTBOX);
}

/** A leader message the way the transport hands it over: u64 fields as strings. */
function heartbeat(commit: number | string): Record<string, unknown> {
  return { msgType: 8, from: '2', to: '1', term: '3', commit: String(commit) };
}

describe('IT-287.1–.6 — the tracker keeps the newest fact, not the latest rumour', () => {
  it('.1 has no answer before it has heard anything', () => {
    const tracker = new ClosedTimestampTracker();
    expect(tracker.latest()).toBeNull();
    expect(closedTimestampFrom(tracker.latest(), 160)).toBeUndefined();
  });

  it('.2 answers with the observation less the margin', () => {
    const tracker = new ClosedTimestampTracker();
    expect(tracker.observe(5, 1_000)).toBe(true);
    expect(tracker.latest()).toEqual({ index: 5, observedAt: 1_000 });
    expect(closedTimestampFrom(tracker.latest(), 160)).toEqual({
      index: 5,
      observedAt: 1_000,
      ts: 840,
      marginMs: 160,
    });
  });

  it('.3 treats a repeated index as fresh evidence, because the leader was still there', () => {
    const tracker = new ClosedTimestampTracker();
    tracker.observe(5, 1_000);
    tracker.observe(5, 1_400);
    // The commit index did not move, but the *fact* — the leader had committed 5 by
    // 1 400 — is new, and a clock that refused to advance would report a staleness
    // that grows while the node is perfectly healthy.
    expect(tracker.latest()).toEqual({ index: 5, observedAt: 1_400 });
  });

  it('.3b ignores a repeated index that arrives with an older timestamp', () => {
    const tracker = new ClosedTimestampTracker();
    tracker.observe(5, 1_400);
    // Out-of-order delivery: the newer index is already known, so an older arrival for
    // the same index would move the proof backwards in time.
    expect(tracker.observe(5, 1_000)).toBe(false);
    expect(tracker.latest()).toEqual({ index: 5, observedAt: 1_400 });
  });

  it('.4 refuses to move backwards when a lower index arrives', () => {
    const tracker = new ClosedTimestampTracker();
    tracker.observe(9, 1_000);
    expect(tracker.observe(4, 2_000)).toBe(false);
    expect(tracker.latest()).toEqual({ index: 9, observedAt: 1_000 });
  });

  it('.4b refuses an arrival time that is not a time', () => {
    const tracker = new ClosedTimestampTracker();
    expect(tracker.observe(5, Number.NaN)).toBe(false);
    expect(tracker.observe(5, Number.POSITIVE_INFINITY)).toBe(false);
    expect(tracker.latest()).toBeNull();
  });

  it('.4c accepts index zero, which is the empty log rather than an invalid one', () => {
    // Index 0 is what a group that has committed nothing reports. Refusing it would make
    // the first read on a fresh cluster claim it had heard from nobody.
    const tracker = new ClosedTimestampTracker();
    expect(tracker.observe(0, 1_000)).toBe(true);
    expect(tracker.latest()).toEqual({ index: 0, observedAt: 1_000 });
  });

  it('.4d treats an observation identical to one it already has as no news', () => {
    // The same index at the same moment is the same fact: returning `true` would tell a
    // caller something changed when nothing did.
    const tracker = new ClosedTimestampTracker();
    tracker.observe(5, 1_400);
    expect(tracker.observe(5, 1_400)).toBe(false);
    expect(tracker.latest()).toEqual({ index: 5, observedAt: 1_400 });
  });

  it('.5 refuses an observation that is not an index', () => {
    const tracker = new ClosedTimestampTracker();
    expect(tracker.observe(Number.NaN, 1_000)).toBe(false);
    expect(tracker.observe(-1, 1_000)).toBe(false);
    expect(tracker.observe(2.5, 1_000)).toBe(false);
    expect(tracker.latest()).toBeNull();
  });

  it('.6 derives a margin of two heartbeats, with a floor', () => {
    // One heartbeat for the interval the leader may not have sent yet, one for the
    // delay between sending and noticing. A margin below that claims freshness the
    // node cannot have.
    expect(resolveClosedTimestampMarginMs(80)).toBe(160);
    expect(resolveClosedTimestampMarginMs(400)).toBe(800);
    // A deployment that configured a 10 ms heartbeat still gets a margin it can
    // argue from rather than a zero one.
    expect(resolveClosedTimestampMarginMs(10)).toBe(40);
    expect(resolveClosedTimestampMarginMs(0)).toBe(40);
  });
});

describe('IT-287.6b — a margin cannot be argued from nothing', () => {
  it('.6b falls back to the floor when the heartbeat interval is not a number', () => {
    // A configuration read from a file can be `undefined` or a string. A margin of `NaN`
    // would make every comparison against it false, which reads as "never fresh enough"
    // rather than as the configuration error it is.
    expect(resolveClosedTimestampMarginMs(Number.NaN)).toBe(40);
    expect(resolveClosedTimestampMarginMs(Number.POSITIVE_INFINITY)).toBe(40);
  });

  it('.6c treats a negative margin as no margin, never as a longer claim', () => {
    // A negative margin would *extend* the proof past its evidence; the clamp keeps the
    // only direction that is safe.
    const closed = closedTimestampFrom({ index: 3, observedAt: 1_000 }, -50);
    expect(closed).toEqual({ index: 3, observedAt: 1_000, ts: 1_000, marginMs: 0 });
    expect(closedTimestampFrom({ index: 3, observedAt: 1_000 }, Number.NaN)).toEqual({
      index: 3,
      observedAt: 1_000,
      ts: 1_000,
      marginMs: 0,
    });
  });

  it('.6d states a refusal without a detail, and one with', () => {
    const bare = new BoundedStaleReadError(2, 'E_NO_CLOSED_TS');
    expect(bare.message).toBe(
      ['shard 2 cannot serve a bounded-stale read (E_NO_CLOSED_TS)', 'read from the leader, or widen the bound'].join(
        '; ',
      ),
    );
    expect(bare.detail).toBeUndefined();
    // The name is what a log or a stack trace shows, and an error whose name is empty
    // is an error nobody can grep for.
    expect(bare.name).toBe('BoundedStaleReadError');
    const detailed = new BoundedStaleReadError(2, 'E_STALE_BOUND_EXCEEDED', 'closedTs=1 below requiredTs=2');
    expect(detailed.message).toContain('; closedTs=1 below requiredTs=2;');
  });
});

describe('IT-287.7–.10 — the adapter reads the leader’s own messages', () => {
  it('.7 learns the commit index from a heartbeat', () => {
    const adapter = new RaftAdapter(CONFIG);
    const before = Date.now();
    adapter.observeRaftMessage(heartbeat(7));
    const closed = adapter.getClosedTimestamp();
    expect(closed).toBeDefined();
    expect(closed!.index).toBe(7);
    expect(closed!.observedAt).toBeGreaterThanOrEqual(before);
    // 2 × (2 ticks × 40 ms) = 160 ms, so the timestamp is that much older than the
    // moment it was observed.
    expect(closed!.marginMs).toBe(160);
    expect(closed!.ts).toBe(closed!.observedAt - 160);
  });

  it('.8 ignores every message that does not carry a leader’s commit index', () => {
    const adapter = new RaftAdapter(CONFIG);
    // A vote request, an append *response* (that is this node answering, not the
    // leader announcing), and a heartbeat whose commit field is absent.
    adapter.observeRaftMessage({ msgType: 2, from: '2', term: '3' });
    adapter.observeRaftMessage({ msgType: 4, from: '2', term: '3', commit: '9' });
    adapter.observeRaftMessage({ msgType: 8, from: '2', term: '3' });
    adapter.observeRaftMessage({ msgType: 8, from: '2', term: '3', commit: 'not-a-number' });
    adapter.observeRaftMessage(null);
    adapter.observeRaftMessage(42);
    adapter.observeRaftMessage({});
    expect(adapter.getClosedTimestamp()).toBeUndefined();
  });

  it('.9 accepts an append as well as a heartbeat, and keeps the newest index only', () => {
    const adapter = new RaftAdapter(CONFIG);
    adapter.observeRaftMessage({ msgType: 3, from: '2', term: '3', commit: '12' });
    expect(adapter.getClosedTimestamp()!.index).toBe(12);
    adapter.observeRaftMessage(heartbeat(8));
    expect(adapter.getClosedTimestamp()!.index).toBe(12);
    adapter.observeRaftMessage(heartbeat(20));
    expect(adapter.getClosedTimestamp()!.index).toBe(20);
  });

  it('.9b reads the envelope raft-core uses in process, and ignores its responses', () => {
    const adapter = new RaftAdapter(CONFIG);
    // The same fact in the shape an in-process transport hands to the handler. A seam
    // that understood only the wire frame would answer `E_NO_CLOSED_TS` on every
    // single-process cluster and blame the leader for its own blindness.
    adapter.observeRaftMessage({ type: 'AppendEntries', direction: 'request', payload: { leaderCommit: 6 } });
    expect(adapter.getClosedTimestamp()!.index).toBe(6);
    adapter.observeRaftMessage({
      type: 'AppendEntries',
      direction: 'response',
      payload: { success: true, matchIndex: 9 },
    });
    adapter.observeRaftMessage({ type: 'RequestVote', direction: 'request', payload: { term: 4 } });
    expect(adapter.getClosedTimestamp()!.index).toBe(6);
  });

  it('.10 has no closed timestamp before it has heard from a leader', () => {
    expect(new RaftAdapter(CONFIG).getClosedTimestamp()).toBeUndefined();
  });
});

describe('IT-287.11–.17 — the read either has a bound or is refused by name', () => {
  it('.11 serves a read inside the bound and reports the numbers it served at', async () => {
    const replica = new MapReplica();
    const raft = group(replica);
    raft.getRaftAdapter().observeRaftMessage(heartbeat(7));
    replica.applied = 7;
    replica.rows = [{ id: 1 }];

    const { rows, witness } = await raft.readBoundedStale('SELECT 1', undefined, { maxStaleMs: 5_000 });
    expect(rows).toEqual([{ id: 1 }]);
    expect(witness.mode).toBe('bounded_stale');
    expect(witness.closedIndex).toBe(7);
    expect(witness.marginMs).toBe(160);
    expect(witness.stalenessMs).toBe(witness.nowMs - witness.closedTs);
    expect(witness.stalenessMs).toBeGreaterThanOrEqual(160);
    expect(witness.requiredTs).toBe(witness.nowMs - 5_000);
    // The whole point: a caller can read the number instead of trusting the node.
    expect(witness.closedTs).toBeGreaterThanOrEqual(witness.requiredTs);
  });

  it('.12 refuses when the only evidence it has is older than the bound', async () => {
    const replica = new MapReplica();
    const raft = group(replica);
    // The moment the transport delivered the heartbeat, five seconds ago: the leader
    // may have been gone since, so a read may not claim to be newer than that.
    raft.getRaftAdapter().observeRaftMessage(heartbeat(7), Date.now() - 5_000);
    replica.applied = 7;

    const stale = await raft
      .readBoundedStale('SELECT 1', undefined, { maxStaleMs: 1_000 })
      .catch((error: unknown) => error);
    expect(stale).toBeInstanceOf(BoundedStaleReadError);
    const refusal = stale as BoundedStaleReadError;
    expect(refusal.code).toBe('E_STALE_READ_REFUSED');
    expect(refusal.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(refusal.message).toContain('shard 0');
    // Both numbers are in the message: a refusal that said only "too stale" would
    // leave the caller guessing whether to retry or to change the bound.
    expect(refusal.message).toMatch(/closedTs=\d+ below requiredTs=\d+/);
    expect(replica.queries).toEqual([]);
  });

  it('.13 refuses by name when no leader has ever been heard', async () => {
    const replica = new MapReplica();
    const raft = group(replica);
    const refusal = (await raft
      .readBoundedStale('SELECT 1', undefined, { maxStaleMs: 5_000 })
      .catch((error: unknown) => error)) as BoundedStaleReadError;
    expect(refusal).toBeInstanceOf(BoundedStaleReadError);
    expect(refusal.reason).toBe('E_NO_CLOSED_TS');
    expect(replica.queries).toEqual([]);
  });

  it('.14 refuses a bounded read that states no bound', async () => {
    const replica = new MapReplica();
    const raft = group(replica);
    raft.getRaftAdapter().observeRaftMessage(heartbeat(7));
    const refusal = (await raft
      .readBoundedStale('SELECT 1', undefined, {})
      .catch((error: unknown) => error)) as BoundedStaleReadError;
    // Without a bound there is nothing to prove, and serving would be the old
    // unbounded behaviour under a new name.
    expect(refusal.reason).toBe('E_CAPABILITY_GAP');
    expect(replica.queries).toEqual([]);
  });

  it('.15 applies to the proven index before answering', async () => {
    const replica = new MapReplica();
    const raft = group(replica);
    raft.getRaftAdapter().observeRaftMessage(heartbeat(9));
    replica.applied = 4;
    const order: string[] = [];
    replica.beforeQuery = () => order.push(`query@${replica.applied}`);

    const pending = raft.readBoundedStale('SELECT 1', undefined, { maxStaleMs: 5_000 });
    // The apply loop catches up while the read waits, exactly as it would under load.
    setTimeout(() => {
      replica.applied = 9;
      order.push('applied-9');
    }, 10);
    const { witness } = await pending;
    expect(witness.closedIndex).toBe(9);
    expect(order).toEqual(['applied-9', 'query@9']);
  });

  it('.16 answers from a leader with no staleness at all, without needing an observation', async () => {
    const replica = new MapReplica();
    const raft = group(replica);
    raft.setForceLeader(true);
    replica.rows = [{ id: 2 }];

    const { rows, witness } = await raft.readBoundedStale('SELECT 2', undefined, { maxStaleMs: 1 });
    expect(rows).toEqual([{ id: 2 }]);
    // A leader's own state is current: the apply wait is the whole cost, and a bound
    // of one millisecond is honoured rather than refused.
    expect(witness.stalenessMs).toBe(0);
    expect(witness.marginMs).toBe(0);
  });

  it('.17 refuses a replica that cannot speak SQL before it judges the staleness', async () => {
    // The same replica without the port: an engine-backed shard.
    const replica: IShardReplica = {
      apply: async () => undefined,
      getAppliedIndex: async () => 0,
      lastAppliedIndex: () => 0,
      shardId: () => 0,
      snapshot: async () => Buffer.alloc(0),
      restore: async () => undefined,
      dataSize: async () => 0,
    };
    const raft = new RaftGroup(0, CONFIG, replica, OUTBOX);
    raft.getRaftAdapter().observeRaftMessage(heartbeat(7));

    // IT-284's rule — the read path is decided first — has to hold for the new mode
    // too, or a caller learns that its read was too stale when the real answer is that
    // this node cannot read at all.
    const refusal = (await raft
      .readBoundedStale('SELECT 1', undefined, { maxStaleMs: 5_000 })
      .catch((error: unknown) => error)) as ReadPathUnavailableError;
    expect(refusal).toBeInstanceOf(ReadPathUnavailableError);
    expect(refusal.reason).toBe('no-sql-port');
  });
});

/**
 * A transport that can be delivered to.
 *
 * The seam's contract is about *what arrives*, so the fixture has to be able to arrive:
 * `deliver` is the inbound half that a real socket provides by itself.
 */
class DeliverableTransport implements Transport {
  handler: MessageHandler | null = null;
  readonly observedAt: string[] = [];

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isStarted(): boolean {
    return this.handler !== null;
  }
  async send(): Promise<RPCMessage> {
    throw new Error('deliverable transport is inbound only');
  }
  onMessage(handler: MessageHandler): void {
    this.handler = handler;
    this.observedAt.push('registered');
  }
  async deliver(from: NodeId, message: RPCMessage): Promise<RPCMessage> {
    if (this.handler === null) throw new Error('nothing registered');
    return this.handler(from, message);
  }
}

/** The envelope a leader sends, in the shape raft-core hands the handler. */
function appendEntries(leaderCommit: number): RPCMessage {
  return {
    type: 'AppendEntries',
    direction: 'request',
    payload: { term: 3, leaderId: '2', prevLogIndex: 0, prevLogTerm: 0, entries: [], leaderCommit },
  };
}

describe('IT-287.18–.21 — the seam watches what arrives without becoming the handler', () => {
  const order: string[] = [];

  it('.18 observes each frame before the handler, and hands over the same frame', async () => {
    const inner = new DeliverableTransport();
    const seam = new SwappableTransport(inner);
    const seen: unknown[] = [];
    seam.setInboundObserver((message) => {
      order.push('observed');
      seen.push(message);
    });
    let received: unknown;
    seam.onMessage(async (_from, message) => {
      order.push('handled');
      received = message;
      return { type: 'AppendEntries', direction: 'response', payload: { term: 3, success: true } };
    });

    const frame = appendEntries(7);
    await inner.deliver('2', frame);
    expect(order).toEqual(['observed', 'handled']);
    expect(seen[0]).toBe(frame);
    expect(received).toBe(frame);
  });

  it('.19 swallows an observer that throws, because a lost message is worse than a lost note', async () => {
    const inner = new DeliverableTransport();
    const seam = new SwappableTransport(inner);
    seam.setInboundObserver(() => {
      throw new Error('bookkeeping bug');
    });
    let handled = 0;
    seam.onMessage(async () => {
      handled++;
      return { type: 'AppendEntries', direction: 'response', payload: { term: 3, success: true } };
    });

    await inner.deliver('2', appendEntries(7));
    expect(handled).toBe(1);
  });

  it('.20 keeps observing after the inner transport is swapped', async () => {
    const first = new DeliverableTransport();
    const seam = new SwappableTransport(first);
    let observed = 0;
    seam.setInboundObserver(() => {
      observed++;
    });
    seam.onMessage(async () => ({ type: 'AppendEntries', direction: 'response', payload: { term: 3, success: true } }));

    const second = new DeliverableTransport();
    seam.swap(second);
    // The registration followed the swap, so the new socket is watched too — a seam
    // that only wrapped the first transport would stop learning the day a node
    // reconnected.
    await second.deliver('2', appendEntries(9));
    expect(observed).toBe(1);
    expect(first.observedAt).toEqual(['registered']);
  });

  it('.21 removes the observer on request and leaves the handler working', async () => {
    const inner = new DeliverableTransport();
    const seam = new SwappableTransport(inner);
    let observed = 0;
    seam.setInboundObserver(() => {
      observed++;
    });
    seam.setInboundObserver(null);
    let handled = 0;
    seam.onMessage(async () => {
      handled++;
      return { type: 'AppendEntries', direction: 'response', payload: { term: 3, success: true } };
    });

    await inner.deliver('2', appendEntries(7));
    expect(observed).toBe(0);
    expect(handled).toBe(1);
  });
});
