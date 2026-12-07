/**
 * IT-157 — A digest with too few leaves is malformed, not "I hold nothing".
 *
 * antientropyFrames.ts:152-158: "Strict on the digest, because a digest that
 * is accepted while missing a field is worse than one that is rejected:
 * `leaves: []` parses fine and means 'I hold nothing', which would have this
 * node push its entire dataset to a peer that simply could not encode its
 * answer. The depth is checked against the leaves actually present for the
 * same reason."
 *
 * AntiEntropy.ts builds a complete tree: `for (index = 0; index < 2 ** depth;
 * index++)`. A digest with a different leaf count describes buckets that never
 * lined up, and must be rejected before reconciliation treats it as agreement.
 */

import { describe, it, expect } from 'vitest';
import { decodeSummary } from '../antientropyFrames';
import type { DatasetDigest } from '../../interfaces/replication/IAntiEntropy';

function encode(body: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(body));
}

const full: DatasetDigest = {
  shardId: 'default',
  depth: 2,
  root: 'root-hash',
  total: 3,
  leaves: [
    { prefix: '00', hash: 'h00', count: 1 },
    { prefix: '01', hash: 'h01', count: 1 },
    { prefix: '10', hash: 'h10', count: 1 },
    { prefix: '11', hash: 'h11', count: 0 },
  ],
};

describe('IT-157: decodeDigest rejects an incomplete leaf set', () => {
  it('rejects an empty leaf set at depth 2', () => {
    const malformed = { ...full, leaves: [] };
    expect(decodeSummary(encode({ kind: 'request', shardId: 'default', digest: malformed }))).toBeNull();
  });

  it('rejects a partial leaf set (fewer than 2 ** depth)', () => {
    const malformed = { ...full, leaves: full.leaves.slice(0, 3) };
    expect(decodeSummary(encode({ kind: 'reply', shardId: 'default', digest: malformed, want: ['00'] }))).toBeNull();
  });

  it('keeps a complete leaf set decodable', () => {
    const decoded = decodeSummary(encode({ kind: 'request', shardId: 'default', digest: full }));
    expect(decoded).not.toBeNull();
    // The union now has probe bodies, which carry no digest by design; this
    // request is one of the two kinds that do.
    expect(decoded?.kind).toBe('request');
    if (decoded?.kind !== 'request') throw new Error('expected a digest request');
    expect(decoded.digest.leaves).toHaveLength(4);
  });

  // The strict decoder's remaining defensive branches. The empty-leaf fix
  // changed the branch distribution of decodeDigest, so these guards — all
  // promise "reject an unreadable digest" — are pinned here rather than left
  // uncovered. Each makes exactly one field malformed against an otherwise
  // complete, valid digest.
  it('rejects a malformed digest field', () => {
    const req = (digest: unknown): Uint8Array => encode({ kind: 'request', shardId: 'default', digest });
    expect(decodeSummary(req({ ...full, shardId: 7 }))).toBeNull();
    expect(decodeSummary(req({ ...full, root: 7 }))).toBeNull();
    expect(decodeSummary(req({ ...full, leaves: 'not-an-array' }))).toBeNull();
  });

  it('rejects a malformed leaf field', () => {
    const broken = (leaf: unknown) => ({
      ...full,
      leaves: [leaf, ...full.leaves.slice(1)],
    });
    const req = (digest: unknown): Uint8Array => encode({ kind: 'request', shardId: 'default', digest });
    expect(decodeSummary(req(broken({ prefix: 7, hash: 'h', count: 0 })))).toBeNull();
    expect(decodeSummary(req(broken({ prefix: '00', hash: 7, count: 0 })))).toBeNull();
    expect(decodeSummary(req(broken({ prefix: '00', hash: 'h', count: 1.5 })))).toBeNull();
  });
});
