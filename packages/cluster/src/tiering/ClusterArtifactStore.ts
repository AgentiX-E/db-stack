/**
 * The client half of a replicated content-addressed artifact store.
 *
 * An artifact becomes an entry in the replicated log, and the register on every replica
 * computes the manifest and `stored` from that entry. A `put` is answered only after this
 * member has applied the entry the leader committed, so an artifact reported as stored is
 * an artifact that survived the quorum; a duplicate arrives at the same register state on
 * every replica and is reported `stored: false` everywhere.
 *
 * Reads are answered from this member's applied state, after reaching the read barrier when
 * the port can prove one. The proof is the port's, not this class's: a barrier answers the
 * index this member must apply before it may serve the read, and an unproven answer serves
 * the committed state this replica already holds — which is what a replica that applied
 * the entry before a failover answers.
 *
 * @module tiering/ClusterArtifactStore
 */

import { randomUUID } from 'node:crypto';

import type { RaftAdapter, ReadProof } from '../consensus/core/RaftAdapter';
import type { RaftGroup } from '../consensus/core/RaftGroup';

import { ARTIFACT_ENTRY_TYPE, encodeArtifact } from './ArtifactCommand';
import { ArtifactRegister, type ArtifactRegisterState } from './ArtifactRegister';
import {
  computeDigest,
  type ArtifactDigest,
  type ArtifactManifest,
  type ArtifactResult,
  type ArtifactVerificationResult,
} from './ArtifactStore';

/** The contract's refusal code, shared with the decision layer. */
export const ARTIFACT_NOT_ORDERED = 'E_NOT_ORDERED';

/** This member cannot order a write, and names the leader to retry at. */
export class ArtifactNotOrderedByMemberError extends Error {
  readonly code = ARTIFACT_NOT_ORDERED;

  constructor(
    readonly digest: ArtifactDigest,
    readonly leaderId: number | null,
  ) {
    super(
      leaderId === null
        ? `this member does not order artifacts and knows of no leader (digest '${digest}')`
        : `this member does not order artifacts; the leader is ${leaderId} (digest '${digest}')`,
    );
    this.name = 'ArtifactNotOrderedByMemberError';
  }
}

/** A committed artifact entry whose bytes did not match the digest it claimed. */
export class ArtifactDigestMismatchError extends Error {
  readonly code = 'E_DIGEST_MISMATCH';

  constructor(readonly digest: ArtifactDigest) {
    super(`artifact bytes do not match digest ${digest}`);
    this.name = 'ArtifactDigestMismatchError';
  }
}

/** A committed artifact entry whose declared size did not match its bytes. */
export class ArtifactMalformedError extends Error {
  readonly code = 'E_ARTIFACT_MALFORMED';

  constructor(readonly digest: ArtifactDigest) {
    super(`artifact entry for ${digest} is malformed: its size does not match its bytes`);
    this.name = 'ArtifactMalformedError';
  }
}

/** An artifact, as the consensus layer receives it. */
export interface ArtifactProposal {
  readonly msgId: string;
  readonly command: string;
  readonly type: string;
  readonly data: string;
}

/**
 * What the store needs from the consensus layer, and nothing else.
 *
 * The same four calls the decision log asks for — submit, wait until applied, whether this
 * member orders, and who does — plus an optional barrier for the read path. A port rather
 * than a direct dependency on `RaftGroup` so that a host driving `RaftAdapter` directly can
 * hand in the same functions.
 */
export interface ArtifactReplicationPort {
  /** Submit an entry and report the position it committed at. */
  proposeAt(entry: ArtifactProposal): Promise<{ index: number; term: number }>;
  /** Resolve once this member's replica has applied `index`. */
  waitForApplied(index: number): Promise<void>;
  /** Whether this member orders entries now. */
  isLeader(): Promise<boolean>;
  /** Who orders them, when this member does not. */
  leaderId(): Promise<number | null>;
  /** Whether this member may answer a read from its own state, and the index to reach. */
  readBarrier?(): Promise<ReadProof>;
}

export interface ClusterArtifactStoreOptions {
  readonly port: ArtifactReplicationPort;
  readonly register: ArtifactRegister;
  /** How long a write waits for its own entry to be applied. */
  readonly timeoutMs?: number;
}

/** The default apply deadline. */
export const DEFAULT_ARTIFACT_TIMEOUT_MS = 5_000;

export class ClusterArtifactStore {
  readonly #port: ArtifactReplicationPort;
  readonly #register: ArtifactRegister;
  readonly #timeoutMs: number;

  constructor(options: ClusterArtifactStoreOptions) {
    this.#port = options.port;
    this.#register = options.register;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_ARTIFACT_TIMEOUT_MS;
  }

  /**
   * Store content by digest; repeated identical content is a no-op.
   *
   * The answer — including `stored` — is the one every replica computed when it applied the
   * entry, so two members racing to store the same bytes agree on which of them stored it.
   */
  async put(content: Uint8Array): Promise<ArtifactResult> {
    const digest = computeDigest(content);
    if (!(await this.#port.isLeader())) {
      throw new ArtifactNotOrderedByMemberError(digest, await this.#port.leaderId());
    }

    const id = randomUUID();
    const pending = this.#register.expect(id, this.#timeoutMs);
    try {
      const position = await this.#port.proposeAt({
        msgId: id,
        command: ARTIFACT_ENTRY_TYPE,
        type: ARTIFACT_ENTRY_TYPE,
        data: encodeArtifact({
          id,
          op: 'put',
          digest,
          sizeBytes: content.byteLength,
          content: Buffer.from(content).toString('base64'),
        }),
      });
      await this.#port.waitForApplied(position.index);
      const answer = await pending.answer;
      if (!answer.ok) {
        if (answer.code === 'E_DIGEST_MISMATCH') throw new ArtifactDigestMismatchError(digest);
        throw new ArtifactMalformedError(digest);
      }
      return { manifest: answer.manifest, stored: answer.stored };
    } catch (error) {
      pending.abandon();
      throw error;
    }
  }

  /**
   * Read the bytes stored under a digest.
   *
   * A proven read barrier is waited for before the local state is read; without one the
   * answer is this replica's committed state, which is the state a node that already
   * applied the entry serves after a failover.
   */
  async get(digest: ArtifactDigest): Promise<Uint8Array | undefined> {
    const proof = await this.#port.readBarrier?.();
    if (proof?.proven === true) await this.#port.waitForApplied(proof.index);
    return this.#register.bytes(digest);
  }

  /** Verify content against its digest and the bytes this cluster stored. */
  async verify(digest: ArtifactDigest, content: Uint8Array): Promise<ArtifactVerificationResult> {
    if (computeDigest(content) !== digest) {
      return { valid: false, reason: 'E_DIGEST_MISMATCH' };
    }
    const bytes = await this.get(digest);
    if (bytes === undefined) {
      return { valid: false, reason: 'E_NO_SOURCE' };
    }
    return { valid: true };
  }

  /** Return a fresh, digest-sorted snapshot of all registered manifests. */
  async list(): Promise<ArtifactManifest[]> {
    return this.#register.list();
  }

  /** What this replica's register has consumed. */
  state(): ArtifactRegisterState {
    return this.#register.state();
  }
}

/** The port for a `RaftGroup`. */
export function raftGroupArtifactPort(group: RaftGroup): ArtifactReplicationPort {
  return {
    proposeAt: (entry) => group.proposeAt(entry),
    waitForApplied: (index) => group.waitForApplied(index),
    isLeader: () => group.isLeader(),
    leaderId: () => group.getLeader(),
    readBarrier: () => group.getRaftAdapter().readBarrier(),
  };
}

/** The port for a bare `RaftAdapter`. */
export function raftAdapterArtifactPort(
  adapter: RaftAdapter,
  options: { appliedTimeoutMs?: number } = {},
): ArtifactReplicationPort {
  const timeoutMs = options.appliedTimeoutMs ?? DEFAULT_ARTIFACT_TIMEOUT_MS;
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
          throw new Error(`artifact entry ${index} committed but this replica stopped applying short of it`);
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
    isLeader: () => adapter.isLeader(),
    leaderId: () => adapter.getLeader(),
    readBarrier: () => adapter.readBarrier(),
  };
}
