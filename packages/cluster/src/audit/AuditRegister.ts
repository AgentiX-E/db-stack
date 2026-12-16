/**
 * The replicated audit register: a deterministic function of the applied log entries.
 *
 * One instance per replica. The register assigns the global position (LSN), seals each
 * entry into its writer's chain with the same `sealEntry` the node-side stores use,
 * answers duplicate idempotency keys without appending a second event, and refuses a
 * conflicting payload, a stale epoch and an unknown causal parent by name.
 *
 * Because every replica sees the same entries in the same order and this register reads
 * no clock, random value or I/O, every replica computes the same LSN, the same chain link
 * and the same idempotency answers without agreeing on them separately. The entry's own
 * bytes and its 13-element pre-image are untouched: the position, epoch, key and causal
 * parent live in the envelope around the entry.
 *
 * @module audit/AuditRegister
 */

import {
  GENESIS_DIGEST,
  canonicalJson,
  chainDigest,
  recomputeDigest,
  sealEntry,
  verifyTrail,
  type AuditTrailVerification,
  type ChainHead,
} from '@agentix-e/db-node/audit';
import type { AuditEntry, AuditChainLink } from '@agentix-e/db-node/core/types';

import {
  AUDIT_MARKER,
  AUDIT_VERSION,
  auditPayload,
  decodeAudit,
  type AuditCommand,
  type AuditEntryDraft,
} from './AuditCommand';

/** The part of a committed entry the register reads. */
export interface AuditEntryView {
  readonly index: number;
  readonly data: Buffer | string;
}

/** One committed audit event: the entry plus the replication envelope around it. */
export interface AuditEnvelope {
  /** 1-based global position in this trail. */
  readonly lsn: number;
  /** Leadership epoch that ordered the append. */
  readonly epoch: number;
  readonly idempotencyKey: string;
  readonly causalParentHash: string | null;
  readonly entry: AuditEntry;
}

/** The answer to one audit append. */
export type AuditAppendAnswer =
  | { readonly ok: true; readonly duplicate: boolean; readonly envelope: AuditEnvelope }
  | {
      readonly ok: false;
      readonly code: 'E_AUDIT_KEY_CONFLICT' | 'E_AUDIT_EPOCH_STALE' | 'E_AUDIT_CAUSAL_MISSING';
      readonly currentEpoch: number;
    };

/** A write waiting for its own entry to be applied. */
export interface PendingAudit {
  readonly answer: Promise<AuditAppendAnswer>;
  abandon(): void;
}

/** What the register has consumed, for a status endpoint and for a test. */
export interface AuditRegisterState {
  readonly entries: number;
  readonly appliedIndex: number;
  readonly discarded: number;
  readonly waiting: number;
  readonly epoch: number;
  readonly writers: number;
}

/** A write that never got an answer. */
export class AuditTimeoutError extends Error {
  readonly code = 'E_AUDIT_TIMEOUT';

  constructor(
    readonly writeId: string,
    readonly timeoutMs: number,
  ) {
    super(`no answer for audit append ${writeId} within ${timeoutMs}ms — the entry may not have been applied here`);
    this.name = 'AuditTimeoutError';
  }
}

/** One external anchor record that did not match the committed trail. */
export interface AuditAnchorMismatch {
  readonly writer: string;
  readonly seq: number;
  readonly hash: string;
  readonly reason: 'hash-mismatch';
}

/** What the external anchors said about the trail. */
export interface AuditExternalVerification {
  /** Anchor records supplied. */
  readonly provided: number;
  /** Records that named a committed position with the right digest. */
  readonly matched: number;
  /** Records that named no committed position at all. */
  readonly unanchored: number;
  /** Records naming a committed position with a different digest. */
  readonly mismatched: readonly AuditAnchorMismatch[];
  /** Writers whose current head is covered by a matching anchor. */
  readonly headAnchored: readonly string[];
  /** Writers whose current head is not covered by an anchor. */
  readonly headUnanchored: readonly string[];
  /** True when every writer head is anchored and no record failed. */
  readonly anchored: boolean;
}

/** Options for `AuditRegister.verify`. */
export interface AuditVerifyOptions {
  /** What a directory recorded pruning: the anchor floor of each writer. */
  readonly anchor?: ReadonlyMap<string, ChainHead>;
  /** External anchor records to check against committed positions. */
  readonly anchors?: ReadonlyArray<ChainHead>;
  /** When true, an uncovered writer head makes `ok` false. */
  readonly requireAnchors?: boolean;
}

/** The answer to "is this replicated trail what it says it is". */
export interface AuditCarrierVerification {
  readonly ok: boolean;
  readonly entries: number;
  readonly firstLsn: number;
  readonly lastLsn: number;
  /** LSNs are 1..n with no hole and no duplicate. */
  readonly globalOrder: boolean;
  /** Envelope epochs never decrease along the log. */
  readonly epochOk: boolean;
  /** Non-null causal parents that name no earlier committed hash. */
  readonly causalGaps: number;
  /** Idempotency keys repeated across envelopes. */
  readonly duplicateKeys: number;
  /** The same verification the node-side stores return, over the entries in LSN order. */
  readonly trail: AuditTrailVerification;
  /** Each writer's chain head, in writer order. */
  readonly chains: readonly ChainHead[];
  /** The anchor floor supplied, in writer order. */
  readonly anchorFloor: readonly ChainHead[];
  readonly external: AuditExternalVerification;
}

const HEX_DIGEST = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Deep copy of optional details, JSON-normalised the way a sealed pre-image reads it. */
function copyDetails(details: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
}

function copyDraft(entry: AuditEntryDraft): AuditEntryDraft {
  const copy: AuditEntryDraft = {
    id: entry.id,
    timestamp: entry.timestamp,
    operation: entry.operation,
    actor: entry.actor,
    resource: entry.resource,
    result: entry.result,
    severity: entry.severity,
  };
  if (entry.details !== undefined) copy.details = copyDetails(entry.details);
  if (entry.traceId !== undefined) copy.traceId = entry.traceId;
  return copy;
}

function copyEntry(entry: AuditEntry): AuditEntry {
  const copy: AuditEntry = {
    id: entry.id,
    timestamp: entry.timestamp,
    operation: entry.operation,
    actor: entry.actor,
    resource: entry.resource,
    result: entry.result,
    severity: entry.severity,
  };
  if (entry.details !== undefined) copy.details = copyDetails(entry.details);
  if (entry.traceId !== undefined) copy.traceId = entry.traceId;
  if (entry.chain !== undefined) copy.chain = { ...entry.chain };
  return copy;
}

function copyEnvelope(envelope: AuditEnvelope): AuditEnvelope {
  return {
    lsn: envelope.lsn,
    epoch: envelope.epoch,
    idempotencyKey: envelope.idempotencyKey,
    causalParentHash: envelope.causalParentHash,
    entry: copyEntry(envelope.entry),
  };
}

/** What a retry with this key is claiming the event is: the draft, writer and parent. */
function draftFingerprint(writer: string, causalParentHash: string | null, entry: AuditEntryDraft): string {
  return chainDigest(
    canonicalJson([
      writer,
      causalParentHash,
      entry.id,
      entry.timestamp,
      entry.operation,
      entry.actor,
      entry.resource,
      entry.result,
      entry.severity,
      entry.details ?? null,
      entry.traceId ?? null,
    ]),
  );
}

function validEntry(entry: unknown): entry is AuditEntry {
  if (!isRecord(entry)) return false;
  const link = entry['chain'];
  if (!isRecord(link)) return false;
  const { writer, seq, prev, hash } = link;
  if (typeof writer !== 'string' || writer.length === 0) return false;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return false;
  if (typeof prev !== 'string' || !HEX_DIGEST.test(prev)) return false;
  if (typeof hash !== 'string' || !HEX_DIGEST.test(hash)) return false;
  const { chain: _chain, ...draft } = entry;
  // The entry's fields are validated by the same decoder the wire form uses, so a
  // snapshot and a log entry cannot disagree about what a valid entry is.
  const probe = JSON.stringify({
    [AUDIT_MARKER]: AUDIT_VERSION,
    id: 'snapshot',
    op: 'append',
    writer,
    idempotencyKey: 'snapshot',
    causalParentHash: null,
    epoch: 0,
    entry: draft,
  });
  if (decodeAudit(probe) === 'shape') return false;
  return recomputeDigest(entry as unknown as AuditEntry) === hash;
}

/**
 * Verify a sequence of committed envelopes as a replicated trail.
 *
 * Pure over the envelopes it is handed, so the checks for global order, epoch monotonicity,
 * idempotency uniqueness, causal parents, chain links and external anchors can be exercised
 * with a deliberately damaged trail — the state a register builds is always well-formed,
 * and a verifier that could only ever see well-formed input would attest to nothing.
 */
export function verifyAuditEnvelopes(
  envelopes: readonly AuditEnvelope[],
  options: AuditVerifyOptions = {},
): AuditCarrierVerification {
  const entries: AuditEntry[] = [];
  const seenKeys = new Set<string>();
  const seenHashes = new Set<string>();
  const positions = new Map<string, Map<number, string>>();
  let globalOrder = true;
  let epochOk = true;
  let causalGaps = 0;
  let duplicateKeys = 0;
  let previousEpoch = 0;

  for (let i = 0; i < envelopes.length; i += 1) {
    const envelope = envelopes[i]!;
    if (envelope.lsn !== i + 1) globalOrder = false;
    if (seenKeys.has(envelope.idempotencyKey)) duplicateKeys += 1;
    seenKeys.add(envelope.idempotencyKey);
    if (envelope.epoch < previousEpoch) epochOk = false;
    previousEpoch = envelope.epoch;
    if (envelope.causalParentHash !== null && !seenHashes.has(envelope.causalParentHash)) {
      causalGaps += 1;
    }
    entries.push(envelope.entry);
    const link = envelope.entry.chain!;
    seenHashes.add(link.hash);
    let bySeq = positions.get(link.writer);
    if (bySeq === undefined) {
      bySeq = new Map();
      positions.set(link.writer, bySeq);
    }
    bySeq.set(link.seq, link.hash);
  }

  const trail = verifyTrail(entries, options.anchor === undefined ? {} : { anchor: options.anchor });
  const chains = trail.heads;
  const anchorFloor =
    options.anchor === undefined
      ? []
      : [...options.anchor.keys()].sort().map((writer) => {
          const head = options.anchor!.get(writer)!;
          return { writer, seq: head.seq, hash: head.hash };
        });

  const anchorRecords = options.anchors ?? [];
  let anchoredRecords = 0;
  let unanchoredRecords = 0;
  const mismatched: AuditAnchorMismatch[] = [];
  const anchoredHeadSignatures = new Set<string>();
  for (const record of anchorRecords) {
    const bySeq = positions.get(record.writer);
    const found = bySeq?.get(record.seq);
    if (found === undefined) {
      unanchoredRecords += 1;
      continue;
    }
    if (found !== record.hash) {
      mismatched.push({ writer: record.writer, seq: record.seq, hash: record.hash, reason: 'hash-mismatch' });
      continue;
    }
    anchoredRecords += 1;
    anchoredHeadSignatures.add(`${record.writer}\u0000${record.seq}\u0000${record.hash}`);
  }
  const finalHeads = new Map<string, { seq: number; hash: string }>();
  for (const envelope of envelopes) {
    const link = envelope.entry.chain!;
    finalHeads.set(link.writer, { seq: link.seq, hash: link.hash });
  }
  const sortedWriters = [...finalHeads.keys()].sort();
  const headAnchored: string[] = [];
  const headUnanchored: string[] = [];
  for (const writer of sortedWriters) {
    const head = finalHeads.get(writer)!;
    if (anchoredHeadSignatures.has(`${writer}\u0000${head.seq}\u0000${head.hash}`)) headAnchored.push(writer);
    else headUnanchored.push(writer);
  }
  const anchored = headUnanchored.length === 0 && mismatched.length === 0 && unanchoredRecords === 0;
  const external: AuditExternalVerification = {
    provided: anchorRecords.length,
    matched: anchoredRecords,
    unanchored: unanchoredRecords,
    mismatched,
    headAnchored,
    headUnanchored,
    anchored,
  };

  const ok =
    trail.ok &&
    globalOrder &&
    epochOk &&
    causalGaps === 0 &&
    duplicateKeys === 0 &&
    mismatched.length === 0 &&
    unanchoredRecords === 0 &&
    (options.requireAnchors !== true || anchored);

  return {
    ok,
    entries: entries.length,
    firstLsn: entries.length === 0 ? 0 : envelopes[0]!.lsn,
    lastLsn: entries.length === 0 ? 0 : envelopes[entries.length - 1]!.lsn,
    globalOrder,
    epochOk,
    causalGaps,
    duplicateKeys,
    trail,
    chains,
    anchorFloor,
    external,
  };
}

/**
 * The register.
 *
 * Not thread-safe by construction: the apply path of a replica is serialised by the
 * group above it.
 */
export class AuditRegister {
  #envelopes: AuditEnvelope[] = [];
  #keys = new Map<string, { lsn: number; fingerprint: string }>();
  #hashes = new Set<string>();
  #heads = new Map<string, { seq: number; hash: string }>();
  #waiters = new Map<string, (answer: AuditAppendAnswer) => void>();
  #appliedThrough = 0;
  #discarded = 0;
  #epoch = 0;

  /**
   * Offer a committed entry to the register.
   *
   * Returns `true` when the entry carried the audit marker and must not reach the engine.
   * A replay below the watermark is acknowledged without being counted twice.
   */
  absorb(entry: AuditEntryView): boolean {
    const decoded = decodeAudit(String(entry.data));
    if (decoded === 'marker') return false;

    if (entry.index > 0) {
      if (entry.index <= this.#appliedThrough) return true;
      this.#appliedThrough = entry.index;
    }

    if (decoded === 'version' || decoded === 'shape') {
      this.#discarded += 1;
      return true;
    }

    this.#apply(decoded);
    return true;
  }

  /** Offer a proposed payload, for a host whose apply handler receives the JSON wrapper. */
  absorbProposed(proposed: string, index: number): boolean {
    const inner = auditPayload(proposed);
    return inner !== null && this.absorb({ index, data: inner });
  }

  /** Wait for the answer to a write this member is about to propose. */
  expect(id: string, timeoutMs: number): PendingAudit {
    let settle!: (answer: AuditAppendAnswer) => void;
    let fail!: (error: Error) => void;
    const answer = new Promise<AuditAppendAnswer>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const timer = setTimeout(() => {
      this.#waiters.delete(id);
      fail(new AuditTimeoutError(id, timeoutMs));
    }, timeoutMs);
    timer.unref();
    this.#waiters.set(id, (result) => {
      clearTimeout(timer);
      settle(result);
    });
    return {
      answer,
      abandon: () => {
        if (this.#waiters.delete(id)) clearTimeout(timer);
      },
    };
  }

  /** The committed envelope at an LSN, as a copy. */
  envelope(lsn: number): AuditEnvelope | undefined {
    const stored = this.#envelopes[lsn - 1];
    return stored === undefined ? undefined : copyEnvelope(stored);
  }

  /** Committed envelopes in LSN order, from `fromLsn` through `toLsn` inclusive. */
  range(fromLsn: number, toLsn?: number): AuditEnvelope[] {
    const start = Math.max(0, fromLsn - 1);
    const end = toLsn === undefined ? this.#envelopes.length : Math.min(this.#envelopes.length, toLsn);
    if (start >= end) return [];
    return this.#envelopes.slice(start, end).map(copyEnvelope);
  }

  /** The committed entries in LSN order, as copies, ready for `verifyTrail`. */
  entries(): AuditEntry[] {
    return this.#envelopes.map((envelope) => copyEntry(envelope.entry));
  }

  /** The newest LSN, or 0 when nothing has been committed. */
  lastLsn(): number {
    return this.#envelopes.length;
  }

  /** One writer's chain head. */
  head(writer: string): ChainHead | undefined {
    const head = this.#heads.get(writer);
    return head === undefined ? undefined : { writer, seq: head.seq, hash: head.hash };
  }

  /** Every writer's chain head, sorted by writer. */
  heads(): ChainHead[] {
    return [...this.#heads.keys()].sort().map((writer) => ({ writer, ...this.#heads.get(writer)! }));
  }

  /** What the register has consumed. */
  state(): AuditRegisterState {
    return {
      entries: this.#envelopes.length,
      appliedIndex: this.#appliedThrough,
      discarded: this.#discarded,
      waiting: this.#waiters.size,
      epoch: this.#epoch,
      writers: this.#heads.size,
    };
  }

  /** Verify this replica's stored trail, its global order and any supplied anchors. */
  verify(options: AuditVerifyOptions = {}): AuditCarrierVerification {
    return verifyAuditEnvelopes(this.#envelopes, options);
  }

  /**
   * The register as bytes, for a snapshot that will outlive the log.
   *
   * Carries every committed envelope, so a node that installs a snapshot comes back
   * holding the same trail, the same LSN order and the same idempotency answers.
   */
  encode(): string {
    return JSON.stringify({ version: 1, epoch: this.#epoch, envelopes: this.#envelopes });
  }

  /** Replace the register with a snapshot's contents, refusing one that does not verify. */
  decode(encoded: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(encoded);
    } catch {
      throw new Error('audit snapshot: not JSON');
    }
    if (!isRecord(parsed)) throw new Error('audit snapshot: not an object');
    if (parsed['version'] !== 1) throw new Error(`audit snapshot: unsupported version ${String(parsed['version'])}`);
    const rawEpoch = parsed['epoch'];
    if (typeof rawEpoch !== 'number' || !Number.isInteger(rawEpoch) || rawEpoch < 0) {
      throw new Error('audit snapshot: epoch is not a non-negative integer');
    }
    if (!Array.isArray(parsed['envelopes'])) throw new Error('audit snapshot: envelopes is not an array');

    const envelopes: AuditEnvelope[] = [];
    const keys = new Map<string, { lsn: number; fingerprint: string }>();
    const hashes = new Set<string>();
    const heads = new Map<string, { seq: number; hash: string }>();
    let previousEpoch = 0;

    for (let i = 0; i < parsed['envelopes'].length; i += 1) {
      const item: unknown = parsed['envelopes'][i];
      if (!isRecord(item)) throw new Error('audit snapshot: envelope is not an object');
      const { lsn, epoch, idempotencyKey, causalParentHash, entry } = item;
      if (lsn !== i + 1) throw new Error(`audit snapshot: envelope ${String(lsn)} is out of LSN order`);
      if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0 || epoch < previousEpoch) {
        throw new Error(`audit snapshot: envelope at LSN ${i + 1} carries an invalid epoch`);
      }
      previousEpoch = epoch;
      if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
        throw new Error(`audit snapshot: envelope at LSN ${i + 1} carries no idempotency key`);
      }
      if (causalParentHash !== null && (typeof causalParentHash !== 'string' || !HEX_DIGEST.test(causalParentHash))) {
        throw new Error(`audit snapshot: envelope at LSN ${i + 1} carries a malformed causal parent`);
      }
      if (!validEntry(entry)) {
        throw new Error(`audit snapshot: envelope at LSN ${i + 1} carries an entry whose link does not hold`);
      }
      const link = entry.chain as AuditChainLink;
      const previousHead = heads.get(link.writer);
      if (previousHead === undefined) {
        if (link.seq !== 1 || link.prev !== GENESIS_DIGEST) {
          throw new Error(`audit snapshot: chain for writer ${link.writer} does not start at its genesis`);
        }
      } else if (link.seq !== previousHead.seq + 1 || link.prev !== previousHead.hash) {
        throw new Error(`audit snapshot: chain for writer ${link.writer} breaks at seq ${link.seq}`);
      }
      if (causalParentHash !== null && !hashes.has(causalParentHash)) {
        throw new Error(`audit snapshot: envelope at LSN ${i + 1} names a causal parent that is not earlier`);
      }
      if (keys.has(idempotencyKey)) {
        throw new Error(`audit snapshot: idempotency key '${idempotencyKey}' appears twice`);
      }
      const draft = copyDraft(entry);
      keys.set(idempotencyKey, { lsn: i + 1, fingerprint: draftFingerprint(link.writer, causalParentHash, draft) });
      hashes.add(link.hash);
      heads.set(link.writer, { seq: link.seq, hash: link.hash });
      envelopes.push({
        lsn: i + 1,
        epoch,
        idempotencyKey,
        causalParentHash,
        entry: copyEntry(entry),
      });
    }
    if (rawEpoch < previousEpoch) throw new Error('audit snapshot: epoch watermark is behind its envelopes');

    this.#envelopes = envelopes;
    this.#keys = keys;
    this.#hashes = hashes;
    this.#heads = heads;
    this.#epoch = rawEpoch;
    this.#appliedThrough = 0;
    this.#discarded = 0;
    this.#waiters = new Map();
  }

  /** Apply one decoded command and resolve its waiter, if this member has one. */
  #apply(command: AuditCommand): void {
    const answer = this.#absorbCommand(command);
    const waiter = this.#waiters.get(command.id);
    if (waiter === undefined) return;
    this.#waiters.delete(command.id);
    waiter(answer);
  }

  #absorbCommand(command: AuditCommand): AuditAppendAnswer {
    const draft = copyDraft(command.entry);
    const fingerprint = draftFingerprint(command.writer, command.causalParentHash, draft);
    const existing = this.#keys.get(command.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint === fingerprint) {
        return { ok: true, duplicate: true, envelope: copyEnvelope(this.#envelopes[existing.lsn - 1]!) };
      }
      return { ok: false, code: 'E_AUDIT_KEY_CONFLICT', currentEpoch: this.#epoch };
    }
    if (command.epoch < this.#epoch) {
      return { ok: false, code: 'E_AUDIT_EPOCH_STALE', currentEpoch: this.#epoch };
    }
    if (command.causalParentHash !== null && !this.#hashes.has(command.causalParentHash)) {
      return { ok: false, code: 'E_AUDIT_CAUSAL_MISSING', currentEpoch: this.#epoch };
    }
    const head = this.#heads.get(command.writer);
    const seq = head === undefined ? 1 : head.seq + 1;
    const prev = head === undefined ? GENESIS_DIGEST : head.hash;
    const base: AuditEntry = { ...draft };
    const link = sealEntry(base, command.writer, seq, prev);
    const entry: AuditEntry = { ...base, chain: link };
    const lsn = this.#envelopes.length + 1;
    const envelope: AuditEnvelope = {
      lsn,
      epoch: command.epoch,
      idempotencyKey: command.idempotencyKey,
      causalParentHash: command.causalParentHash,
      entry: copyEntry(entry),
    };
    this.#envelopes.push(envelope);
    this.#keys.set(command.idempotencyKey, { lsn, fingerprint });
    this.#hashes.add(link.hash);
    this.#heads.set(command.writer, { seq, hash: link.hash });
    this.#epoch = command.epoch;
    return { ok: true, duplicate: false, envelope: copyEnvelope(envelope) };
  }
}
