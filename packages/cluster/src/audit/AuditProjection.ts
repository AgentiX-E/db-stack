/**
 * The read model over a replicated audit trail: a deterministic summary at an LSN.
 *
 * A control plane asks the audit trail questions that are counts, not lines — how many
 * operations of a given kind succeeded, which refusal codes appeared, how far each
 * writer's chain has come, how often a declared numeric field held each value. Folding
 * those answers by scanning the trail in every consumer is how two consumers end up
 * disagreeing about the same LSN. This module makes the fold a pure function of the
 * committed envelopes up to a position: no clock, no random value, no I/O, and every
 * string label comes from a vocabulary the caller supplies so an unexpected operation
 * or result folds into `other` instead of creating an unbounded key space.
 *
 * The caller-supplied vocabulary is part of the projection body through its identity
 * (`id` and a digest of its lists), so two nodes that disagree about which labels they
 * count cannot claim the same projection agreement for the same envelopes. The default
 * vocabulary owns no domain labels: `operations` and `numericFields` are empty, and the
 * result labels keep the three values the entry type itself allows.
 *
 * The digest covers the whole projection body in canonical JSON under its own domain
 * separator. Two nodes that hold the same envelopes through the same LSN through the
 * same vocabulary produce the same bytes and the same digest; a node holding different
 * history, or a different vocabulary, produces a different one.
 *
 * Layout history:
 *   1  hardcoded six-label operation set and a `details.generation` histogram
 *   2  caller-supplied vocabulary, vocabulary identity in the body, `numericFields`
 *      selectors replacing the hardcoded histogram
 *
 * @module audit/AuditProjection
 */

import { canonicalJson, chainDigest, type ChainHead } from '@agentix-e/db-node/audit';

import type { AuditEnvelope } from './AuditRegister';

/** Layout version of a projection body. */
export const AUDIT_PROJECTION_VERSION = 2;

/** Domain separator hashed in front of every projection body. */
export const AUDIT_PROJECTION_DOMAIN = 'db-cluster/audit/projection/v2';

/** Domain separator hashed in front of a normalized vocabulary definition. */
export const AUDIT_VOCABULARY_DOMAIN = 'db-cluster/audit/vocabulary/v1';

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

export type ProjectionResult = (typeof PROJECTION_RESULTS)[number];
export type ProjectionRejectCode = (typeof PROJECTION_REJECT_CODES)[number];
export type ProjectionResultLabel = ProjectionResult | 'other';
export type ProjectionRejectLabel = ProjectionRejectCode | 'other';

/** One declared numeric field: a name in the summary and a dot path into `details`. */
export interface AuditNumericFieldSelector {
  /** Name the summary reports the field under; unique inside a vocabulary. */
  readonly name: string;
  /**
   * Dot-separated path to a numeric value. The first segment `details` is optional:
   * both `details.generation` (rooted at the entry) and `generation` (rooted at the
   * entry's details) select the same field; nested paths walk plain objects.
   */
  readonly path: string;
}

/**
 * What a caller declares about the labels a projection counts.
 *
 * An operation or result outside the declared lists always folds into `other`, so the
 * key space is bounded by this declaration and never by the data. Lists are normalized
 * before use: duplicates and declarations of the reserved `other` label are refused.
 */
export interface AuditProjectionVocabulary {
  /** Stable identifier for the vocabulary, recorded in the projection body. */
  readonly id: string;
  /** Operation labels counted by name; everything else folds into `other`. */
  readonly operations?: readonly string[];
  /** Result labels counted by name; defaults to `PROJECTION_RESULTS`. */
  readonly results?: readonly string[];
  /** Numeric fields summarized as sorted `{ value, count }` rows. */
  readonly numericFields?: readonly AuditNumericFieldSelector[];
}

/** Normalized vocabulary definition, as it enters the projection body and digest. */
export interface NormalizedAuditProjectionVocabulary {
  readonly id: string;
  readonly operations: readonly string[];
  readonly results: readonly string[];
  readonly numericFields: readonly AuditNumericFieldSelector[];
}

/** The vocabulary identity recorded in a projection body. */
export interface AuditProjectionVocabularyIdentity {
  readonly id: string;
  /** Domain-separated SHA-256 over the canonical normalized vocabulary. */
  readonly digest: string;
}

/** One numeric value and how many included entries carried it. */
export interface AuditNumericCount {
  readonly value: number;
  readonly count: number;
}

/** The summary of one declared numeric field, sorted ascending by value. */
export interface AuditNumericFieldCount {
  readonly name: string;
  readonly rows: readonly AuditNumericCount[];
}

/** Why a projection could not be computed. */
export type AuditProjectionFailure = 'range' | 'order' | 'entry' | 'vocabulary';

export type AuditProjectionErrorCode =
  | 'E_AUDIT_PROJECTION_RANGE'
  | 'E_AUDIT_PROJECTION_ORDER'
  | 'E_AUDIT_PROJECTION_ENTRY'
  | 'E_AUDIT_PROJECTION_VOCABULARY';

const FAILURE_CODES: Readonly<Record<AuditProjectionFailure, AuditProjectionErrorCode>> = Object.freeze({
  range: 'E_AUDIT_PROJECTION_RANGE',
  order: 'E_AUDIT_PROJECTION_ORDER',
  entry: 'E_AUDIT_PROJECTION_ENTRY',
  vocabulary: 'E_AUDIT_PROJECTION_VOCABULARY',
});

export class AuditProjectionError extends Error {
  readonly code: AuditProjectionErrorCode;

  constructor(
    readonly reason: AuditProjectionFailure,
    detail: string,
  ) {
    super(detail);
    this.name = 'AuditProjectionError';
    this.code = FAILURE_CODES[reason];
  }
}

/** What a projection covers. */
export interface AuditProjectionOptions {
  /** Include envelopes through this LSN; defaults to every supplied envelope. */
  readonly upTo?: number;
  /** Caller-supplied label vocabulary; defaults to the domain-neutral vocabulary. */
  readonly vocabulary?: AuditProjectionVocabulary;
}

/** The deterministic summary of a trail through an LSN. */
export interface AuditProjection {
  readonly version: 2;
  /** Identity of the vocabulary used for this projection. */
  readonly vocabulary: AuditProjectionVocabularyIdentity;
  /** The last LSN included; 0 for an empty trail. */
  readonly lsn: number;
  /** Envelopes included (equals `lsn`). */
  readonly entries: number;
  readonly operations: Readonly<Record<string, number>>;
  readonly results: Readonly<Record<string, number>>;
  readonly rejectCodes: Readonly<Record<ProjectionRejectLabel, number>>;
  /** One entry per declared numeric field, in declaration order. */
  readonly numeric: readonly AuditNumericFieldCount[];
  /** Each writer's chain head at this LSN, sorted by writer. */
  readonly heads: readonly ChainHead[];
  /** Domain-separated SHA-256 over the canonical projection body. */
  readonly digest: string;
}

/** Default vocabulary: no domain labels, no numeric fields, the three carrier results. */
export const DEFAULT_PROJECTION_VOCABULARY: AuditProjectionVocabulary = Object.freeze({
  id: 'default',
  operations: Object.freeze([]),
  results: Object.freeze([...PROJECTION_RESULTS]),
  numericFields: Object.freeze([]),
});

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const PATH_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function vocabularyRefusal(detail: string): never {
  throw new AuditProjectionError('vocabulary', detail);
}

function validateLabelList(
  label: string,
  list: readonly string[] | undefined,
  fallback: readonly string[],
): readonly string[] {
  const entries = list ?? fallback;
  if (!Array.isArray(entries)) vocabularyRefusal(`audit projection vocabulary ${label} must be an array`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.length === 0) {
      vocabularyRefusal(`audit projection vocabulary ${label} entries must be non-empty strings`);
    }
    if (entry === 'other') {
      vocabularyRefusal(`audit projection vocabulary ${label} must not declare the reserved label 'other'`);
    }
    if (seen.has(entry)) vocabularyRefusal(`audit projection vocabulary ${label} repeats ${entry}`);
    seen.add(entry);
    out.push(entry);
  }
  return Object.freeze(out);
}

function validatePath(path: unknown): readonly string[] {
  if (typeof path !== 'string' || path.length === 0) {
    vocabularyRefusal('audit projection vocabulary numeric field path must be a non-empty string');
  }
  const segments = path.split('.');
  for (const segment of segments) {
    if (!PATH_SEGMENT.test(segment) || RESERVED_PATH_SEGMENTS.has(segment)) {
      vocabularyRefusal(`audit projection vocabulary numeric field path ${path} is not a plain dot path`);
    }
  }
  if (segments[0] === 'details') {
    if (segments.length === 1)
      vocabularyRefusal('audit projection vocabulary numeric field path details names no field');
    return segments.slice(1);
  }
  return segments;
}

/**
 * Validate and normalize a vocabulary definition.
 *
 * The returned object is frozen and carries the declaration order of its lists; the
 * digest over it is what a projection records as the vocabulary's identity.
 */
export function normalizeProjectionVocabulary(
  vocabulary: AuditProjectionVocabulary = DEFAULT_PROJECTION_VOCABULARY,
): NormalizedAuditProjectionVocabulary {
  if (vocabulary === null || typeof vocabulary !== 'object' || Array.isArray(vocabulary)) {
    vocabularyRefusal('audit projection vocabulary must be an object');
  }
  if (typeof vocabulary.id !== 'string' || vocabulary.id.length === 0) {
    vocabularyRefusal('audit projection vocabulary id must be a non-empty string');
  }
  const operations = validateLabelList('operations', vocabulary.operations, []);
  const results = validateLabelList('results', vocabulary.results, PROJECTION_RESULTS);
  const rawFields = vocabulary.numericFields ?? [];
  if (!Array.isArray(rawFields)) vocabularyRefusal('audit projection vocabulary numericFields must be an array');
  const names = new Set<string>();
  const numericFields: AuditNumericFieldSelector[] = [];
  for (const field of rawFields) {
    if (field === null || typeof field !== 'object' || Array.isArray(field)) {
      vocabularyRefusal('audit projection vocabulary numericFields entries must be objects');
    }
    if (typeof field.name !== 'string' || field.name.length === 0) {
      vocabularyRefusal('audit projection vocabulary numeric field name must be a non-empty string');
    }
    if (field.name === 'other') {
      vocabularyRefusal("audit projection vocabulary numeric field must not use the reserved name 'other'");
    }
    if (names.has(field.name)) vocabularyRefusal(`audit projection vocabulary repeats numeric field ${field.name}`);
    validatePath(field.path);
    names.add(field.name);
    numericFields.push(Object.freeze({ name: field.name, path: field.path }));
  }
  return Object.freeze({
    id: vocabulary.id,
    operations,
    results,
    numericFields: Object.freeze(numericFields),
  });
}

/** The identity of a normalized vocabulary, recorded in every projection body. */
export function projectVocabularyIdentity(
  normalized: NormalizedAuditProjectionVocabulary,
): AuditProjectionVocabularyIdentity {
  return Object.freeze({
    id: normalized.id,
    digest: chainDigest(`${AUDIT_VOCABULARY_DOMAIN}\n${canonicalJson(normalized)}`),
  });
}

function zeroed<K extends string>(keys: readonly K[]): Record<K | 'other', number> {
  const counts = { other: 0 } as Record<K | 'other', number>;
  for (const key of keys) counts[key] = 0;
  return counts;
}

function labelOf<K extends string>(keys: readonly K[], value: string): K | 'other' {
  return (keys as readonly string[]).includes(value) ? (value as K) : 'other';
}

function readNumericField(details: unknown, segments: readonly string[]): unknown {
  let current: unknown = details;
  for (const segment of segments) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Project the committed envelopes up to `upTo`.
 *
 * The input must be a contiguous trail starting at LSN 1, which is what an `AuditRegister`
 * and a `ClusterAuditTrail` always hand over. `upTo` must name an LSN the list reaches.
 * The vocabulary is validated before any envelope is read so a malformed declaration is
 * refused as `E_AUDIT_PROJECTION_VOCABULARY`, independently of the trail.
 */
export function projectAudit(
  envelopes: readonly AuditEnvelope[],
  options: AuditProjectionOptions = {},
): AuditProjection {
  const vocabulary = normalizeProjectionVocabulary(options.vocabulary);
  const identity = projectVocabularyIdentity(vocabulary);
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

  const operations = zeroed(vocabulary.operations);
  const results = zeroed(vocabulary.results);
  const rejectCodes = zeroed(PROJECTION_REJECT_CODES);
  const paths = vocabulary.numericFields.map((field) => ({ name: field.name, segments: validatePath(field.path) }));
  const numericMaps = paths.map(() => new Map<number, number>());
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
    const operationLabel = labelOf(vocabulary.operations, entry.operation);
    operations[operationLabel] = (operations[operationLabel] ?? 0) + 1;
    const resultLabel = labelOf(vocabulary.results, entry.result);
    results[resultLabel] = (results[resultLabel] ?? 0) + 1;

    const details = entry.details;
    if (details !== undefined) {
      const rejectCode = details['rejectCode'];
      if (typeof rejectCode === 'string') rejectCodes[labelOf(PROJECTION_REJECT_CODES, rejectCode)] += 1;
    }
    for (let index = 0; index < paths.length; index += 1) {
      const value = readNumericField(details, paths[index]!.segments);
      if (typeof value === 'number' && Number.isFinite(value)) {
        const map = numericMaps[index]!;
        map.set(value, (map.get(value) ?? 0) + 1);
      }
    }
    heads.set(link.writer, { seq: link.seq, hash: link.hash });
  }

  const numeric: AuditNumericFieldCount[] = paths.map((field, index) => {
    const map = numericMaps[index]!;
    const rows: AuditNumericCount[] = [...map.keys()]
      .sort((a, b) => a - b)
      .map((value) => ({ value, count: map.get(value)! }));
    return { name: field.name, rows };
  });
  const chainHeads: ChainHead[] = [...heads.keys()].sort().map((writer) => ({ writer, ...heads.get(writer)! }));

  const body = {
    version: AUDIT_PROJECTION_VERSION as 2,
    vocabulary: identity,
    lsn: limit,
    entries: limit,
    operations,
    results,
    rejectCodes,
    numeric,
    heads: chainHeads,
  };
  const digest = chainDigest(`${AUDIT_PROJECTION_DOMAIN}\n${canonicalJson(body)}`);
  return { ...body, digest };
}
