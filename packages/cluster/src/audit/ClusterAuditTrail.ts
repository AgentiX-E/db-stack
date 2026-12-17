/**
 * The client half of a replicated audit trail.
 *
 * An audit append becomes an entry in the replicated log, and the register on every
 * replica assigns its global LSN, seals it into its writer's chain and answers duplicate
 * idempotency keys. An append is answered only after this member has applied the entry
 * the leader committed, so an audit event reported as recorded is an event that survived
 * the quorum; a retry with the same key resolves to the original LSN on every replica.
 *
 * Reads are answered from this member's applied state, after reaching the read barrier
 * when the port can prove one. `verify()` recomputes the chains, the global order and any
 * supplied anchor floors or external anchors from the stored entries.
 *
 * @module audit/ClusterAuditTrail
 */

import { randomUUID } from 'node:crypto';

import type { ChainHead } from '@agentix-e/db-node/audit';
import type { AuditEntry } from '@agentix-e/db-node/core/types';

import type { RaftAdapter, ReadProof } from '../consensus/core/RaftAdapter';
import type { RaftGroup } from '../consensus/core/RaftGroup';

import { AUDIT_ENTRY_TYPE, encodeAudit, type AuditEntryDraft } from './AuditCommand';
import { projectAudit, type AuditProjection, type AuditProjectionOptions } from './AuditProjection';
import {
  AuditRegister,
  type AuditCarrierVerification,
  type AuditEnvelope,
  type AuditRegisterState,
  type AuditVerifyOptions,
} from './AuditRegister';

/** The refusal code for a member that does not order appends. */
export const AUDIT_NOT_ORDERED = 'E_AUDIT_NOT_ORDERED';

/** The refusal code for a replayed key carrying a different payload. */
export const AUDIT_KEY_CONFLICT = 'E_AUDIT_KEY_CONFLICT';

/** The refusal code for a command below the epoch watermark. */
export const AUDIT_EPOCH_STALE = 'E_AUDIT_EPOCH_STALE';

/** The refusal code for a causal parent that is not an earlier committed hash. */
export const AUDIT_CAUSAL_MISSING = 'E_AUDIT_CAUSAL_MISSING';

/** This member cannot order an append, and names the leader to retry at. */
export class AuditNotOrderedByMemberError extends Error {
  readonly code = AUDIT_NOT_ORDERED;

  constructor(
    readonly writer: string,
    readonly leaderId: number | null,
  ) {
    super(
      leaderId === null
        ? `this member does not order audit appends and knows of no leader (writer '${writer}')`
        : `this member does not order audit appends; the leader is ${leaderId} (writer '${writer}')`,
    );
    this.name = 'AuditNotOrderedByMemberError';
  }
}

/** A key reused for a different event: refused rather than overwriting or appending. */
export class AuditKeyConflictError extends Error {
  readonly code = AUDIT_KEY_CONFLICT;

  constructor(
    readonly idempotencyKey: string,
    readonly writer: string,
  ) {
    super(`audit idempotency key '${idempotencyKey}' already names a different event for writer '${writer}'`);
    this.name = 'AuditKeyConflictError';
  }
}

/** A command carrying an epoch older than one already applied. */
export class AuditEpochStaleError extends Error {
  readonly code = AUDIT_EPOCH_STALE;

  constructor(
    readonly epoch: number,
    readonly currentEpoch: number,
  ) {
    super(`audit command epoch ${epoch} is stale; the register is at epoch ${currentEpoch}`);
    this.name = 'AuditEpochStaleError';
  }
}

/** A causal parent that names no earlier committed hash. */
export class AuditCausalParentError extends Error {
  readonly code = AUDIT_CAUSAL_MISSING;

  constructor(readonly causalParentHash: string) {
    super(`audit causal parent ${causalParentHash} is not an earlier committed entry`);
    this.name = 'AuditCausalParentError';
  }
}

/** An audit append, as the consensus layer receives it. */
export interface AuditProposal {
  readonly msgId: string;
  readonly command: string;
  readonly type: string;
  readonly data: string;
}

/** The input to one append. */
export interface AuditAppendInput {
  /** The chain the entry belongs to (`platform`, `tenant/<id>`, ...). */
  readonly writer: string;
  readonly idempotencyKey: string;
  /** The entry fields, without a chain link. */
  readonly entry: AuditEntryDraft;
  /** The chain hash of an earlier committed entry, or `null`. */
  readonly causalParentHash?: string | null;
  /** Leadership epoch, default 0. */
  readonly epoch?: number;
}

/** The answer to one append. */
export interface AuditAppendResult {
  readonly envelope: AuditEnvelope;
  /** True when the key already named this exact event and nothing new was appended. */
  readonly duplicate: boolean;
}

/**
 * What the trail needs from the consensus layer, and nothing else.
 */
export interface AuditReplicationPort {
  /** Submit an entry and report the position it committed at. */
  proposeAt(entry: AuditProposal): Promise<{ index: number; term: number }>;
  /** Resolve once this member's replica has applied `index`. */
  waitForApplied(index: number): Promise<void>;
  /** Whether this member orders entries now. */
  isLeader(): Promise<boolean>;
  /** Who orders them, when this member does not. */
  leaderId(): Promise<number | null>;
  /** Whether this member may answer a read from its own state, and the index to reach. */
  readBarrier?(): Promise<ReadProof>;
}

/** The contract a replicated audit trail publishes. */
export interface IAuditCarrier {
  append(input: AuditAppendInput): Promise<AuditAppendResult>;
  entry(lsn: number): Promise<AuditEnvelope | undefined>;
  range(fromLsn: number, toLsn?: number): Promise<AuditEnvelope[]>;
  entries(): Promise<AuditEntry[]>;
  head(writer: string): Promise<ChainHead | undefined>;
  heads(): Promise<ChainHead[]>;
  verify(options?: AuditVerifyOptions): Promise<AuditCarrierVerification>;
  /** Deterministic read-model projection through an LSN, answered after the barrier. */
  project(options?: AuditProjectionOptions): Promise<AuditProjection>;
  state(): AuditRegisterState;
}

export interface ClusterAuditTrailOptions {
  readonly port: AuditReplicationPort;
  readonly register: AuditRegister;
  /** How long an append waits for its own entry to be applied. */
  readonly timeoutMs?: number;
}

/** The default apply deadline. */
export const DEFAULT_AUDIT_TIMEOUT_MS = 5_000;

export class ClusterAuditTrail implements IAuditCarrier {
  readonly #port: AuditReplicationPort;
  readonly #register: AuditRegister;
  readonly #timeoutMs: number;

  constructor(options: ClusterAuditTrailOptions) {
    this.#port = options.port;
    this.#register = options.register;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS;
  }

  /**
   * Append one audit event.
   *
   * The answer — LSN, sealed entry, duplicate flag — is the one every replica computed
   * when it applied the entry. A key reused with a different draft is refused by name.
   */
  async append(input: AuditAppendInput): Promise<AuditAppendResult> {
    if (!(await this.#port.isLeader())) {
      throw new AuditNotOrderedByMemberError(input.writer, await this.#port.leaderId());
    }
    const id = randomUUID();
    const epoch = input.epoch ?? 0;
    const causalParentHash = input.causalParentHash ?? null;
    const pending = this.#register.expect(id, this.#timeoutMs);
    try {
      const position = await this.#port.proposeAt({
        msgId: id,
        command: AUDIT_ENTRY_TYPE,
        type: AUDIT_ENTRY_TYPE,
        data: encodeAudit({
          id,
          op: 'append',
          writer: input.writer,
          idempotencyKey: input.idempotencyKey,
          causalParentHash,
          epoch,
          entry: input.entry,
        }),
      });
      await this.#port.waitForApplied(position.index);
      const answer = await pending.answer;
      if (!answer.ok) {
        if (answer.code === 'E_AUDIT_KEY_CONFLICT') throw new AuditKeyConflictError(input.idempotencyKey, input.writer);
        if (answer.code === 'E_AUDIT_EPOCH_STALE') throw new AuditEpochStaleError(epoch, answer.currentEpoch);
        // The register only answers this code for a command that carried a parent.
        throw new AuditCausalParentError(causalParentHash!);
      }
      return { envelope: answer.envelope, duplicate: answer.duplicate };
    } catch (error) {
      pending.abandon();
      throw error;
    }
  }

  /** One committed envelope by LSN. */
  async entry(lsn: number): Promise<AuditEnvelope | undefined> {
    await this.#barrier();
    return this.#register.envelope(lsn);
  }

  /** Committed envelopes from `fromLsn` through `toLsn` inclusive. */
  async range(fromLsn: number, toLsn?: number): Promise<AuditEnvelope[]> {
    await this.#barrier();
    return this.#register.range(fromLsn, toLsn);
  }

  /** All committed entries in LSN order, ready for `verifyTrail`. */
  async entries(): Promise<AuditEntry[]> {
    await this.#barrier();
    return this.#register.entries();
  }

  /** One writer's chain head. */
  async head(writer: string): Promise<ChainHead | undefined> {
    await this.#barrier();
    return this.#register.head(writer);
  }

  /** Every writer's chain head, sorted by writer. */
  async heads(): Promise<ChainHead[]> {
    await this.#barrier();
    return this.#register.heads();
  }

  /** Verify chains, global order and anchors. */
  async verify(options?: AuditVerifyOptions): Promise<AuditCarrierVerification> {
    await this.#barrier();
    return this.#register.verify(options);
  }

  /** Project the committed envelopes through an LSN; every replica answers the same digest. */
  async project(options: AuditProjectionOptions = {}): Promise<AuditProjection> {
    await this.#barrier();
    return projectAudit(this.#register.range(1), options);
  }

  /** What this replica's register has consumed. */
  state(): AuditRegisterState {
    return this.#register.state();
  }

  async #barrier(): Promise<void> {
    const proof = await this.#port.readBarrier?.();
    if (proof?.proven === true) await this.#port.waitForApplied(proof.index);
  }
}

/** The port for a `RaftGroup`. */
export function raftGroupAuditPort(group: RaftGroup): AuditReplicationPort {
  return {
    proposeAt: (entry) => group.proposeAt(entry),
    waitForApplied: (index) => group.waitForApplied(index),
    isLeader: () => group.isLeader(),
    leaderId: () => group.getLeader(),
    readBarrier: () => group.getRaftAdapter().readBarrier(),
  };
}

/** The port for a bare `RaftAdapter`. */
export function raftAdapterAuditPort(
  adapter: RaftAdapter,
  options: { appliedTimeoutMs?: number } = {},
): AuditReplicationPort {
  const timeoutMs = options.appliedTimeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS;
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
          throw new Error(`audit entry ${index} committed but this replica stopped applying short of it`);
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
    isLeader: () => adapter.isLeader(),
    leaderId: () => adapter.getLeader(),
    readBarrier: () => adapter.readBarrier(),
  };
}
