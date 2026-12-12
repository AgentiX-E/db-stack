/**
 * Moving one key's decision from the site that owns it to the site that will.
 *
 * A ring is a function of the site *set*, so adding or retiring a site moves keys. Every
 * moved key carries a history: the site that owns `orders:budget` holds "60 authorised", and
 * a new owner that starts from "nothing" grants another 60 — which is €120 of authorisation
 * produced by a configuration change rather than by traffic. The merge of two grants is not
 * a grant, and neither is the second 60.
 *
 * The fix is not replication. A decision's value is not the interesting part; the *place*
 * that orders it is, and a place can be handed over. Three steps, in one order, and the order
 * is the safety property:
 *
 *   1. **Quiesce at the old owner.** It stops answering for the key and reports what it last
 *      committed. Until it has stopped, anything copied is a value that may already be stale.
 *   2. **Adopt at the new owner.** The value becomes the new owner's starting point, and it
 *      starts from that value rather than from zero — without counting a decision, because a
 *      grant that was already authorised must not be authorised twice.
 *   3. **Change the ring** (the caller's step, after this function resolves). Until then every
 *      member still asks the old owner, which now refuses: the window is unavailable, not
 *      over-authorised.
 *
 * {@link migrateDecision} performs the first two and refuses to be talked out of their order.
 * A failure at either step leaves the key where it can still be found: `quiesce` failing means
 * nothing moved, and `adopt` failing is rolled back with `resume`, so the old owner serves the
 * budget it always had. A migration is retryable end to end, because all three port calls are
 * idempotent — the deployment implements them, so this module states the requirement instead
 * of hoping for it.
 *
 * What is deliberately not here: the ring change. Placement is a directory's answer, and a
 * function that both moved a key and changed the ring would be a function that had to know how
 * a deployment publishes configuration. Step 3 belongs to whoever owns that publication, and
 * it belongs *after* this resolves.
 *
 * @module decisions/DecisionMigration
 */

import { DecisionWireError } from './RemoteDecisionLog';

/** What a site last committed for a key — the thing that must survive a move. */
export interface DecisionSnapshot {
  /**
   * Whether the site holds anything at all for the key.
   *
   * Explicit, for the same reason `expectPresent` is: `null` is a value a decision may hold
   * (a released reservation), and "nothing" is not `null`. A move that could not tell them
   * apart would hand the new owner a starting point the old one never had.
   */
  readonly present: boolean;
  /** Present exactly when `present`; a held `null` is present and `null`. */
  readonly value?: unknown;
}

/** The code a refused move carries. Distinct from a refusal to order and from a wire fault. */
export const DECISION_MIGRATION_ERROR = 'E_DECISION_MIGRATION';

/** Which step of the move failed. `plan` is the move that was never attempted. */
export type DecisionMigrationStage = 'plan' | 'quiesce' | 'adopt' | 'resume';

/**
 * A key that did not move, and what is true of it now.
 *
 * `stage` is on the error rather than only in the message because the operator's next action
 * differs per stage: `quiesce` means retry the move, `adopt` with a successful resume means
 * the key is serving where it was, and `adopt` with a failed resume means a key is out of
 * service and someone has to do something. A single "migration failed" would make three
 * different situations look alike at exactly the moment they are being told apart.
 */
export class DecisionMigrationFailed extends Error {
  /** The code a deployment's alert greps for. */
  readonly code = DECISION_MIGRATION_ERROR;

  constructor(
    message: string,
    /** The step that failed. */
    readonly stage: DecisionMigrationStage,
    /** The key that did not move. */
    readonly key: string,
    /** The site that held it, or was to hold it. */
    readonly from: string,
    /** The site it was to move to. */
    readonly to: string,
    options?: { cause?: unknown },
  ) {
    super(`${DECISION_MIGRATION_ERROR}: ${message}`, options);
    this.name = 'DecisionMigrationFailed';
  }
}

/**
 * One site's cooperation in moving a key, implemented by the deployment.
 *
 * Three calls rather than a single `move`, because a single call would have to be implemented
 * by the deployment as these three in this order — and every deployment would get the order
 * wrong once, during an incident, on the key that mattered. The package owns the order; the
 * deployment owns the transport, as it does for {@link import('./RemoteDecisionLog').DecisionTransport}.
 *
 * **All three must be idempotent**, and `adopt` must not count as a decision: it restores a
 * starting value, it does not authorise a grant. A site that journalled the adopted value as
 * a fresh grant would make the move itself the second 60.
 */
export interface DecisionTransferPort {
  /**
   * Stop answering for `key` at `site`, and report what it last committed.
   *
   * Idempotent: asking twice returns the same snapshot, so a retried move does not read a
   * value that changed in between. After this resolves, `site` refuses every decision on the
   * key — including after a restart, or the move's safety would last only until the next one.
   */
  quiesce(site: string, key: string): Promise<DecisionSnapshot>;

  /**
   * Take `key` at `site` with `snapshot` as its starting point, without counting a decision.
   *
   * Idempotent: adopting the value it already holds changes nothing.
   */
  adopt(site: string, key: string, snapshot: DecisionSnapshot): Promise<void>;

  /**
   * Put a quiesced `key` back into service at `site`, holding what it held before.
   *
   * Used to roll back an `adopt` that failed. Idempotent: resuming a serving key is a no-op.
   */
  resume(site: string, key: string): Promise<void>;
}

/**
 * A snapshot, validated.
 *
 * The same statement the wire makes, in the same shape, because a move usually crosses the
 * wire and a snapshot that lost its `present` flag would become `{ value: undefined }` — which
 * the new owner would read as a held value and compare against.
 */
export function decodeDecisionSnapshot(reply: unknown, what = 'snapshot'): DecisionSnapshot {
  if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
    throw new DecisionWireError(`${what} is not an object: ${JSON.stringify(reply)}`);
  }
  const record = reply as Record<string, unknown>;
  if (typeof record.present !== 'boolean') {
    throw new DecisionWireError(`${what} has no boolean 'present' (got ${JSON.stringify(record.present)})`);
  }
  if (record.present === false) {
    // A snapshot that says "nothing" and carries something is a snapshot whose two halves were
    // written by different versions of the sender. Preferring either one would be a guess.
    if ('value' in record) {
      throw new DecisionWireError(`${what} says 'present: false' and carries a 'value'`);
    }
    return { present: false };
  }
  if (!('value' in record)) {
    // "Present, with no value" is not a state this port has: `undefined` *is* absence, so a
    // present key holds something, and `null` is one of the things it may hold.
    throw new DecisionWireError(`${what} says 'present: true' and carries no 'value'`);
  }
  return { present: true, value: record.value };
}

/** The move to make: one key, from the site that holds it to the site that will. */
export interface DecisionMove {
  /** The key whose history is moving. */
  readonly key: string;
  /** The site that owns it now. */
  readonly from: string;
  /** The site that owns it after the ring changes. */
  readonly to: string;
  /** The deployment's implementation of the three steps. */
  readonly transfer: DecisionTransferPort;
}

/**
 * Hand `key` from `from` to `to`, and answer with the value that survived.
 *
 * Resolving means the new owner holds the old owner's value and the old owner refuses the
 * key. It does **not** mean callers route to the new owner yet: the ring change is the
 * caller's next statement, and until it happens the key is unavailable rather than doubled.
 *
 * On failure the key is left where it can still be found — untouched if `quiesce` failed, and
 * resumed at `from` if `adopt` failed — and the error says which of those happened.
 */
export async function migrateDecision(move: DecisionMove): Promise<DecisionSnapshot> {
  const { key, from, to, transfer } = move;

  if (from === to) {
    // Not a harmless no-op: a deployment computes `from` from the current ring and `to` from
    // the next one, and getting them equal means one of the two is wrong. Copying a key onto
    // itself while callers are still routed there is a move that looks done and is not.
    throw new DecisionMigrationFailed(
      `site '${from}' already owns '${key}', so there is nothing to move`,
      'plan',
      key,
      from,
      to,
    );
  }

  let snapshot: DecisionSnapshot;
  try {
    snapshot = decodeDecisionSnapshot(await transfer.quiesce(from, key), `quiesce reply from '${from}'`);
  } catch (cause) {
    if (cause instanceof DecisionMigrationFailed) throw cause;
    // Nothing moved: the old owner never stopped, so it is still the owner and still serving.
    throw new DecisionMigrationFailed(
      `site '${from}' did not give up '${key}'; the key is still served there`,
      'quiesce',
      key,
      from,
      to,
      { cause },
    );
  }

  try {
    await transfer.adopt(to, key, snapshot);
  } catch (cause) {
    // The rollback is the difference between a refused move and an outage. It is attempted
    // unconditionally, and its own failure is reported rather than replacing the first one:
    // "adopt failed and the key is out of service" is a different page than "adopt failed".
    try {
      await transfer.resume(from, key);
    } catch (resumeCause) {
      throw new DecisionMigrationFailed(
        `site '${to}' did not take '${key}' and site '${from}' did not take it back: the key is out of service`,
        'resume',
        key,
        from,
        to,
        { cause: new AggregateError([cause, resumeCause], 'adopt and resume both failed') },
      );
    }
    throw new DecisionMigrationFailed(
      `site '${to}' did not take '${key}'; site '${from}' is serving it again`,
      'adopt',
      key,
      from,
      to,
      { cause },
    );
  }

  return snapshot;
}
