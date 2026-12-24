/**
 * External anchors for the replicated audit trail.
 *
 * A hash chain inside the cluster proves that the entries still present are intact. It
 * cannot prove that a suffix was not truncated and re-sealed by someone who can rewrite
 * the whole log, and it cannot prove that no earlier head was abandoned: that statement
 * has to live somewhere this cluster cannot rewrite. An anchor is one writer's chain head
 * — `{ writer, seq, hash }` — written to a witness (a WORM bucket, a remote log, an
 * independent service) that only ever appends.
 *
 * `AuditAnchorPublisher` is the write and verify path over the existing ports: it reads
 * the committed heads through the trail's barrier, verifies the trail before anything is
 * published, then hands each head to the witness. The witness port enforces the two rules
 * that keep an anchor meaningful — a position is never re-signed to a different hash and a
 * writer's anchored position never moves backwards — so truncation cannot be passed off as
 * a fresh publication.
 *
 * @module audit/AuditAnchors
 */

import { open, readFile } from 'node:fs/promises';

import type { ChainHead } from '@agentix-e/db-node/audit';

import type { AuditCarrierVerification, AuditVerifyOptions } from './AuditRegister';
import type { IAuditCarrier } from './ClusterAuditTrail';

/** Refusal codes for anchor records, publication and witnesses. */
export const ANCHOR_RECORD = 'E_ANCHOR_RECORD';
export const ANCHOR_CONFLICT = 'E_ANCHOR_CONFLICT';
export const ANCHOR_ROLLBACK = 'E_ANCHOR_ROLLBACK';
export const ANCHOR_TRAIL_INVALID = 'E_ANCHOR_TRAIL_INVALID';

const HEX_DIGEST = /^[0-9a-f]{64}$/;

/** A record that is not a chain head at all, or a witness file that is not lines of them. */
export class AnchorRecordError extends Error {
  readonly code = ANCHOR_RECORD;

  constructor(detail: string) {
    super(detail);
    this.name = 'AnchorRecordError';
  }
}

/** A position already anchored to another hash: a re-signed chain cannot replace it. */
export class AnchorConflictError extends Error {
  readonly code = ANCHOR_CONFLICT;

  constructor(
    readonly writer: string,
    readonly seq: number,
    readonly hash: string,
    readonly existingHash: string,
  ) {
    super(`anchor for writer '${writer}' seq ${seq} is ${existingHash}; refusing a second hash ${hash}`);
    this.name = 'AnchorConflictError';
  }
}

/** A publication below the writer's anchored position: truncation cannot move the anchor back. */
export class AnchorRollbackError extends Error {
  readonly code = ANCHOR_ROLLBACK;

  constructor(
    readonly writer: string,
    readonly seq: number,
    readonly anchoredSeq: number,
  ) {
    super(`anchor for writer '${writer}' seq ${seq} is behind the anchored head ${anchoredSeq}`);
    this.name = 'AnchorRollbackError';
  }
}

/** The trail did not verify, so its heads are not published as anchors. */
export class AnchorTrailInvalidError extends Error {
  readonly code = ANCHOR_TRAIL_INVALID;

  constructor(
    readonly entries: number,
    readonly failures: number,
  ) {
    super(`audit trail with ${entries} entries reported ${failures} failures; refusing to anchor it`);
    this.name = 'AnchorTrailInvalidError';
  }
}

/** The append-only external witness an anchor is published to. */
export interface IAnchorWitness {
  /**
   * Record one writer's chain head.
   *
   * Returns `true` when a new record was appended and `false` when the same position with
   * the same hash was already recorded. Refuses a conflicting hash and a lower position.
   */
  publish(record: ChainHead): Promise<boolean>;
  /** Every anchored record, in publication order. */
  records(): Promise<ChainHead[]>;
}

export interface AnchorWitnessOptions {
  /** JSON-lines file to persist records in; in-memory when omitted. */
  readonly path?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertHead(value: unknown): asserts value is ChainHead {
  if (!isRecord(value)) throw new AnchorRecordError('anchor record is not an object');
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes('writer') || !keys.includes('seq') || !keys.includes('hash')) {
    throw new AnchorRecordError('anchor record must carry exactly writer, seq and hash');
  }
  const { writer, seq, hash } = value;
  if (typeof writer !== 'string' || writer.length === 0) {
    throw new AnchorRecordError('anchor record has no writer');
  }
  if (!Number.isInteger(seq) || (seq as number) < 1) {
    throw new AnchorRecordError('anchor record has no positive integer sequence');
  }
  if (typeof hash !== 'string' || !HEX_DIGEST.test(hash)) {
    throw new AnchorRecordError('anchor record has no 64-hex digest');
  }
}

function copyHead(head: ChainHead): ChainHead {
  return { writer: head.writer, seq: head.seq, hash: head.hash };
}

/**
 * An append-only anchor witness: in memory, or persisted as JSON lines at `path`.
 *
 * Loading replays every stored line through the same admission rules a publication goes
 * through, so a hand-edited file that re-signs a position or moves a writer backwards is
 * refused as a damaged witness instead of becoming the new truth.
 */
export class AnchorWitness implements IAnchorWitness {
  readonly #path: string | undefined;
  #records: ChainHead[] = [];
  #loaded = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: AnchorWitnessOptions = {}) {
    this.#path = options.path;
  }

  async publish(record: ChainHead): Promise<boolean> {
    assertHead(record);
    const copy = copyHead(record);
    const run = this.#queue.then(() => this.#append(copy));
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async records(): Promise<ChainHead[]> {
    await this.#ensureLoaded();
    return this.#records.map(copyHead);
  }

  async #append(record: ChainHead): Promise<boolean> {
    await this.#ensureLoaded();
    if (!this.#admit(record)) return false;
    if (this.#path !== undefined) {
      const handle = await open(this.#path, 'a');
      try {
        await handle.write(`${JSON.stringify(record)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    this.#records.push(record);
    return true;
  }

  #admit(record: ChainHead): boolean {
    let anchoredSeq = 0;
    for (const existing of this.#records) {
      if (existing.writer !== record.writer) continue;
      if (existing.seq === record.seq) {
        if (existing.hash === record.hash) return false;
        throw new AnchorConflictError(record.writer, record.seq, record.hash, existing.hash);
      }
      anchoredSeq = Math.max(anchoredSeq, existing.seq);
    }
    // A duplicate sequence returned or threw above, so equality with the
    // maximum is unreachable here; sign keeps the boundary out of the compare.
    if (Math.sign(record.seq - anchoredSeq) === -1) {
      throw new AnchorRollbackError(record.writer, record.seq, anchoredSeq);
    }
    return true;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    if (this.#path !== undefined) {
      let text = '';
      try {
        text = await readFile(this.#path, 'utf8');
      } catch (error) {
        if (!(isRecord(error) && error['code'] === 'ENOENT')) throw error;
      }
      const lines = text.split('\n').filter((line) => line.length > 0);
      for (let i = 0; i < lines.length; i += 1) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(lines[i]!);
        } catch {
          throw new AnchorRecordError(`anchor witness line ${i + 1} is not JSON`);
        }
        assertHead(parsed);
        if (this.#admit(parsed)) this.#records.push(copyHead(parsed));
      }
    }
    this.#loaded = true;
  }
}

export interface AuditAnchorPublisherOptions {
  readonly trail: IAuditCarrier;
  readonly witness: IAnchorWitness;
}

/** What one publication did. */
export interface AuditAnchorPublication {
  /** The trail heads observed, in writer order. */
  readonly heads: readonly ChainHead[];
  /** Heads newly appended to the witness. */
  readonly written: number;
  /** Heads the witness already held with the same hash. */
  readonly existing: number;
}

/** Publishes committed heads to an append-only witness and verifies the trail against it. */
export class AuditAnchorPublisher {
  readonly #trail: IAuditCarrier;
  readonly #witness: IAnchorWitness;

  constructor(options: AuditAnchorPublisherOptions) {
    this.#trail = options.trail;
    this.#witness = options.witness;
  }

  /**
   * Confirm the trail, then anchor every writer head the barrier exposes.
   *
   * Verification comes first: an unverified trail is never handed to the witness as a
   * signed-off head, and a witness refusal propagates with its named code.
   */
  async publish(): Promise<AuditAnchorPublication> {
    const heads = await this.#trail.heads();
    const report = await this.#trail.verify();
    if (!report.ok) {
      throw new AnchorTrailInvalidError(report.entries, report.trail.failures);
    }
    let written = 0;
    let existing = 0;
    for (const head of heads) {
      if (await this.#witness.publish(head)) written += 1;
      else existing += 1;
    }
    return { heads, written, existing };
  }

  /** Verify the trail with the witness's records supplied as external anchors. */
  async verify(options: Omit<AuditVerifyOptions, 'anchors'> = {}): Promise<AuditCarrierVerification> {
    const anchors = await this.#witness.records();
    return this.#trail.verify({ ...options, anchors });
  }

  /** The witness records as the verifier sees them. */
  async anchors(): Promise<ChainHead[]> {
    return this.#witness.records();
  }
}
