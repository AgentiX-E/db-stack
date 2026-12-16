/**
 * The replicated registry a content-addressed artifact is stored in.
 *
 * One instance per replica. It holds the manifest and the bytes of every artifact the log
 * has committed, and it computes `stored` from its own state — never from the proposer's.
 * That is what makes an idempotent `put` a property of the cluster rather than of the
 * client that happened to call last: two members can propose the same bytes at the same
 * instant, both entries commit, and exactly one of them reports `stored: true` on every
 * replica, in the same position of the log.
 *
 * The register is fed by the apply path, never by the client. A member that proposes an
 * artifact learns its answer here, when its own replica applies the entry, so an artifact
 * cannot be observed as stored before it is durable.
 *
 * The digest is the same SHA-256 `computeDigest` in {@link ./ArtifactStore} computes; this
 * layer does not introduce a second content-addressing scheme. Bytes handed out are copies,
 * so a caller that edits what it read changes its own buffer and cannot rewrite the
 * registry under a verifier.
 *
 * @module tiering/ArtifactRegister
 */

import {
  computeDigest,
  type ArtifactDigest,
  type ArtifactManifest,
  type ArtifactVerificationResult,
} from './ArtifactStore';

import { ARTIFACT_ENTRY_TYPE, artifactPayload, decodeArtifact, type ArtifactCommand } from './ArtifactCommand';

/** The part of a committed entry the register reads. */
export interface ArtifactEntryView {
  readonly index: number;
  readonly data: Buffer | string;
}

/** The answer to one artifact write. */
export type ArtifactWriteAnswer =
  | { readonly ok: true; readonly manifest: ArtifactManifest; readonly stored: boolean }
  | { readonly ok: false; readonly code: 'E_DIGEST_MISMATCH' | 'E_ARTIFACT_MALFORMED' };

/** A write waiting for its own entry to be applied. */
export interface PendingArtifact {
  readonly answer: Promise<ArtifactWriteAnswer>;
  /** Stop waiting; the promise is left unsettled for the same reason decisions do. */
  abandon(): void;
}

/** What the register has done, for a status endpoint and for a test. */
export interface ArtifactRegisterState {
  /** Distinct digests stored. */
  readonly artifacts: number;
  /** Highest log index this register has consumed. */
  readonly appliedIndex: number;
  /** Marker-bearing entries that could not be read. */
  readonly discarded: number;
  /** Writes still waiting for their entry. */
  readonly waiting: number;
}

/** A write that never got an answer. */
export class ArtifactTimeoutError extends Error {
  readonly code = 'E_ARTIFACT_TIMEOUT';

  constructor(
    readonly writeId: string,
    readonly timeoutMs: number,
  ) {
    super(`no answer for artifact write ${writeId} within ${timeoutMs}ms — the entry may not have been applied here`);
    this.name = 'ArtifactTimeoutError';
  }
}

/**
 * The register.
 *
 * Not thread-safe by construction, because it does not have to be: the apply path of a
 * replica is serialised by the group above it.
 */
export class ArtifactRegister {
  readonly #artifacts = new Map<ArtifactDigest, { readonly manifest: ArtifactManifest; readonly bytes: Buffer }>();
  readonly #waiters = new Map<string, (answer: ArtifactWriteAnswer) => void>();
  #appliedThrough = 0;
  #discarded = 0;

  /**
   * Offer a committed entry to the register.
   *
   * Returns `true` when the entry carried the artifact marker and must not reach the
   * engine, `false` when it was an ordinary command. Every replica sees the same entries
   * in the same order and this function uses no clock, identifier of its own or I/O, so
   * the answer is the same everywhere without being agreed on separately.
   */
  absorb(entry: ArtifactEntryView): boolean {
    const data = String(entry.data);
    const decoded = decodeArtifact(data);
    if (decoded === 'marker') return false;

    // A replay after a restart is answered without being counted twice.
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
    const inner = artifactPayload(proposed);
    return inner !== null && this.absorb({ index, data: inner });
  }

  /** Wait for the answer to a write this member is about to propose. */
  expect(id: string, timeoutMs: number): PendingArtifact {
    let settle!: (answer: ArtifactWriteAnswer) => void;
    let fail!: (error: Error) => void;
    const answer = new Promise<ArtifactWriteAnswer>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const timer = setTimeout(() => {
      this.#waiters.delete(id);
      fail(new ArtifactTimeoutError(id, timeoutMs));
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

  /** The bytes this replica holds for an artifact, as a defensive copy. */
  bytes(digest: ArtifactDigest): Uint8Array | undefined {
    const stored = this.#artifacts.get(digest);
    return stored === undefined ? undefined : Buffer.from(stored.bytes);
  }

  /** The manifest this replica holds for an artifact. */
  manifest(digest: ArtifactDigest): ArtifactManifest | undefined {
    const stored = this.#artifacts.get(digest);
    return stored === undefined ? undefined : { ...stored.manifest };
  }

  /** Verify content against its digest and the bytes this replica holds. */
  verify(digest: ArtifactDigest, content: Uint8Array): ArtifactVerificationResult {
    if (computeDigest(content) !== digest) {
      return { valid: false, reason: 'E_DIGEST_MISMATCH' };
    }
    // Stored bytes were hashed before they were inserted and are handed out as copies, so
    // their digest cannot disagree with their key; what remains to check is presence.
    if (!this.#artifacts.has(digest)) {
      return { valid: false, reason: 'E_NO_SOURCE' };
    }
    return { valid: true };
  }

  /** A fresh, digest-sorted snapshot of all registered manifests. */
  list(): ArtifactManifest[] {
    return [...this.#artifacts.keys()].sort().map((digest) => ({ ...this.#artifacts.get(digest)!.manifest }));
  }

  /** What the register has consumed. */
  state(): ArtifactRegisterState {
    return {
      artifacts: this.#artifacts.size,
      appliedIndex: this.#appliedThrough,
      discarded: this.#discarded,
      waiting: this.#waiters.size,
    };
  }

  /**
   * The register as bytes, for a snapshot that will outlive the log.
   *
   * Without this the register would be a function of a log Raft is allowed to compact, and
   * a node that installs a snapshot would come back holding no artifacts.
   */
  encode(): string {
    const artifacts = [...this.#artifacts.keys()].sort().map((digest) => {
      const stored = this.#artifacts.get(digest)!;
      return {
        digest,
        sizeBytes: stored.manifest.sizeBytes,
        content: stored.bytes.toString('base64'),
      };
    });
    return JSON.stringify({ version: 1, artifacts });
  }

  /** Replace the register with a snapshot's contents. */
  decode(encoded: string): void {
    const parsed: unknown = JSON.parse(encoded);
    if (parsed === null || typeof parsed !== 'object') throw new Error('artifact snapshot: not an object');
    const record = parsed as { version?: unknown; artifacts?: unknown };
    if (record.version !== 1) throw new Error(`artifact snapshot: unsupported version ${String(record.version)}`);
    if (!Array.isArray(record.artifacts)) throw new Error('artifact snapshot: artifacts is not an array');
    const restored = new Map<ArtifactDigest, { readonly manifest: ArtifactManifest; readonly bytes: Buffer }>();
    for (const item of record.artifacts) {
      if (item === null || typeof item !== 'object') {
        throw new Error('artifact snapshot: artifacts holds an entry that is not an object');
      }
      const { digest, sizeBytes, content } = item as { digest?: unknown; sizeBytes?: unknown; content?: unknown };
      if (typeof digest !== 'string' || typeof sizeBytes !== 'number' || typeof content !== 'string') {
        throw new Error('artifact snapshot: artifacts holds an entry with missing fields');
      }
      const bytes = Buffer.from(content, 'base64');
      if (bytes.byteLength !== sizeBytes || computeDigest(bytes) !== digest) {
        throw new Error(`artifact snapshot: entry for ${digest} does not match its bytes`);
      }
      restored.set(digest, { manifest: { digest, sizeBytes }, bytes });
    }
    this.#artifacts.clear();
    for (const [digest, stored] of restored) this.#artifacts.set(digest, stored);
  }

  /** Apply one decoded command and resolve its waiter, if this member has one. */
  #apply(command: ArtifactCommand): void {
    const bytes = Buffer.from(command.content, 'base64');
    const answer: ArtifactWriteAnswer =
      bytes.byteLength !== command.sizeBytes
        ? { ok: false, code: 'E_ARTIFACT_MALFORMED' }
        : computeDigest(bytes) !== command.digest
          ? { ok: false, code: 'E_DIGEST_MISMATCH' }
          : this.#store(command.digest, bytes);
    const waiter = this.#waiters.get(command.id);
    if (waiter === undefined) return;
    this.#waiters.delete(command.id);
    waiter(answer);
  }

  #store(digest: ArtifactDigest, bytes: Buffer): ArtifactWriteAnswer {
    const existing = this.#artifacts.get(digest);
    if (existing !== undefined) {
      return { ok: true, manifest: { ...existing.manifest }, stored: false };
    }
    const manifest: ArtifactManifest = { digest, sizeBytes: bytes.byteLength };
    this.#artifacts.set(digest, { manifest, bytes: Buffer.from(bytes) });
    return { ok: true, manifest: { ...manifest }, stored: true };
  }
}
