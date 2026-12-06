/**
 * IT-160 — anti-entropy wire types carry the documented `fed_` prefix.
 *
 * Contract (docs/api-reference.md:1451-1452): the control-frame table lists
 * `fed_ae_summary` for AE_SUMMARY_TYPE and `fed_ae_push` for AE_PUSH_TYPE, and
 * states the type string is the sole basis for frame routing. The constants
 * carried `ae_summary` / `ae_push`, so a documented inbound control frame was
 * not recognised by isAntiEntropyFrame() and was decoded as a replicate
 * envelope instead.
 */

import { describe, it, expect } from 'vitest';
import { makeHLC } from '../../hlc/HLC';
import type { DatasetDigest } from '../../interfaces/replication/IAntiEntropy';
import { AE_PUSH_TYPE, AE_SUMMARY_TYPE, buildSummaryRequest, isAntiEntropyFrame } from '../antientropyFrames';

const ts = makeHLC(1_700_000_000_000n, 3, 'dc-a');
const digest: DatasetDigest = {
  shardId: 'default',
  depth: 1,
  root: 'root-hash',
  total: 0,
  leaves: [
    { prefix: '0', hash: 'h0', count: 0 },
    { prefix: '1', hash: 'h1', count: 0 },
  ],
};

describe('IT-160: documented AE wire type strings', () => {
  it('exports the documented type values', () => {
    expect(AE_SUMMARY_TYPE).toBe('fed_ae_summary');
    expect(AE_PUSH_TYPE).toBe('fed_ae_push');
  });

  it('builds a summary frame with the documented type', () => {
    const frame = buildSummaryRequest('m1', 'dc-a', 'dc-b', { kind: 'request', shardId: 'default', digest }, ts);
    expect(frame.type).toBe('fed_ae_summary');
  });

  it('recognises the documented inbound control-frame types', () => {
    expect(isAntiEntropyFrame('fed_ae_summary')).toBe(true);
    expect(isAntiEntropyFrame('fed_ae_push')).toBe(true);
    expect(isAntiEntropyFrame('ae_summary')).toBe(false);
  });
});
