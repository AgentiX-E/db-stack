/**
 * IT-280 — the read that proved itself, and the barrier that used to be a comment.
 *
 * `RaftAdapter.readBarrier()` was declared `async (): Promise<void>` with an empty body and
 * the comment "@agentix-e/db-raft-core guarantees linearizable reads natively". Three user
 * documents told a reader to `await adapter.readBarrier()` and then read from a follower,
 * "safe if the follower is in the same position" — so the method's whole effect was to
 * return `undefined` slightly later. Nothing failed, because a barrier that does nothing is
 * indistinguishable from a barrier that had nothing to do.
 *
 * The decision log is where that matters most: a `read` of a quota whose two replicas
 * disagree is the 180 the decision layer exists to remove. So the barrier now has to *say*
 * something — the index a reader must have applied, or `null` for "I cannot prove it" — and
 * this suite is the two halves of that sentence:
 *
 *   - the log consumes it: a read at a proven index proposes nothing and answers from the
 *     register; a read without one is ordered exactly as before;
 *   - the adapter produces it: a lease shorter than the shortest election timeout, or
 *     `null` (IT-281).
 *
 * The port below is a one-member log that can apply entries on demand, so "the read waited"
 * is measured by which value it saw rather than by a call count.
 */

import { describe, expect, it } from 'vitest';

import {
  DecisionNotOrderedByMemberError,
  DecisionRegister,
  NOT_ORDERED,
  RaftDecisionLog,
  encodeDecision,
} from '../../consensus/decisions';
import type { DecisionProposal, DecisionReplicationPort } from '../../consensus/decisions';
import type { ReadProof } from '../../consensus/core/RaftAdapter';

/**
 * A `cas` entry, as an apply path would see it.
 *
 * `expect` absent means "expect the key to be absent", which is how the first write on a
 * key is spelled — and the difference between a seed that lands and one that is refused as
 * a stale expectation, which is exactly the distinction a later entry has to express.
 */
function casEntry(index: number, key: string, next: unknown, expect?: unknown): { index: number; data: string } {
  return {
    index,
    data: encodeDecision({ id: `seed-${index}`, op: 'cas', key, expectPresent: expect !== undefined, expect, next }),
  };
}

/**
 * A log whose freshness is a value the case sets.
 *
 * `readBarrier` answers exactly what the case configured — a proven index, an unproven
 * reason, or a throw — because the property under test is the log's behaviour *given* a
 * proof, not the adapter's ability to produce one. `applied` is the index this port claims to have applied; a
 * `waitForApplied` above it applies the queued entries first, which is how a read that
 * waited can be told apart from a read that did not.
 */
class ProvableLog implements DecisionReplicationPort {
  barrier: ReadProof = { proven: false, reason: 'no-lease' };
  barrierFails: Error | null = null;
  leader = true;
  leaderNode: number | null = 1;
  /** Entries this port will apply when asked to wait for one of their indices. */
  readonly pending: Array<{ index: number; data: string }> = [];
  readonly proposed: DecisionProposal[] = [];
  readonly waited: number[] = [];
  applied = 0;

  /** The length of the log this port represents, so a seed and a proposal never share a position. */
  #length = 0;

  constructor(readonly register: DecisionRegister) {}

  /** Put an entry this member has already applied in the log. */
  seed(entry: { index: number; data: string }): void {
    this.pending.push(entry);
    this.register.absorb(entry);
    this.applied = Math.max(this.applied, entry.index);
    this.#length = Math.max(this.#length, entry.index);
  }

  async proposeAt(entry: DecisionProposal): Promise<{ index: number; term: number }> {
    this.proposed.push(entry);
    // Queued, not applied: a real proposal is applied by the apply path, which the wait
    // below represents. Applying here would make `waitForApplied` a formality and let a
    // read that never waited look identical to one that did.
    const index = ++this.#length;
    this.pending.push({ index, data: entry.data });
    return { index, term: 1 };
  }

  async waitForApplied(index: number): Promise<void> {
    this.waited.push(index);
    for (const entry of this.pending.filter(
      (candidate) => candidate.index > this.applied && candidate.index <= index,
    )) {
      this.register.absorb(entry);
      this.applied = entry.index;
    }
    if (this.applied < index) throw new Error(`index ${index} was never applied here (stalled at ${this.applied})`);
  }

  async isLeader(): Promise<boolean> {
    return this.leader;
  }

  async leaderId(): Promise<number | null> {
    return this.leaderNode;
  }

  async readBarrier(): Promise<ReadProof> {
    if (this.barrierFails !== null) throw this.barrierFails;
    return this.barrier;
  }
}

/** The same port with the barrier method absent, which is the previous contract. */
class OrderedOnlyLog implements DecisionReplicationPort {
  readonly proposed: DecisionProposal[] = [];

  constructor(readonly register: DecisionRegister) {}

  async proposeAt(entry: DecisionProposal): Promise<{ index: number; term: number }> {
    this.proposed.push(entry);
    // Applied at the position it committed at, before the wait returns: this port is the
    // "no barrier" arrangement, and the only property it must have is that the read is
    // ordered through an entry.
    this.register.absorb({ index: this.proposed.length, data: entry.data });
    return { index: this.proposed.length, term: 1 };
  }

  async waitForApplied(): Promise<void> {
    // The read's own entry is applied by `proposeAt` above; nothing to wait for.
  }

  async isLeader(): Promise<boolean> {
    return true;
  }

  async leaderId(): Promise<number | null> {
    return 1;
  }
}

function provable(): { register: DecisionRegister; port: ProvableLog; log: RaftDecisionLog } {
  const register = new DecisionRegister();
  const port = new ProvableLog(register);
  return { register, port, log: new RaftDecisionLog({ port, register, timeoutMs: 200 }) };
}

describe('a read at a proven index', () => {
  it('answers from the register and proposes nothing', async () => {
    const { port, log } = provable();
    port.seed(casEntry(1, 'quota', 60));
    port.applied = 1;
    port.barrier = { proven: true, index: 1 };

    await expect(log.read<number>('quota')).resolves.toBe(60);
    // The whole point: a read that proved its freshness is not an entry. One proposal here
    // would be one log position, one fsync and one replication round trip for a number the
    // caller could have had from state it already held.
    expect(port.proposed).toEqual([]);
    expect(port.waited).toEqual([1]);
  });

  it('waits for the index before it answers, so a registration that is behind is not read', async () => {
    const { port, log } = provable();
    port.seed(casEntry(1, 'quota', 60));
    port.applied = 1;
    // A newer decision is in the log but not yet applied here: the barrier names it, and a
    // read that answered before the wait would report the value this member is about to
    // replace.
    port.pending.push(casEntry(2, 'quota', 45, 60));
    port.barrier = { proven: true, index: 2 };

    await expect(log.read<number>('quota')).resolves.toBe(45);
    expect(port.waited).toEqual([2]);
    expect(port.proposed).toEqual([]);
  });

  it('lets a follower answer, because the barrier is what made it current', async () => {
    const { port, log } = provable();
    port.seed(casEntry(7, 'quota', 45));
    port.applied = 7;
    port.barrier = { proven: true, index: 7 };
    port.leader = false;
    port.leaderNode = 2;

    await expect(log.read<number>('quota')).resolves.toBe(45);
    expect(port.proposed).toEqual([]);
  });

  it('answers `undefined` for a key nobody has ordered, without an entry', async () => {
    const { port, log } = provable();
    port.barrier = { proven: true, index: 3 };
    port.applied = 3;

    await expect(log.read('unknown')).resolves.toBeUndefined();
    expect(port.proposed).toEqual([]);
  });
});

describe('a read with no proof', () => {
  it('is ordered through the log when the barrier answers null', async () => {
    const { port, log } = provable();
    port.seed(casEntry(1, 'quota', 60));
    port.applied = 1;
    port.barrier = { proven: false, reason: 'no-lease' };

    await expect(log.read<number>('quota')).resolves.toBe(60);
    expect(port.proposed).toHaveLength(1);
    expect(JSON.parse(port.proposed[0]!.data)).toMatchObject({ op: 'read', key: 'quota' });
  });

  it('is ordered when the port has no barrier at all', async () => {
    const register = new DecisionRegister();
    const port = new OrderedOnlyLog(register);
    const log = new RaftDecisionLog({ port, register, timeoutMs: 200 });

    await expect(log.read('quota')).resolves.toBeUndefined();
    expect(port.proposed).toHaveLength(1);
  });

  it('is refused on a member that cannot order, naming the leader', async () => {
    const { port, log } = provable();
    port.barrier = { proven: false, reason: 'no-lease' };
    port.leader = false;
    port.leaderNode = 3;

    const failure = await log.read('quota').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DecisionNotOrderedByMemberError);
    expect((failure as DecisionNotOrderedByMemberError).code).toBe(NOT_ORDERED);
    expect((failure as DecisionNotOrderedByMemberError).leaderId).toBe(3);
    expect(port.proposed).toEqual([]);
  });
});

describe('a proof that could not be honoured', () => {
  it('is the answer when the barrier itself fails, rather than a reason to order', async () => {
    const { port, log } = provable();
    port.barrierFails = new Error('quorum evidence unavailable');

    await expect(log.read('quota')).rejects.toThrow('quorum evidence unavailable');
    // Falling back to an entry here would hide a node that cannot count its own cluster
    // behind a slightly slower read.
    expect(port.proposed).toEqual([]);
  });

  it('is the answer when the index never applies here, and no stale value is substituted', async () => {
    const { port, log } = provable();
    port.seed(casEntry(1, 'quota', 60));
    port.applied = 1;
    port.barrier = { proven: true, index: 9 };

    await expect(log.read('quota')).rejects.toThrow(/index 9 was never applied here/);
    expect(port.proposed).toEqual([]);
  });
});
