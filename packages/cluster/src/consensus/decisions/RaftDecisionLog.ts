/**
 * The client half: an `IDecisionLog` whose ordering authority is a replicated log.
 *
 * A decision becomes an entry. That is the entire implementation, and it is the reason
 * the defect behind issue #4 disappears rather than becoming rarer: the comparison is not
 * something a client performs and hopes to be alone in, it is a position in a log that
 * every replica applies in the same order. Two members that both expect the same value
 * both get an answer, and exactly one of those answers is `applied`.
 *
 * What this costs is stated plainly rather than hidden: a decision is a write. A read is
 * a write too, because a read that does not go through the log is a read of a replica that
 * may be behind — which is the defect with better latency. A deployment that needs the
 * read path to be free needs a ReadIndex round trip wired to the adapter, which this
 * package does not expose yet; a barrier entry is the correct answer that is available
 * today, and it is the one shipped.
 *
 * @module consensus/decisions/RaftDecisionLog
 */

import { randomUUID } from 'node:crypto';

import type { DecisionOutcome, IDecisionLog } from '@agentix-e/db-extension';

import type { RaftAdapter } from '../core/RaftAdapter';
import type { RaftGroup } from '../core/RaftGroup';

import { DECISION_ENTRY_TYPE, encodeDecision, type DecisionOperation } from './DecisionCommand';
import { DecisionRegister } from './DecisionRegister';

/** The contract's refusal code. Spelled once here, asserted by name in the suite. */
export const NOT_ORDERED = 'E_NOT_ORDERED';

/**
 * This member cannot order a decision, and does not pretend it can.
 *
 * A locally invented order is the defect this interface exists to prevent, written with
 * more confidence: the deployment would keep granting while the log it believes it is
 * using is not the log that is ordering. Naming the leader is the actionable half — the
 * caller can retry there instead of guessing which member to ask.
 *
 * **`...ByMember` since IT-279**, and the suffix is the fix rather than a taste: this
 * package and `@agentix-e/db-node` each shipped a class named `DecisionNotOrderedError`,
 * one meaning "this member does not order" and one meaning "this store was asked and its log
 * refused". A caller caught the second and looked for `leaderId` on it, found `null`, and had
 * to unwrap a `cause` of the same name from another package — which is neither a field nor a
 * cast, and is the finding issue #5 recorded as G4. The federation's refusal was already
 * named `DecisionNotOrderedAtSiteError`, so the two producer-side refusals now say where the
 * ordering happens and the store's wrapper keeps the general name.
 */
export class DecisionNotOrderedByMemberError extends Error {
  readonly code = NOT_ORDERED;

  constructor(
    readonly key: string,
    readonly leaderId: number | null,
  ) {
    super(
      leaderId === null
        ? `this member does not order decisions and knows of no leader (key '${key}')`
        : `this member does not order decisions; the leader is ${leaderId} (key '${key}')`,
    );
    this.name = 'DecisionNotOrderedByMemberError';
  }
}

/**
 * A decision, as the consensus layer receives it.
 *
 * `command` is the package's own field for "what kind of application command is this"; a
 * decision carries its own name so that an engine's apply path, a CDC consumer or an
 * operator reading the log can tell one apart without parsing the payload.
 */
export interface DecisionProposal {
  readonly msgId: string;
  readonly command: string;
  readonly type: string;
  readonly data: string;
}

/**
 * What the log needs from the consensus layer, and nothing else.
 *
 * Four calls, all of which any replicated log has: submit an entry and say where it
 * landed, wait until this member has applied it, and answer whether this member is the one
 * that orders. A port rather than a direct dependency on `RaftGroup` so that a deployment
 * driving `RaftAdapter` directly — a single-shard process, an embedded host — can hand in
 * the same four functions instead of constructing a group it does not otherwise need.
 */
export interface DecisionReplicationPort {
  /** Submit an entry and report the position it committed at. */
  proposeAt(entry: DecisionProposal): Promise<{ index: number; term: number }>;
  /** Resolve once this member's replica has applied `index`. */
  waitForApplied(index: number): Promise<void>;
  /** Whether this member orders entries now. */
  isLeader(): Promise<boolean>;
  /** Who orders them, when this member does not. */
  leaderId(): Promise<number | null>;
}

export interface RaftDecisionLogOptions {
  readonly port: DecisionReplicationPort;
  readonly register: DecisionRegister;
  /**
   * How long a decision waits for its own entry before it is reported as unanswered.
   *
   * Not a consensus timeout: the entry has already committed when this starts counting.
   * It is the deadline for this member to apply what it committed, which is a fault to
   * report rather than a reason to hang a request handler.
   */
  readonly timeoutMs?: number;
}

/** The default apply deadline. One Raft tick plus the margin a loaded apply loop needs. */
export const DEFAULT_DECISION_TIMEOUT_MS = 5_000;

export class RaftDecisionLog implements IDecisionLog {
  readonly #port: DecisionReplicationPort;
  readonly #register: DecisionRegister;
  readonly #timeoutMs: number;

  constructor(options: RaftDecisionLogOptions) {
    this.#port = options.port;
    this.#register = options.register;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  }

  /**
   * What the log has ordered for a key, through the log.
   *
   * A follower refuses instead of answering from its own copy. The copy may be behind the
   * leader by entries this member has not applied yet, and a decision computed from a
   * stale value is the 180 this class exists to remove — arriving by a different road.
   */
  async read<T>(key: string): Promise<T | undefined> {
    const outcome = await this.#order({ op: 'read', key });
    return outcome.value as T | undefined;
  }

  /** Order `next` for `key` exactly when the log holds `expect`. */
  async compareAndSet<T>(key: string, expect: T | undefined, next: T): Promise<DecisionOutcome<T>> {
    return this.#order<T>({ op: 'cas', key, expectPresent: expect !== undefined, expect, next }) as Promise<
      DecisionOutcome<T>
    >;
  }

  async #order<T>(command: {
    op: DecisionOperation;
    key: string;
    expectPresent?: boolean;
    expect?: unknown;
    next?: unknown;
  }): Promise<DecisionOutcome<T>> {
    if (!(await this.#port.isLeader())) {
      // Asked only on the refusal path: a member that orders does not need to know who
      // else might have, and the extra round trip would sit in front of every decision.
      throw new DecisionNotOrderedByMemberError(command.key, await this.#port.leaderId());
    }

    const id = randomUUID();
    // Registered before the entry exists, so the apply that carries the answer always
    // finds a waiter. Registering afterwards would be a race in which the answer is
    // computed, no one is listening, and the caller waits for a promise nothing resolves.
    const pending = this.#register.expect<T>(id, this.#timeoutMs);
    try {
      const position = await this.#port.proposeAt({
        msgId: id,
        command: DECISION_ENTRY_TYPE,
        type: DECISION_ENTRY_TYPE,
        data: encodeDecision({
          id,
          op: command.op,
          key: command.key,
          expectPresent: command.expectPresent === true,
          expect: command.expect,
          next: command.next,
        }),
      });
      await this.#port.waitForApplied(position.index);
      return await pending.outcome;
    } catch (error) {
      pending.abandon();
      throw error;
    }
  }
}

/**
 * The port for a `RaftGroup`.
 *
 * `waitForApplied` is the group's own, which is the one that also accounts for decision
 * entries consumed by a {@link import("./DecisionReplica").DecisionReplica}.
 */
export function raftGroupPort(group: RaftGroup): DecisionReplicationPort {
  return {
    proposeAt: (entry) => group.proposeAt(entry),
    waitForApplied: (index) => group.waitForApplied(index),
    isLeader: () => group.isLeader(),
    leaderId: () => group.getLeader(),
  };
}

/**
 * The port for a bare `RaftAdapter`.
 *
 * For a host that owns one shard and drives the adapter itself. The position is returned
 * as numbers rather than the adapter's string form because every arithmetic on it is a
 * comparison with an index, and `"12" <= "9"` is true.
 */
export function raftAdapterPort(
  adapter: RaftAdapter,
  options: { appliedTimeoutMs?: number } = {},
): DecisionReplicationPort {
  const timeoutMs = options.appliedTimeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  return {
    proposeAt: async (entry) => {
      const committed = await adapter.propose(JSON.stringify(entry));
      return { index: Number(committed.index), term: Number(committed.term) };
    },
    waitForApplied: async (index) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if ((await adapter.getAppliedIndex()) >= index) return;
        if (Date.now() >= deadline) {
          throw new Error(`decision entry ${index} committed but this replica stopped applying short of it`);
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
    isLeader: () => adapter.isLeader(),
    leaderId: () => adapter.getLeader(),
  };
}
