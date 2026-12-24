/**
 * The receiving mirror of carried audit envelopes and artifacts.
 *
 * Every record is fenced first — only the current home at the current epoch may
 * write — and then checked against what the mirror already holds:
 *
 *   - an audit envelope must have the next LSN of its home's sequence, so the
 *     mirrored trail cannot for a hole or a fork;
 *   - replaying the same LSN with a different envelope is a named conflict;
 *   - an artifact's bytes must match its size and digest, so the mirror stores
 *     content rather than a claim about content.
 *
 * Replays (same home, same key, same bytes) are counted as duplicates and never
 * applied twice. A sink, when supplied, is called once per newly applied object;
 * the mirror keeps its own copy so a deployment can also read what it received
 * without the sink being queried.
 *
 * @module carriage/CarriageInbox
 */

import { computeDigest } from '@agentix-e/db-cluster';
import type { AuditEnvelope } from '@agentix-e/db-cluster';
import { canonicalJson } from '@agentix-e/db-node/audit';

import { CarriageFence, type CarriageFenceState } from './CarriageFence';
import type { CarriedArtifact, CarriedRecord } from './CarriedRecord';

/** The refusal code for an audit envelope that is not the next LSN of its home. */
export const CARRIAGE_AUDIT_ORDER = 'E_CARRIAGE_AUDIT_ORDER';

/** The refusal code for a replayed key carrying a different envelope. */
export const CARRIAGE_CONFLICT = 'E_CARRIAGE_CONFLICT';

/** The refusal code for an artifact whose bytes do not match its size or digest. */
export const CARRIAGE_ARTIFACT_MISMATCH = 'E_CARRIAGE_ARTIFACT_MISMATCH';

/** An audit envelope that skips or rewinds its home's LSN sequence. */
export class CarriageAuditOrderError extends Error {
  readonly code = CARRIAGE_AUDIT_ORDER;

  constructor(
    readonly home: string,
    readonly expectedLsn: number,
    readonly lsn: number,
  ) {
    super(`carriage audit envelope from '${home}' has lsn ${lsn}; the next position is ${expectedLsn}`);
    this.name = 'CarriageAuditOrderError';
  }
}

/** A key replayed with a different envelope. */
export class CarriageConflictError extends Error {
  readonly code = CARRIAGE_CONFLICT;

  constructor(readonly key: string) {
    super(`carriage key '${key}' already holds a different record`);
    this.name = 'CarriageConflictError';
  }
}

/** An artifact record whose bytes do not match its declared size or digest. */
export class CarriageArtifactMismatchError extends Error {
  readonly code = CARRIAGE_ARTIFACT_MISMATCH;

  constructor(
    readonly digest: string,
    readonly reason: 'size' | 'digest',
  ) {
    super(`carried artifact ${digest} failed its ${reason} check`);
    this.name = 'CarriageArtifactMismatchError';
  }
}

/** Where a deployment applies newly received objects. Both calls are optional. */
export interface CarriageSink {
  applyAudit?(envelope: AuditEnvelope): void | Promise<void>;
  applyArtifact?(artifact: CarriedArtifact): void | Promise<void>;
}

/** What happened to one received record. */
export interface CarriageOutcome {
  readonly status: 'applied' | 'duplicate';
  readonly kind: 'audit' | 'artifact';
  readonly key: string;
}

/** The per-home audit continuity summary. */
export interface CarriageHomeSummary {
  readonly home: string;
  readonly entries: number;
  readonly firstLsn: number;
  readonly lastLsn: number;
  readonly contiguous: boolean;
}

/** The mirror's verification report. */
export interface CarriageMirrorVerification {
  readonly ok: boolean;
  readonly homes: readonly CarriageHomeSummary[];
  readonly artifacts: number;
  readonly applied: number;
  readonly duplicates: number;
  readonly refused: number;
}

/** What the mirror holds, for an operator page and for a test. */
export interface CarriageInboxState extends CarriageFenceState {
  readonly audits: number;
  readonly artifacts: number;
  readonly applied: number;
  readonly duplicates: number;
  readonly refused: number;
}

export interface CarriageInboxOptions {
  readonly home: string;
  readonly epoch: number;
  readonly sink?: CarriageSink;
}

export class CarriageInbox {
  readonly #fence: CarriageFence;
  readonly #sink: CarriageSink | undefined;
  readonly #audits = new Map<string, AuditEnvelope>();
  readonly #lastLsn = new Map<string, number>();
  readonly #artifacts = new Map<string, CarriedArtifact>();
  #applied = 0;
  #duplicates = 0;
  #refused = 0;

  constructor(options: CarriageInboxOptions) {
    this.#fence = new CarriageFence(options.home, options.epoch);
    this.#sink = options.sink;
  }

  /**
   * Receive one carried record.
   *
   * Throws a named refusal and counts it; returns `applied` when the mirror
   * stored a new object, or `duplicate` when it already held the same one.
   */
  async receive(record: CarriedRecord): Promise<CarriageOutcome> {
    try {
      this.#fence.admits(record);
      return record.kind === 'audit'
        ? await this.#receiveAudit(record.home, record.envelope)
        : await this.#receiveArtifact(record.home, record.artifact);
    } catch (error) {
      this.#refused += 1;
      throw error;
    }
  }

  async #receiveAudit(home: string, envelope: AuditEnvelope): Promise<CarriageOutcome> {
    const key = `${home}:${envelope.lsn}`;
    const existing = this.#audits.get(key);
    if (existing !== undefined) {
      if (canonicalJson(existing) !== canonicalJson(envelope)) throw new CarriageConflictError(key);
      this.#duplicates += 1;
      return { status: 'duplicate', kind: 'audit', key };
    }
    const expected = (this.#lastLsn.get(home) ?? 0) + 1;
    if (envelope.lsn !== expected) throw new CarriageAuditOrderError(home, expected, envelope.lsn);
    await this.#sink?.applyAudit?.(envelope);
    this.#audits.set(key, envelope);
    this.#lastLsn.set(home, envelope.lsn);
    this.#applied += 1;
    return { status: 'applied', kind: 'audit', key };
  }

  async #receiveArtifact(home: string, artifact: CarriedArtifact): Promise<CarriageOutcome> {
    const key = `${home}:${artifact.digest}`;
    const bytes = Buffer.from(artifact.content, 'base64');
    if (bytes.byteLength !== artifact.sizeBytes) {
      throw new CarriageArtifactMismatchError(artifact.digest, 'size');
    }
    if (computeDigest(bytes) !== artifact.digest) {
      throw new CarriageArtifactMismatchError(artifact.digest, 'digest');
    }
    if (this.#artifacts.has(key)) {
      this.#duplicates += 1;
      return { status: 'duplicate', kind: 'artifact', key };
    }
    await this.#sink?.applyArtifact?.(artifact);
    this.#artifacts.set(key, artifact);
    this.#applied += 1;
    return { status: 'applied', kind: 'artifact', key };
  }

  /** Promote the mirror to a new home and epoch. */
  promote(home: string, epoch: number): void {
    this.#fence.promote(home, epoch);
  }

  /** The audit envelopes the mirror holds, optionally for one home. */
  auditEntries(home?: string): AuditEnvelope[] {
    const entries: AuditEnvelope[] = [];
    for (const [key, envelope] of this.#audits) {
      if (home === undefined || key.startsWith(`${home}:`)) entries.push(envelope);
    }
    return entries.sort((left, right) => left.lsn - right.lsn);
  }

  /** The artifact records the mirror holds, optionally for one home. */
  artifacts(home?: string): CarriedArtifact[] {
    const records: CarriedArtifact[] = [];
    for (const [key, artifact] of this.#artifacts) {
      if (home === undefined || key.startsWith(`${home}:`)) records.push(artifact);
    }
    return records.sort((left, right) => left.digest.localeCompare(right.digest));
  }

  /** Verify per-home audit continuity and report the mirror's counters. */
  verify(): CarriageMirrorVerification {
    const homes: CarriageHomeSummary[] = [];
    for (const home of [...this.#lastLsn.keys()].sort()) {
      // LSNs arrive in order per home, so insertion order is the sequence order and
      // the continuity claim is a count: a contiguous run covers exactly as many
      // positions as its distance from first to last.
      const lsns = [...this.#audits.keys()]
        .filter((key) => key.startsWith(`${home}:`))
        .map((key) => this.#audits.get(key)!.lsn);
      const entries = lsns.length;
      const firstLsn = lsns[0]!;
      const lastLsn = lsns[entries - 1]!;
      homes.push({
        home,
        entries,
        firstLsn,
        lastLsn,
        contiguous: entries === lastLsn - firstLsn + 1,
      });
    }
    return {
      ok: homes.every((summary) => summary.contiguous),
      homes,
      artifacts: this.#artifacts.size,
      applied: this.#applied,
      duplicates: this.#duplicates,
      refused: this.#refused,
    };
  }

  /** The fence and mirror counters in one object. */
  state(): CarriageInboxState {
    return {
      ...this.#fence.state(),
      audits: this.#audits.size,
      artifacts: this.#artifacts.size,
      applied: this.#applied,
      duplicates: this.#duplicates,
      refused: this.#refused,
    };
  }
}
