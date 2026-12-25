/**
 * IT-276 — the client half: a decision becomes an entry, and a member that cannot order
 * one says so instead of inventing it.
 *
 * The port below is a one-member log, not a mock: it applies the entry to a real register
 * and answers the way a committed entry would. What is under test is the client's
 * behaviour around it — registering the waiter before the entry exists, refusing on a
 * member that does not order, giving up without leaving a promise on the loose, and
 * reporting an entry that committed but was never applied as a fault rather than a hang.
 */

import { describe, expect, it, vi } from 'vitest';

import type { RaftAdapter } from '../../consensus/core/RaftAdapter';
import type { RaftGroup } from '../../consensus/core/RaftGroup';
import {
  DecisionNotOrderedByMemberError,
  DecisionRegister,
  DecisionTimeoutError,
  NOT_ORDERED,
  RaftDecisionLog,
  encodeDecision,
  raftAdapterPort,
  raftGroupPort,
} from '../../consensus/decisions';
import type { DecisionProposal, DecisionReplicationPort } from '../../consensus/decisions';

/**
 * A log with one member.
 *
 * `proposeAt` applies the entry to the register exactly as an apply path would, which is
 * the property the client relies on: the answer is computed at a position, not by the
 * caller. `isLeader` and `leaderId` are settable so the refusal path can be exercised
 * without a second process.
 */
class OneMemberLog implements DecisionReplicationPort {
  leader = true;
  leaderNode: number | null = 1;
  failProposal: Error | null = null;
  readonly proposals: DecisionProposal[] = [];
  #appliedThrough = 0;

  constructor(
    readonly register: DecisionRegister,
    private readonly applied: { stopAt?: number } = {},
  ) {}

  async proposeAt(entry: DecisionProposal): Promise<{ index: number; term: number }> {
    if (this.failProposal !== null) throw this.failProposal;
    this.proposals.push(entry);
    // The position is the length, and apply is strictly in order — the one property of a
    // replicated log the client is allowed to rely on. A double that applied out of order
    // would fail this suite for a reason the product cannot produce.
    return { index: this.proposals.length, term: 3 };
  }

  async waitForApplied(index: number): Promise<void> {
    if (this.applied.stopAt !== undefined && index > this.applied.stopAt) {
      throw new Error(`entry ${index} never applied`);
    }
    while (this.#appliedThrough < index) {
      const next = this.proposals[this.#appliedThrough]!;
      this.#appliedThrough += 1;
      this.register.absorb({ index: this.#appliedThrough, data: next.data });
    }
  }

  async isLeader(): Promise<boolean> {
    return this.leader;
  }

  async leaderId(): Promise<number | null> {
    return this.leaderNode;
  }
}

function logFor(options: { stopAt?: number; timeoutMs?: number } = {}) {
  const register = new DecisionRegister();
  const port = new OneMemberLog(register, { stopAt: options.stopAt });
  const log = new RaftDecisionLog({ port, register, timeoutMs: options.timeoutMs ?? 1_000 });
  return { register, port, log };
}

describe('a decision through the log', () => {
  it('orders the first write on a key', async () => {
    const { log } = logFor();
    await expect(log.compareAndSet('quota', undefined, 60)).resolves.toEqual({ applied: true, value: 60, attempts: 1 });
  });

  it('refuses a stale expectation and answers with the value that won', async () => {
    const { log } = logFor();
    await log.compareAndSet('quota', undefined, 60);
    await expect(log.compareAndSet('quota', 0, 120)).resolves.toEqual({ applied: false, value: 60, attempts: 1 });
  });

  it('applies a write whose expectation matches, which is the other half of a comparison', async () => {
    const { log } = logFor();
    await log.compareAndSet('quota', undefined, 60);

    // The stale-expectation case above is the *losing* half. A predicate that always
    // answered "the key is absent" would refuse this write as well as that one and look
    // correct on every case that only ever loses.
    await expect(log.compareAndSet('quota', 60, 45)).resolves.toEqual({ applied: true, value: 45, attempts: 1 });
  });

  it('reads through the log, not from a copy', async () => {
    const { log, port } = logFor();
    await log.compareAndSet('quota', undefined, 60);
    await expect(log.read<number>('quota')).resolves.toBe(60);
    // A read is an entry: that is what makes it linearizable on an adapter that exposes
    // no ReadIndex round trip.
    expect(port.proposals.at(-1)?.data).toContain('"op":"read"');
  });

  it('answers a read of a key nobody wrote with undefined', async () => {
    const { log } = logFor();
    await expect(log.read('absent')).resolves.toBeUndefined();
  });

  it('proposes under the decision entry type, so a consumer can skip it', async () => {
    const { log, port } = logFor();
    await log.compareAndSet('quota', undefined, 60);
    expect(port.proposals[0]).toMatchObject({ type: 'extension-decision', command: 'extension-decision' });
    expect(port.proposals[0]!.msgId).toBe(JSON.parse(port.proposals[0]!.data).id);
  });

  it('refuses on a member that does not order, naming the leader', async () => {
    const { log, port } = logFor();
    port.leader = false;
    port.leaderNode = 2;
    const attempt = log.compareAndSet('quota', undefined, 60);
    await expect(attempt).rejects.toBeInstanceOf(DecisionNotOrderedByMemberError);
    await expect(attempt).rejects.toMatchObject({ code: NOT_ORDERED, key: 'quota', leaderId: 2 });
    await expect(attempt).rejects.toThrow(/the leader is 2/);
  });

  it('carries its own name, which is what a caller across a package boundary reads', async () => {
    const { log, port } = logFor();
    port.leader = false;

    // `instanceof` does not cross a package boundary and neither does the class: the name
    // is the only thing a caller in another package can discriminate by, and it is the
    // reason issue #5's G4 hurt — two classes, one name, and a field on a `cause`.
    await expect(log.compareAndSet('quota', undefined, 60)).rejects.toMatchObject({
      name: 'DecisionNotOrderedByMemberError',
    });
  });

  it('names the absence of a leader when it knows of none', async () => {
    const { log, port } = logFor();
    port.leader = false;
    port.leaderNode = null;
    await expect(log.read('quota')).rejects.toThrow(/knows of no leader/);
  });

  it('leaves no waiter behind when the proposal fails', async () => {
    const { log, port, register } = logFor();
    port.failProposal = new Error('no quorum');
    await expect(log.compareAndSet('quota', undefined, 60)).rejects.toThrow('no quorum');
    expect(register.state().waiting).toBe(0);
  });

  it('reports an entry that committed but was never applied as a fault, not a hang', async () => {
    const { log } = logFor({ stopAt: 0 });
    const attempt = log.compareAndSet('quota', undefined, 60);
    await expect(attempt).rejects.toThrow(/never applied/);
  });

  it('reports a decision the replica never answered', async () => {
    // A log that accepts the proposal and never applies it: the entry is in the log and
    // the caller must still be told something, because a request handler that waits
    // forever is a worse answer than an error.
    const register = new DecisionRegister();
    const port: DecisionReplicationPort = {
      proposeAt: async () => ({ index: 1, term: 1 }),
      waitForApplied: async () => undefined,
      isLeader: async () => true,
      leaderId: async () => 1,
    };
    const log = new RaftDecisionLog({ port, register, timeoutMs: 20 });
    await expect(log.compareAndSet('quota', undefined, 60)).rejects.toBeInstanceOf(DecisionTimeoutError);
    expect(register.state().waiting).toBe(0);
  });
});

describe('the ports', () => {
  it("forwards a group's calls, in the group's own vocabulary", async () => {
    const register = new DecisionRegister();
    const group = {
      proposeAt: vi.fn(async (entry: DecisionProposal) => {
        register.absorb({ index: 4, data: entry.data });
        return { index: 4, term: 2 };
      }),
      waitForApplied: vi.fn(async () => undefined),
      isLeader: vi.fn(async () => true),
      getLeader: vi.fn(async () => 4),
      // The barrier is the adapter's, and the group is what knows which adapter: a group
      // port that answered this itself would be a second definition of "current".
      getRaftAdapter: vi.fn(() => ({ readBarrier: async () => ({ proven: true, index: 9 }) })),
    };
    const port = raftGroupPort(group as unknown as RaftGroup);
    await expect(port.proposeAt({ msgId: 'a', command: 'c', type: 't', data: 'd' })).resolves.toEqual({
      index: 4,
      term: 2,
    });
    await expect(port.waitForApplied(4)).resolves.toBeUndefined();
    await expect(port.isLeader()).resolves.toBe(true);
    await expect(port.leaderId()).resolves.toBe(4);
    await expect(port.readBarrier?.()).resolves.toStrictEqual({ proven: true, index: 9 });
    expect(group.getRaftAdapter).toHaveBeenCalled();
  });

  it("reads an adapter's string position as a number", async () => {
    const adapter = {
      propose: vi.fn(async () => ({ index: '12', term: '3' })),
      getAppliedIndex: vi.fn(async () => 12),
      isLeader: vi.fn(async () => true),
      getLeader: vi.fn(async () => 1),
      readBarrier: vi.fn(async () => ({ proven: true, index: 12 })),
    };
    const port = raftAdapterPort(adapter as unknown as RaftAdapter);
    const position = await port.proposeAt({ msgId: 'a', command: 'c', type: 't', data: 'd' });
    expect(position).toStrictEqual({ index: 12, term: 3 });
    // The barrier is forwarded, not re-derived: the adapter is the only object that knows
    // who answered this node and when.
    await expect(port.readBarrier?.()).resolves.toStrictEqual({ proven: true, index: 12 });
    expect(adapter.readBarrier).toHaveBeenCalled();
    // `"12" <= "9"` is true; every comparison against a position has to be a number.
    expect(typeof position.index).toBe('number');
  });

  it("polls the adapter's watermark and gives up on a replica that stopped applying", async () => {
    let applied = 0;
    const adapter = {
      propose: vi.fn(async () => ({ index: '2', term: '1' })),
      getAppliedIndex: vi.fn(async () => applied),
      isLeader: vi.fn(async () => true),
      getLeader: vi.fn(async () => 1),
    };
    const port = raftAdapterPort(adapter as unknown as RaftAdapter, { appliedTimeoutMs: 30 });
    const waiting = port.waitForApplied(2);
    applied = 2;
    await expect(waiting).resolves.toBeUndefined();
    await expect(port.waitForApplied(9)).rejects.toThrow(/stopped applying short of it/);
    await expect(port.isLeader()).resolves.toBe(true);
    await expect(port.leaderId()).resolves.toBe(1);
  });

  it('a zero budget buys no second round trip, because the deadline is inclusive', async () => {
    // The check is an equality on purpose: with a zero budget the deadline is the
    // instant the first look finishes, and a `>` comparison would spend a 2 ms
    // sleep and a second read on a replica that was given no time at all. A
    // frozen clock pins that instant so neither comparison can pass by accident
    // when the runner's clock ticks between the two reads.
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const read = vi.fn(async () => 0);
      const adapter = {
        propose: vi.fn(async () => ({ index: '1', term: '1' })),
        getAppliedIndex: read,
        isLeader: vi.fn(async () => true),
        getLeader: vi.fn(async () => 1),
      };
      const port = raftAdapterPort(adapter as unknown as RaftAdapter, { appliedTimeoutMs: 0 });

      const waiting = port.waitForApplied(9);
      const refusal = expect(waiting).rejects.toThrow(/stopped applying short of it/);
      // A strict deadline comparison would schedule the 2 ms retry and then read
      // again at t=1010; advancing the frozen clock exposes that second look.
      await vi.advanceTimersByTimeAsync(10);
      await refusal;
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the deadline a decision waits under', () => {
  it('falls back to the default rather than to no deadline at all', async () => {
    const register = new DecisionRegister();
    // An apply that lands on the next macrotask, which is the only arrangement that can
    // tell the default apart from nothing: `setTimeout(fn, undefined)` fires at once, so a
    // fallback that became `undefined` would time out a decision that was answered. The
    // register's own timer is armed before this one exists, so the two are ordered.
    const port: DecisionReplicationPort = {
      async proposeAt(entry) {
        setTimeout(() => register.absorb({ index: 1, data: entry.data }), 0);
        return { index: 1, term: 1 };
      },
      async waitForApplied() {
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
      async isLeader() {
        return true;
      },
      async leaderId() {
        return 1;
      },
    };
    const log = new RaftDecisionLog({ port, register });

    await expect(log.compareAndSet('quota', undefined, 60)).resolves.toMatchObject({ applied: true });
  });
});

describe('the register and the log together', () => {
  it('keeps the entry that lost the comparison out of the value', async () => {
    const register = new DecisionRegister();
    const port = new OneMemberLog(register);
    const log = new RaftDecisionLog({ port, register });

    await log.compareAndSet('quota', undefined, 60);
    // Two callers, one expectation, two entries: the second is committed and refused,
    // which is the whole difference between this and a last-writer-wins register.
    const [left, right] = await Promise.all([log.compareAndSet('quota', 0, 120), log.compareAndSet('quota', 0, 180)]);
    expect([left.applied, right.applied]).toEqual([false, false]);
    expect(register.value('quota')).toBe(60);
  });

  it('serialises the proposal as the envelope the register reads back', () => {
    const encoded = encodeDecision({ id: 'a', op: 'cas', key: 'k', expectPresent: false, next: 1 });
    expect(JSON.parse(encoded)).toMatchObject({ __dbDecision: 1, id: 'a', op: 'cas', key: 'k', next: 1 });
  });
});
