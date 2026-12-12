/**
 * IT-281 — the lease has to expire before the election does, and the barrier says so.
 *
 * The old `readBarrier()` answered nothing, so the question "is this node still the leader"
 * was never asked on the read path. The answer this suite measures is narrower than "do I
 * have quorum" and the difference is the whole safety argument:
 *
 *   `hasQuorum` asks whether routing here will work, and counts an answer for as long as the
 *   **longest** election timeout — the evidence is still worth something to a client.
 *
 *   A lease asks whether another node could have become leader, and counts an answer for no
 *   longer than the **shortest** election timeout: that is when the first follower is allowed
 *   to start an election, and a follower that answered at `t` received a heartbeat from this
 *   node moments before `t`, which is what reset its timer.
 *
 * A window equal to the longest timeout answers the first question and not the second, which
 * is why `quorumWithin(windowMs)` takes the window as an argument instead of reusing the
 * record's own. The adapter's ceiling — `electionTimeoutMin − tickInterval` — is the same
 * statement in arithmetic, with one tick for the round trip between a follower resetting its
 * timer and this node seeing the answer.
 *
 * Cases: A1–A8 the window, B1–B7 the barrier's states and the reason each carries, C1–C6 the
 * ceiling — including a lease that cannot be honoured at all because nothing is counted.
 */

import { describe, expect, it } from 'vitest';

import { QuorumWatchdog } from '../../consensus/core/QuorumWatchdog';
import { RaftAdapter, type RaftConfig } from '../../consensus/core/RaftAdapter';

/** A watchdog on a clock this suite owns, with three members and no observations yet. */
function watchdogAt(now: () => number, peers: readonly number[] = [2, 3], windowMs = 1_000): QuorumWatchdog {
  return new QuorumWatchdog({ selfId: 1, peers, windowMs, now });
}

function leafConfig(overrides: Partial<RaftConfig> = {}): RaftConfig {
  return { id: 1, peers: [2, 3], electionTick: 10, heartbeatTick: 3, tickIntervalMs: 100, ...overrides };
}

/** An adapter with a node, a clock, and the two numbers `init` would have computed. */
function adapterWith(options: {
  clock: () => number;
  peers?: readonly number[];
  lease?: number;
  config?: Partial<RaftConfig>;
  node?: Record<string, unknown>;
}): RaftAdapter {
  const adapter = new RaftAdapter(leafConfig({ readLeaseMs: options.lease, ...options.config }));
  (adapter as any).node = {
    isLeader: () => true,
    getCommittedIndex: () => 100,
    getCurrentTerm: () => 1,
    getLastApplied: () => 100,
    ...options.node,
  };
  (adapter as any).watchdog = watchdogAt(options.clock, options.peers ?? [2, 3]);
  (adapter as any).readLeaseMs = options.lease ?? 0;
  (adapter as any).electionTimeoutMinMs =
    (options.config?.electionTick ?? 10) * (options.config?.tickIntervalMs ?? 100);
  (adapter as any).tickIntervalMs = options.config?.tickIntervalMs ?? 100;
  return adapter;
}

describe('A — the window is a question, and it has to be asked on purpose', () => {
  it('A1: one answer inside the window is a majority in a two-member cluster', () => {
    const now = 1_000;
    const watchdog = watchdogAt(() => now, [2]);
    watchdog.observe(2, 900);

    expect(watchdog.quorumWithin(500)).toBe(true);
    expect(watchdog.quorumWithin(50)).toBe(false);
  });

  it('A2: an answer that has aged out of the window is not an answer', () => {
    let now = 1_000;
    const watchdog = watchdogAt(() => now, [2]);
    watchdog.observe(2, 100);

    expect(watchdog.quorumWithin(500)).toBe(false);
    now = 599; // 499ms after the answer
    expect(watchdog.quorumWithin(500)).toBe(true);
    now = 600; // exactly 500ms later: the window closed, it did not shrink to fit
    expect(watchdog.quorumWithin(500)).toBe(false);
  });

  it('A3: a four-member cluster needs two answers, and one is not a majority', () => {
    const now = 1_000;
    const watchdog = watchdogAt(() => now, [2, 3, 4]);
    watchdog.observe(2, 950);

    expect(watchdog.quorumWithin(500)).toBe(false);
    watchdog.observe(3, 960);
    expect(watchdog.quorumWithin(500)).toBe(true);
  });

  it('A4: a cluster of one has no one to wait for, at any window', () => {
    const watchdog = watchdogAt(() => 0, []);
    expect(watchdog.quorumWithin(1)).toBe(true);
    expect(watchdog.quorumWithin(0)).toBe(true);
  });

  it('A5: a window shorter than the record own asks the stricter question', () => {
    const now = 1_000;
    // The record was built with a 1 000ms window, which is the contact question.
    const watchdog = watchdogAt(() => now, [2, 3], 1_000);
    watchdog.observe(2, 700);
    watchdog.observe(3, 700);

    expect(watchdog.hasQuorum()).toBe(true);
    // 300ms of evidence is a quorum and is not a 100ms lease: the same facts, two questions.
    expect(watchdog.quorumWithin(100)).toBe(false);
  });

  it('A6: hasQuorum is quorumWithin at the record own window, in both directions', () => {
    const now = 1_000;
    const watchdog = watchdogAt(() => now, [2, 3], 500);
    expect(watchdog.hasQuorum()).toBe(watchdog.quorumWithin(500));
    watchdog.observe(2, 900);
    watchdog.observe(3, 900);
    expect(watchdog.hasQuorum()).toBe(true);
    expect(watchdog.quorumWithin(500)).toBe(true);
    watchdog.reset();
    expect(watchdog.hasQuorum()).toBe(false);
    expect(watchdog.quorumWithin(500)).toBe(false);
  });

  it('A7: a removed member answer is not evidence about the cluster that remains', () => {
    const now = 1_000;
    const watchdog = watchdogAt(() => now, [2, 3, 4]);
    watchdog.observe(2, 990);
    watchdog.observe(3, 990);
    expect(watchdog.quorumWithin(500)).toBe(true);

    // 2 and 3 left; 4 stayed. Their answers were seconds old — 10ms old, in fact — and they
    // are answers about a cluster this node is no longer in. Only 4's evidence counts now.
    watchdog.setMembers([4]);
    expect(watchdog.quorumWithin(500)).toBe(false);
    watchdog.observe(4, 995);
    expect(watchdog.quorumWithin(500)).toBe(true);
  });

  it('A8: an answer from the future counts, because a clock that stepped back is not evidence', () => {
    const now = 1_000;
    const watchdog = watchdogAt(() => now, [2]);
    watchdog.observe(2, 5_000);
    expect(watchdog.quorumWithin(500)).toBe(true);
  });
});

describe('B — the six states the barrier answers', () => {
  it('B1: no lease configured answers no-lease, even as a leader with a majority', async () => {
    const adapter = adapterWith({ clock: () => 1_000 });
    (adapter as any).watchdog.observe(2, 999);
    (adapter as any).watchdog.observe(3, 999);

    // The default arrangement: every read is ordered, and nothing about the cluster's health
    // can change that. A default that served local reads would change the meaning of a read
    // for every deployment that upgraded.
    await expect(adapter.readBarrier()).resolves.toStrictEqual({ proven: false, reason: 'no-lease' });
  });

  it('B2: a lease, a majority, and the role answer the commit index', async () => {
    const adapter = adapterWith({ clock: () => 1_000, lease: 500 });
    (adapter as any).watchdog.observe(2, 900);
    (adapter as any).watchdog.observe(3, 950);

    await expect(adapter.readBarrier()).resolves.toStrictEqual({ proven: true, index: 100 });
  });

  it('B3: a follower answers not-leader, whatever the lease says', async () => {
    const adapter = adapterWith({ clock: () => 1_000, lease: 500, node: { isLeader: () => false } });
    (adapter as any).watchdog.observe(2, 999);

    await expect(adapter.readBarrier()).resolves.toStrictEqual({ proven: false, reason: 'not-leader' });
  });

  it('B4: an expired lease answers no-quorum, because the evidence is what timed out', async () => {
    const adapter = adapterWith({ clock: () => 1_000, lease: 500 });
    (adapter as any).watchdog.observe(2, 100);
    (adapter as any).watchdog.observe(3, 100);

    await expect(adapter.readBarrier()).resolves.toStrictEqual({ proven: false, reason: 'no-quorum' });
  });

  it('B5: no watchdog answers no-members — unknown voters are not "no peers"', async () => {
    const adapter = adapterWith({ clock: () => 1_000, lease: 500 });
    (adapter as any).watchdog = null;

    await expect(adapter.readBarrier()).resolves.toStrictEqual({ proven: false, reason: 'no-members' });
  });

  it('B5b: no node answers no-members too, because a replica is what a read would be from', async () => {
    const adapter = adapterWith({ clock: () => 1_000, lease: 500 });
    (adapter as any).node = null;

    await expect(adapter.readBarrier()).resolves.toStrictEqual({ proven: false, reason: 'no-members' });
  });

  it('B6: a forced leader answers forced-leader, because an operator is not evidence of a majority', async () => {
    const adapter = adapterWith({ clock: () => 1_000, lease: 500 });
    (adapter as any).watchdog.observe(2, 999);
    (adapter as any).watchdog.observe(3, 999);
    adapter.setForceLeader(true);

    await expect(adapter.readBarrier()).resolves.toStrictEqual({ proven: false, reason: 'forced-leader' });
  });
});

describe('C — the ceiling is the shortest election timeout, less one tick', () => {
  const resolve = (adapter: RaftAdapter): number => (adapter as any).resolveReadLeaseMs();

  it('C1: absent means no lease, not a default one', () => {
    const adapter = adapterWith({ clock: () => 0 });
    expect(resolve(adapter)).toBe(0);
  });

  it('C2: zero and a negative request both mean no lease', () => {
    expect(resolve(adapterWith({ clock: () => 0, lease: 0 }))).toBe(0);
    expect(resolve(adapterWith({ clock: () => 0, lease: -5 }))).toBe(0);
  });

  it('C3: a lease inside the ceiling is honoured unchanged', () => {
    const adapter = adapterWith({ clock: () => 0, lease: 400 });
    expect(resolve(adapter)).toBe(400);
    expect(adapter.getIgnoredSettings()).toEqual([]);
  });

  it('C4: a lease longer than the ceiling is clamped, and says so', () => {
    // 10 ticks × 100ms = 1 000ms shortest election timeout, ceiling 900ms.
    const adapter = adapterWith({ clock: () => 0, lease: 5_000 });

    expect(resolve(adapter)).toBe(900);
    const ignored = adapter.getIgnoredSettings();
    expect(ignored).toHaveLength(1);
    expect(ignored[0]!.setting).toBe('readLeaseMs');
    expect(ignored[0]!.reason).toContain('clamped to 900ms');
    expect(ignored[0]!.reason).toContain('1000ms');
  });

  it('C6: a lease with nothing to count is refused, because no contact is recorded', () => {
    // `checkQuorum: false` is a deployment that answers leadership from the role alone. A
    // lease is argued from the record of who answered; with accounting off there is no
    // record, so accepting the number would produce a read path that can only ever answer
    // `no-members` — a configuration that reads as "fast reads" and behaves as "no reads".
    const adapter = adapterWith({ clock: () => 0, lease: 400, config: { checkQuorum: false } });

    expect(resolve(adapter)).toBe(0);
    const ignored = adapter.getIgnoredSettings();
    expect(ignored).toHaveLength(1);
    expect(ignored[0]!.setting).toBe('readLeaseMs');
    expect(ignored[0]!.reason).toContain('quorum accounting is off');
  });

  it('C5: a configuration with no room for a lease refuses it rather than shortening the election', () => {
    // One tick of election timeout: the ceiling is zero, and a zero-length lease is no lease.
    const adapter = adapterWith({ clock: () => 0, lease: 50, config: { electionTick: 1, tickIntervalMs: 100 } });

    expect(resolve(adapter)).toBe(0);
    const ignored = adapter.getIgnoredSettings();
    expect(ignored[0]!.setting).toBe('readLeaseMs');
    expect(ignored[0]!.reason).toContain('no lease fits');
  });
});
