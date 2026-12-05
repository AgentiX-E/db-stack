/**
 * IT-180-B: content-addressed artifact identity and manifest primitives.
 *
 * Invariant I3: an artifact is identified by one content digest. There is no
 * monotonic version id, and repeat writes of identical bytes are idempotent.
 * Byte access is delegated to a host-owned port backed by a real in-memory Map;
 * a missing port fails closed instead of fabricating bytes. No mocks, no stubs.
 */

import { describe, it, expect } from 'vitest';
import {
  ArtifactStore,
  computeDigest,
  type ArtifactDigest,
  type IArtifactByteSource,
} from '../../tiering/ArtifactStore';

const EMPTY_DIGEST = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** A real in-memory byte store behind the port; nothing is faked here. */
function memoryByteSource(
  entries: Iterable<readonly [ArtifactDigest, Uint8Array]> = [],
): IArtifactByteSource & { map: Map<ArtifactDigest, Uint8Array> } {
  const map = new Map<ArtifactDigest, Uint8Array>(entries);
  return {
    map,
    bytes(digest: ArtifactDigest): Uint8Array | undefined {
      return map.get(digest);
    },
  };
}

describe('IT-180-B ArtifactStore', () => {
  describe('computeDigest', () => {
    it('is deterministic and returns a 64-character lowercase hex digest', () => {
      const content = utf8('artifact-payload');
      const first = computeDigest(content);
      const second = computeDigest(utf8('artifact-payload'));
      expect(first).toBe(second);
      expect(first).toMatch(/^[0-9a-f]{64}$/);
    });

    it('changes whenever any byte of the content changes', () => {
      const base = new Uint8Array([1, 2, 3, 4]);
      const altered = new Uint8Array([1, 2, 9, 4]);
      const extended = new Uint8Array([1, 2, 3, 4, 0]);
      expect(computeDigest(base)).not.toBe(computeDigest(altered));
      expect(computeDigest(base)).not.toBe(computeDigest(extended));
    });

    it('digests empty content and depends only on the byte sequence', () => {
      expect(computeDigest(new Uint8Array(0))).toBe(EMPTY_DIGEST);
      expect(computeDigest(new Uint8Array([97, 98]))).toBe(computeDigest(utf8('ab')));
    });
  });

  describe('put', () => {
    it('reports stored=true on the first insert with the exact manifest', () => {
      const store = new ArtifactStore();
      const content = utf8('first-write');
      const result = store.put(content);
      expect(result.stored).toBe(true);
      expect(result.manifest.digest).toBe(computeDigest(content));
      expect(result.manifest.sizeBytes).toBe(content.byteLength);
    });

    it('is idempotent: an identical digest is stored=false with no version bump', () => {
      const store = new ArtifactStore();
      const first = store.put(utf8('same-bytes'));
      const second = store.put(utf8('same-bytes'));
      expect(first.stored).toBe(true);
      expect(second.stored).toBe(false);
      expect(second.manifest.digest).toBe(first.manifest.digest);
      expect(store.list()).toHaveLength(1);
      // No monotonic version field exists on the manifest: identity is content only.
      expect(Object.keys(second.manifest).sort()).toEqual(['digest', 'sizeBytes']);
    });

    it('accepts empty content', () => {
      const store = new ArtifactStore();
      const result = store.put(new Uint8Array(0));
      expect(result.stored).toBe(true);
      expect(result.manifest.digest).toBe(EMPTY_DIGEST);
      expect(result.manifest.sizeBytes).toBe(0);
      expect(store.list()).toHaveLength(1);
    });
  });

  describe('list', () => {
    it('returns manifests sorted by digest in a fresh, mutation-safe snapshot', () => {
      const store = new ArtifactStore();
      const digests = [
        store.put(utf8('zebra')).manifest.digest,
        store.put(utf8('alpha')).manifest.digest,
        store.put(utf8('middle')).manifest.digest,
      ];
      const snapshot = store.list();
      expect(snapshot.map((item) => item.digest)).toEqual([...digests].sort());

      snapshot.pop();
      snapshot[0]!.sizeBytes = -1;
      const again = store.list();
      expect(again).toHaveLength(3);
      expect(again.map((item) => item.digest)).toEqual([...digests].sort());
      expect(again.every((item) => item.sizeBytes >= 0)).toBe(true);
    });

    it('returns an empty snapshot when nothing was put (no-op without a store)', () => {
      expect(new ArtifactStore().list()).toEqual([]);
    });
  });

  describe('get', () => {
    it('reads bytes from the injected source, which is the authority for bytes', () => {
      const digest = computeDigest(utf8('stored-elsewhere')) as ArtifactDigest;
      const source = memoryByteSource([[digest, utf8('stored-elsewhere')]]);
      const store = new ArtifactStore(source);
      expect(store.get(digest)).toEqual(utf8('stored-elsewhere'));
      // The registry is independent of the source: this digest was never put.
      expect(store.list()).toEqual([]);
    });

    it('returns undefined when no source port is registered', () => {
      const store = new ArtifactStore();
      expect(store.get(computeDigest(utf8('anything')))).toBeUndefined();
    });

    it('returns undefined for an unknown digest', () => {
      const source = memoryByteSource();
      const store = new ArtifactStore(source);
      expect(store.get('unknown-digest')).toBeUndefined();
    });
  });

  describe('verify', () => {
    it('rejects a content digest mismatch before consulting any port', () => {
      const source = memoryByteSource();
      const store = new ArtifactStore(source);
      const digest = computeDigest(utf8('expected'));
      expect(store.verify(digest, utf8('different'))).toEqual({
        valid: false,
        reason: 'E_DIGEST_MISMATCH',
      });
      expect(new ArtifactStore().verify(digest, utf8('different'))).toEqual({
        valid: false,
        reason: 'E_DIGEST_MISMATCH',
      });
    });

    it('fails closed with E_NO_SOURCE when content matches but no port exists', () => {
      const content = utf8('content');
      const store = new ArtifactStore();
      expect(store.verify(computeDigest(content), content)).toEqual({
        valid: false,
        reason: 'E_NO_SOURCE',
      });
    });

    it('accepts matching content and matching source bytes', () => {
      const content = utf8('verified-content');
      const digest = computeDigest(content);
      const source = memoryByteSource([[digest, utf8('verified-content')]]);
      const store = new ArtifactStore(source);
      expect(store.verify(digest, content)).toEqual({ valid: true });
    });

    it('rejects source bytes that do not match the digest', () => {
      const content = utf8('original-content');
      const digest = computeDigest(content);
      const source = memoryByteSource([[digest, utf8('corrupted-content')]]);
      const store = new ArtifactStore(source);
      expect(store.verify(digest, content)).toEqual({
        valid: false,
        reason: 'E_DIGEST_MISMATCH',
      });
    });

    it('fails closed when the source has no bytes for the digest', () => {
      const content = utf8('absent-bytes');
      const digest = computeDigest(content);
      const store = new ArtifactStore(memoryByteSource());
      expect(store.verify(digest, content)).toEqual({
        valid: false,
        reason: 'E_DIGEST_MISMATCH',
      });
    });
  });

  it('never mutates the input byte arrays passed to its methods', () => {
    const content = utf8('immutable-input');
    const before = Array.from(content);
    const digest = computeDigest(content);
    const source = memoryByteSource([[digest, utf8('immutable-input')]]);
    const store = new ArtifactStore(source);
    store.put(content);
    store.verify(digest, content);
    store.get(digest);
    store.list();
    expect(Array.from(content)).toEqual(before);
  });
});
