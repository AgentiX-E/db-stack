/**
 * Engine-agnostic cross-group transaction coordinator (saga style).
 *
 * The coordinator is a pure state machine: it decides phase transitions and
 * remembers which participants reached which stage, while all side effects are
 * performed by the host through optional callback ports. It has no knowledge
 * of Raft, SQL or any storage engine. A missing or refusing port is a named
 * refusal (`E_CAPABILITY_GAP`, `E_PREPARE_REFUSED`, ...), never a silent
 * degradation to a partially applied transaction.
 *
 * Phase convention: `aborted` is the final phase of a failed prepare, and
 * `compensated` the final phase of a failed commit; `compensating` is the
 * transient rollback phase observable from compensation callbacks.
 */

/** Lifecycle of one cross-group transaction. */
export type TxnPhase = 'pending' | 'prepared' | 'committed' | 'aborted' | 'compensating' | 'compensated';

/** One unit of work owned by one consensus group. */
export interface TxnParticipant {
  groupId: string;
  opId: string;
}

/** Every effect is injected; each method is optional and synchronous. */
export interface ICrossGroupTxnPorts {
  prepare?(p: TxnParticipant): boolean;
  commit?(p: TxnParticipant): boolean;
  compensate?(p: TxnParticipant): boolean;
}

/** A snapshot of the coordinator's current state. */
export interface TxnOutcome {
  txnId: string;
  phase: TxnPhase;
  prepared: string[];
  committed: string[];
  aborted: string[];
  reason?: string;
}

export class CrossGroupTxn {
  private phase: TxnPhase = 'pending';
  private reason: string | undefined;
  private preparedParticipants: TxnParticipant[] = [];
  private committedParticipants: TxnParticipant[] = [];
  private readonly abortedIds: string[] = [];
  private readonly attemptedOps = new Set<string>();

  constructor(
    readonly txnId: string,
    private readonly ports: ICrossGroupTxnPorts = {},
  ) {}

  /** Reserve every participant; a failure rolls back everything prepared. */
  prepare(participants: TxnParticipant[]): TxnOutcome {
    if (this.phase === 'prepared') {
      return this.sameParticipants(participants) ? this.getOutcome() : this.refuse('E_INVALID_PHASE');
    }
    if (this.phase !== 'pending') {
      return this.refuse('E_INVALID_PHASE');
    }

    const prepare = this.ports.prepare?.bind(this.ports);
    if (prepare === undefined) {
      return this.rollback('E_CAPABILITY_GAP', 'aborted');
    }
    for (const participant of participants) {
      if (this.attemptedOps.has(participant.opId)) continue;
      this.attemptedOps.add(participant.opId);
      if (!prepare(participant)) {
        return this.rollback('E_PREPARE_REFUSED', 'aborted');
      }
      this.preparedParticipants.push(participant);
    }
    this.phase = 'prepared';
    return this.getOutcome();
  }

  /** Finalize every prepared participant; a failure compensates in reverse. */
  commit(): TxnOutcome {
    if (this.phase === 'committed') return this.getOutcome();
    if (this.phase === 'pending') return this.refuse('E_COMMIT_BEFORE_PREPARE');
    if (this.phase !== 'prepared') return this.refuse('E_INVALID_PHASE');

    const commit = this.ports.commit?.bind(this.ports);
    if (commit === undefined) {
      return this.rollback('E_CAPABILITY_GAP', 'compensated');
    }
    for (const participant of this.preparedParticipants) {
      if (!commit(participant)) {
        return this.rollback('E_COMMIT_REFUSED', 'compensated');
      }
      this.committedParticipants.push(participant);
    }
    this.phase = 'committed';
    return this.getOutcome();
  }

  getPhase(): TxnPhase {
    return this.phase;
  }

  /** Return a defensive snapshot so callers cannot mutate coordinator state. */
  getOutcome(): TxnOutcome {
    return {
      txnId: this.txnId,
      phase: this.phase,
      prepared: this.preparedParticipants.map((p) => p.opId),
      committed: this.committedParticipants.map((p) => p.opId),
      aborted: [...this.abortedIds],
      ...(this.reason !== undefined ? { reason: this.reason } : {}),
    };
  }

  /** Idempotency check: same opIds in the same order mean the same request. */
  private sameParticipants(participants: TxnParticipant[]): boolean {
    if (participants.length !== this.preparedParticipants.length) return false;
    return participants.every((p, i) => {
      const prepared = this.preparedParticipants[i];
      return prepared !== undefined && p.opId === prepared.opId;
    });
  }

  /** A refusal that reports a problem without changing state. */
  private refuse(reason: string): TxnOutcome {
    return { ...this.getOutcome(), reason };
  }

  /** Best-effort reverse compensation; the final phase records the failure. */
  private rollback(reason: string, finalPhase: 'aborted' | 'compensated'): TxnOutcome {
    this.phase = 'compensating';
    this.reason = reason;
    const compensate = this.ports.compensate?.bind(this.ports);
    let compensationFailure: string | undefined;

    if (compensate === undefined) {
      compensationFailure = 'E_CAPABILITY_GAP';
    } else {
      for (const participant of [...this.preparedParticipants].reverse()) {
        if (!compensate(participant)) {
          compensationFailure = 'E_COMPENSATION_REFUSED';
          continue;
        }
        this.preparedParticipants = this.preparedParticipants.filter((p) => p.opId !== participant.opId);
        this.committedParticipants = this.committedParticipants.filter((p) => p.opId !== participant.opId);
        this.abortedIds.push(participant.opId);
      }
    }
    if (compensationFailure !== undefined) {
      this.reason = compensationFailure;
    }
    this.phase = finalPhase;
    return this.getOutcome();
  }
}
