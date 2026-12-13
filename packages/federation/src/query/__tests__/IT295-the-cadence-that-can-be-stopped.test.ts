/**
 * IT-295 — the cadence a host can stop.
 *
 * `IT-289` gave the federation a ledger and one round of filling it, and then said in its
 * own docstring what it deliberately did not do: "it does not poll, schedule, retry or own
 * a timer". The reason was sound — a router that starts a timer is a router a host cannot
 * stop — but the consequence was that every deployment had to write the same loop, and the
 * `bounded_stale` level stayed unavailable to anyone who did not.
 *
 * These cases are about the loop, not about the fact: a round that starts without waiting
 * for an interval, a tick that finds a round still in flight and counts it instead of
 * stacking another, a reader that rejects and costs one node rather than the cadence, a
 * membership function asked every round because members move, and a `stop()` that is the
 * join point — after it resolves, nothing is running and nothing will run.
 *
 * Real timers, not fake ones: the subject is a timer, and a case that replaces it measures
 * the replacement. The intervals here are milliseconds and every assertion is about what
 * happened, not about when.
 */

import { describe, it, expect } from 'vitest';

import { ClosedTimestampLedger, type ClosedTimestampFact, type RefreshReport } from '../ClosedTimestampLedger.js';
import { ClosedTimestampPoller, type ClosedTimestampPollOptions } from '../ClosedTimestampPoller.js';

const NOW = 1_767_000_000_000;

function fact(nodeId: string, over: Partial<ClosedTimestampFact> = {}): ClosedTimestampFact {
  return { nodeId, closedTs: NOW - 1_000, closedIndex: 42, observedAt: NOW, marginMs: 40, ...over };
}

/** Wait until `ready()` is true, or fail the case rather than hang the suite. */
async function until(ready: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A start call that answers the question every case needs: which nodes did it read? */
function watch(over: Partial<ClosedTimestampPollOptions> = {}): {
  poller: ClosedTimestampPoller;
  rounds: RefreshReport[];
  read: string[];
} {
  const rounds: RefreshReport[] = [];
  const read: string[] = [];
  const poller = ClosedTimestampPoller.start({
    ledger: new ClosedTimestampLedger(),
    nodes: () => ['a'],
    reader: async (nodeId) => {
      read.push(nodeId);
      return fact(nodeId);
    },
    // Long enough that only the first round can be the reason a fact is there: a cadence
    // that waited one interval before its first read would leave the ledger empty.
    intervalMs: 60_000,
    onRound: (report) => rounds.push(report),
    ...over,
  });
  return { poller, rounds, read };
}

describe('IT-295 the poller that a host can stop', () => {
  it('reads once as it starts, rather than one interval later', async () => {
    const ledger = new ClosedTimestampLedger();
    const { poller, rounds } = watch({ ledger, intervalMs: 60_000 });

    await poller.stop();

    expect(poller.rounds).toBe(1);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.observed).toEqual(['a']);
    // The point of the first round is that the level is available immediately: a host that
    // started polling and served a query in the same tick would otherwise be refused.
    expect(ledger.signal('a')).toEqual({ closedTs: NOW - 1_000 });
  });

  it('reads again on the interval, and reports each round as it lands', async () => {
    const { poller, rounds } = watch({ intervalMs: 5 });

    await until(() => poller.rounds >= 3, 'three rounds');
    await poller.stop();

    expect(rounds.length).toBeGreaterThanOrEqual(3);
    expect(poller.running).toBe(false);
  });

  it('counts a tick that finds a round in flight instead of stacking a second read', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const poller = ClosedTimestampPoller.start({
      ledger: new ClosedTimestampLedger(),
      nodes: () => ['a'],
      reader: async (nodeId) => {
        calls += 1;
        await held;
        return fact(nodeId);
      },
      intervalMs: 5,
    });

    await until(() => poller.skipped >= 2, 'two skipped ticks');
    // One read, many ticks: the cadence is a floor on the gap between rounds, not a queue.
    expect(calls).toBe(1);
    expect(poller.rounds).toBe(0);

    release?.();
    await poller.stop();
    expect(poller.rounds).toBe(1);
  });

  it('keeps the cadence when a reader rejects: one node fails, the other nodes still land', async () => {
    const ledger = new ClosedTimestampLedger();
    let refusals = 0;
    const rounds: RefreshReport[] = [];
    const poller = ClosedTimestampPoller.start({
      ledger,
      nodes: () => ['a', 'b'],
      reader: async (nodeId) => {
        if (nodeId === 'b' && refusals++ === 0) throw new Error('connect ECONNREFUSED');
        return fact(nodeId);
      },
      intervalMs: 5,
      onRound: (report) => rounds.push(report),
    });

    await until(() => poller.rounds >= 2, 'a round after the refusal');
    await poller.stop();

    expect(rounds[0]?.failed).toEqual([{ nodeId: 'b', reason: 'connect ECONNREFUSED' }]);
    expect(rounds[0]?.observed).toEqual(['a']);
    // The second round read the node that refused, and it landed: a failure is a fact about
    // one round, not a state the poller enters.
    expect(ledger.signal('b')).toEqual({ closedTs: NOW - 1_000 });
  });

  it('asks for the membership every round, because a node can leave and another arrive', async () => {
    const ledger = new ClosedTimestampLedger();
    let members = ['a'];
    const poller = ClosedTimestampPoller.start({
      ledger,
      nodes: () => members,
      reader: async (nodeId) => fact(nodeId),
      intervalMs: 5,
    });

    await until(() => poller.rounds >= 1, 'the first round');
    members = ['a', 'b'];
    // Rounds are counted when they finish, so a second round may already have started with
    // the old list: wait for the fact, which is the thing the change was supposed to cause.
    await until(() => ledger.signal('b') !== undefined, 'a round that read the new member');
    await poller.stop();

    expect(ledger.snapshot().map((entry) => entry.nodeId)).toEqual(['a', 'b']);
  });

  it('treats a membership function that throws as a lost round, not a dead cadence', async () => {
    let calls = 0;
    const poller = ClosedTimestampPoller.start({
      ledger: new ClosedTimestampLedger(),
      nodes: () => {
        calls += 1;
        if (calls === 1) throw new Error('no membership yet');
        return ['a'];
      },
      reader: async (nodeId) => fact(nodeId),
      intervalMs: 5,
    });

    await until(() => poller.rounds >= 1, 'a round after the failure');
    await poller.stop();

    expect(poller.roundFailures).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('survives an observer that throws, because a broken dashboard is not a broken cadence', async () => {
    let told = 0;
    const poller = ClosedTimestampPoller.start({
      ledger: new ClosedTimestampLedger(),
      nodes: () => ['a'],
      reader: async (nodeId) => fact(nodeId),
      intervalMs: 5,
      onRound: () => {
        told += 1;
        throw new Error('dashboard is down');
      },
    });

    await until(() => poller.rounds >= 2, 'a round after the observer threw');
    await poller.stop();

    // Told twice, so the throw did not take the timer with it, and the round still counted:
    // the fact landed before the observer was called.
    expect(told).toBeGreaterThanOrEqual(2);
    expect(poller.rounds).toBeGreaterThanOrEqual(2);
  });

  it('survives an observer that rejects, because a returned promise is not a throw', async () => {
    // Issue #10: `async` satisfies `(report) => void`, so the shape a status page naturally
    // has was the shape that ended the host — an unhandled rejection, one round after boot.
    // The listener is installed rather than relied on: an unhandled rejection is a process
    // event, and a case that only asserted "still running" would pass on Node's warning mode.
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    let told = 0;
    try {
      const poller = ClosedTimestampPoller.start({
        ledger: new ClosedTimestampLedger(),
        nodes: () => ['a'],
        reader: async (nodeId) => fact(nodeId),
        intervalMs: 5,
        onRound: async () => {
          told += 1;
          await new Promise((resolve) => setTimeout(resolve, 1));
          throw new Error('the dashboard is down');
        },
      });

      await until(() => poller.rounds >= 3, 'a round after the observer rejected');
      await poller.stop();
      // Still told, round after round, and the round counter kept up with it.
      expect(told).toBeGreaterThanOrEqual(3);
      expect(poller.rounds).toBeGreaterThanOrEqual(3);

      // A dropped promise needs one more turn to be reported; the wait is that turn.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('stops for good: a second stop is the same promise, and no round starts afterwards', async () => {
    const { poller, rounds } = watch({ intervalMs: 5 });
    await until(() => poller.rounds >= 1, 'the first round');

    await poller.stop();
    const settled = poller.rounds;
    await poller.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(poller.rounds).toBe(settled);
    expect(poller.running).toBe(false);
    expect(rounds.length).toBe(settled);
  });

  it('refuses an interval that is not a positive number of milliseconds', () => {
    for (const intervalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => watch({ intervalMs }).poller).toThrow(RangeError);
    }
  });
});
