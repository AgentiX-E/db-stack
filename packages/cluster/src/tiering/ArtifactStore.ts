/**
 * Content-addressed artifact identity and manifest primitives (invariant I3).
 *
 * An artifact is identified by exactly one digest of its bytes. There is no
 * monotonic version id: writing identical bytes twice is idempotent and never
 * creates a second manifest. Byte retrieval is delegated to a host-owned port,
 * so nothing about the underlying engine, filesystem, or SQL is assumed here.
 */

import { createHash } from 'node:crypto';

/** SHA-256 of an artifact's bytes: 64 lowercase hexadecimal characters. */
export type ArtifactDigest = string;

/** Compute the content address of a byte sequence. */
export function computeDigest(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Engine-agnostic identity metadata for one artifact. */
export interface ArtifactManifest {
  digest: ArtifactDigest;
  sizeBytes: number;
}

/** Callback port for host-owned backing bytes. */
export interface IArtifactByteSource {
  bytes(digest: ArtifactDigest): Uint8Array | undefined;
}

/** Result of registering content; stored is false when the digest already exists. */
export interface ArtifactResult {
  manifest: ArtifactManifest;
  stored: boolean;
}

/** Outcome of verifying content against a digest and the backing bytes. */
export interface ArtifactVerificationResult {
  valid: boolean;
  reason?: 'E_DIGEST_MISMATCH' | 'E_NO_SOURCE';
}

/** Registry of content-addressed manifests with an optional byte source. */
export class ArtifactStore {
  private readonly manifests = new Map<ArtifactDigest, ArtifactManifest>();

  constructor(private readonly source?: IArtifactByteSource) {}

  /** Register content by digest; repeated identical content is a no-op. */
  put(content: Uint8Array): ArtifactResult {
    const digest = computeDigest(content);
    const manifest: ArtifactManifest = { digest, sizeBytes: content.byteLength };
    const stored = !this.manifests.has(digest);
    if (stored) {
      this.manifests.set(digest, manifest);
    }
    return { manifest, stored };
  }

  /** Read bytes from the source port; a missing port or entry yields undefined. */
  get(digest: ArtifactDigest): Uint8Array | undefined {
    return this.source?.bytes(digest);
  }

  /** Verify content identity and, when possible, the bytes behind the digest. */
  verify(digest: ArtifactDigest, content: Uint8Array): ArtifactVerificationResult {
    if (computeDigest(content) !== digest) {
      return { valid: false, reason: 'E_DIGEST_MISMATCH' };
    }
    if (this.source === undefined) {
      return { valid: false, reason: 'E_NO_SOURCE' };
    }
    const bytes = this.source.bytes(digest);
    if (bytes === undefined || computeDigest(bytes) !== digest) {
      return { valid: false, reason: 'E_DIGEST_MISMATCH' };
    }
    return { valid: true };
  }

  /** Return a fresh, digest-sorted snapshot of all registered manifests. */
  list(): ArtifactManifest[] {
    return [...this.manifests.keys()].sort().map((digest) => {
      const manifest = this.manifests.get(digest)!;
      return { digest: manifest.digest, sizeBytes: manifest.sizeBytes };
    });
  }
}
