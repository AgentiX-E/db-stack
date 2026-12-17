/**
 * The read model over a replicated audit trail: a deterministic summary at an LSN.
 *
 * A control plane asks the audit trail questions that are counts, not lines — how many
 * freezes succeeded, which refusal codes appeared, how far each writer's chain has come.
 * Folding those answers by scanning the trail in every consumer is how two consumers end
 * up disagreeing about the same LSN. This module makes the fold a pure function of the
 * committed envelopes up to a position: no clock, no random value, no I/O, and every
 * string label comes from a closed set so an unexpected operation or refusal code folds
 * into `other` instead of creating an unbounded key space.
 *
 * The digest covers the whole projection body in canonical JSON under its own domain
 * separator. Two nodes that hold the same envelopes through the same LSN produce the same
 * bytes and the same digest; a node holding different history produces a different one.
 *
 * @module audit/AuditProjection
 */

import { canonicalJson, chainDigest, type ChainHead } from '@agentix-e/db-node/audit';

import type { AuditEnvelope } from './AuditRegister';

/** Layout version of a projection body. */
export const AUDIT_PROJECTION_VERSION = 1;

/** Domain separator hashed in front of every projection body. */
export const AUDIT_PROJECTION_DOMAIN = 'db-cluster/audit/projection/v1';

/** Operations a control plane knows by name; anything else is counted as `other`. */
export const PROJECTION_OPERATIONS = ['compile', 'freeze', 'propose', 'approve', 'execute', 'replan'] as const;

/** Audit results the entry type allows; an unexpected value folds into `other`. */
export const PROJECTION_RESULTS = ['success', 'failure', 'denied'] as const;

/** Refusal codes the audit carrier names; anything else is counted as `other`. */
export const PROJECTION_REJECT_CODES = [
  'E_AUDIT_KEY_CONFLICT',
  'E_AUDIT_EPOCH_STALE',
  'E_AUDIT_CAUSAL_MISSING',
  'E_AUDIT_NOT_ORDERED',
  'E_AUDIT_TIMEOUT',
] as const;

export type ProjectionOperation = (typeof PROJECTION_OPERATIONS)[number];
export type ProjectionResult = (typeof PROJECTION_RESULTS)[number];
export type ProjectionRejectCode = (typeof PROJECTION_REJECT_CODES)[number];
export type ProjectionOperationLabel = ProjectionOperation | 'other';
export type ProjectionResultLabel = ProjectionResult | 'other';
export type ProjectionRejectLabel = ProjectionRejectCode | 'other';

/** One generation label and how many included entries named it. */
export interface AuditGenerationCount {
  readonly generation: number;
  readonly count: number;
}

/** Why a projection could not be computed. */
export type AuditProjectionFailure = 'range' | 'order' | 'entry';

export class AuditProjectionError extends Error {
  readonly code: 'E_AUDIT_PROJECTION_RANGE' | 'E_AUDIT_PROJECTION_ORDER' | 'E_AUDIT_PROJECTION_ENTRY';

  constructor(
    readonly reason: AuditProjectionFailure,
    detail: string,
  ) {
    super(detail);
    this.name = 'AuditProjectionError';
    this.code =
      reason === 'range'
        ? 'E_AUDIT_PROJECTION_RANGE'
        : reason === 'order'
          ? 'E_AUDIT_PROJECTION_ORDER'
          : 'E_AUDIT_PROJECTION_ENTRY';
  }
}

/** What a projection covers. */
export interface AuditProjectionOptions {
  /** Include envelopes through this LSN; defaults to every supplied envelope. */
  readonly upTo?: number;
}

/** The deterministic summary of a trail through an LSN. */
export interface AuditProjection {
  readonly version: 1;
  /** The last LSN included; 0 for an empty trail. */
  readonly lsn: number;
  /** Envelopes included (equals `lsn`). */
  readonly entries: number;
  readonly operations: Readonly<Record<ProjectionOperationLabel, number>>;
  readonly results: Readonly<Record<ProjectionResultLabel, number>>;
  readonly rejectCodes: Readonly<Record<ProjectionRejectLabel, number>>;
  /** Generations named by included entries, sorted ascending. */
  readonly generations: readonly AuditGenerationCount[];
  /** Included entries whose details carried no non-negative integer generation. */
  readonly ungenerated: number;
  /** Each writer's chain head at this LSN, sorted by writer. */
  readonly heads: readonly ChainHead[];
  /** Domain-separated SHA-256 over the canonical projection body. */
  readonly digest: string;
}

const HEX_DIGEST = /^[0-9a-f]{64}$/;

function zeroed<K extends string>(keys: readonly K[]): Record<K | 'other', number> {
  const counts = { other: 0 } as Record<K | 'other', number>;
  for (const key of keys) counts[key] = 0;
  return counts;
}

function labelOf<K extends string>(keys: readonly K[], value: string): K | 'other' {
  return (keys as readonly string[]).includes(value) ? (value as K) : 'other';
}

/**
 * Project the committed envelopes up to `upTo`.
 *
 * The input must be a contiguous trail starting at LSN 1, which is what an `AuditRegister`
 * and a `ClusterAuditTrail` always hand over. `upTo` must name an LSN the list reaches.
 */
export function projectAudit(
  envelopes: readonly AuditEnvelope[],
  options: AuditProjectionOptions = {},
): AuditProjection {
  const limit = options.upTo ?? envelopes.length;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new AuditProjectionError('range', `audit projection upTo ${String(limit)} is not a non-negative integer`);
  }
  if (limit > envelopes.length) {
    throw new AuditProjectionError(
      'range',
      `audit projection upTo ${limit} is past the supplied trail of ${envelopes.length} envelopes`,
    );
  }
  for (let i = 0; i < envelopes.length; i += 1) {
    if (envelopes[i]!.lsn !== i + 1) {
      throw new AuditProjectionError(
        'order',
        `audit projection expects contiguous LSNs; envelope ${i + 1} has ${String(envelopes[i]!.lsn)}`,
      );
    }
  }

  const operations = zeroed(PROJECTION_OPERATIONS);
  const results = zeroed(PROJECTION_RESULTS);
  const rejectCodes = zeroed(PROJECTION_REJECT_CODES);
  const generationCounts = new Map<number, number>();
  let ungenerated = 0;
  const heads = new Map<string, { seq: number; hash: string }>();

  for (let i = 0; i < limit; i += 1) {
    const { entry } = envelopes[i]!;
    const link = entry.chain;
    if (
      link === undefined ||
      typeof link.writer !== 'string' ||
      link.writer.length === 0 ||
      typeof link.seq !== 'number' ||
      !Number.isInteger(link.seq) ||
      link.seq < 1 ||
      typeof link.hash !== 'string' ||
      !HEX_DIGEST.test(link.hash)
    ) {
      throw new AuditProjectionError(
        'entry',
        `audit projection at LSN ${i + 1} has an entry without a valid chain link`,
      );
    }
    operations[labelOf(PROJECTION_OPERATIONS, entry.operation)] += 1;
    results[labelOf(PROJECTION_RESULTS, entry.result)] += 1;

    const details = entry.details;
    if (details !== undefined) {
      const rejectCode = details['rejectCode'];
      if (typeof rejectCode === 'string') rejectCodes[labelOf(PROJECTION_REJECT_CODES, rejectCode)] += 1;
      const generation = details['generation'];
      if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0) {
        generationCounts.set(generation, (generationCounts.get(generation) ?? 0) + 1);
      } else {
        ungenerated += 1;
      }
    } else {
      ungenerated += 1;
    }
    heads.set(link.writer, { seq: link.seq, hash: link.hash });
  }

  const generations: AuditGenerationCount[] = [...generationCounts.keys()]
    .sort((a, b) => a - b)
    .map((generation) => ({ generation, count: generationCounts.get(generation)! }));
  const chainHeads: ChainHead[] = [...heads.keys()].sort().map((writer) => ({ writer, ...heads.get(writer)! }));

  const body = {
    version: AUDIT_PROJECTION_VERSION as 1,
    lsn: limit,
    entries: limit,
    operations,
    results,
    rejectCodes,
    generations,
    ungenerated,
    heads: chainHeads,
  };
  const digest = chainDigest(`${AUDIT_PROJECTION_DOMAIN}\n${canonicalJson(body)}`);
  return { ...body, digest };
}
