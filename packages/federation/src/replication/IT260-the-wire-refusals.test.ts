/**
 * The wire — one rule for an object, a number, a clock and an entry, asked the
 * way a peer would break it.
 *
 * IT-260. The three frame families each carried their own copy of the same
 * validation, and a mutation run scored 101 survivors across the federation
 * target: 52 of them in the three codecs. Reading them by hand produced the same
 * two findings over and over:
 *
 *   1. A clause that re-stated a predicate `Number.isInteger` or
 *      `Number.isFinite` already answers for every non-number. The codec could
 *      lose the clause and still refuse every frame — so no test *could* object,
 *      which is why the mutant lived.
 *   2. A rule that was never asked with a value of the wrong *type*, only with a
 *      value of the wrong *shape*. A `limit` of `0` was refused; a `limit` of
 *      `"10"` was never sent.
 *
 * The duplication is gone — `wire.ts` states each rule once — and the rows below
 * are the questions the old rows did not ask: a number written as text, a count
 * that is a fraction, a clock that is `Infinity` because `1e999` is valid JSON
 * text, and a frame whose `kind` names a different family while carrying this
 * one's fields.
 */

import { describe, expect, it } from 'vitest';

import { AE_PUSH_TYPE, decodeFetch, decodePush, decodeSummary, isAntiEntropyFrame } from './antientropyFrames';
import {
  BOOTSTRAP_DONE_TYPE,
  HANDOFF_END_TYPE,
  HANDOFF_TYPE,
  decodeBootstrapFrame,
  isBootstrapFrame,
} from './bootstrapFrames';
import { decodeHeartbeat, isHeartbeatFrame } from '../core/heartbeatFrame';
import { isFiniteNumber, isIntegerAtLeast, readClock, readEntry, readObject } from './wire';

// ── Fixtures ──

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const text = (raw: string): Uint8Array => new TextEncoder().encode(raw);

const entry = {
  key: 'a',
  value: 'v',
  nodeId: 'dc-a',
  hlc: { wallTime: 1, logical: 0, nodeId: 'dc-a' },
};

const digest = {
  shardId: 'default',
  root: 'f'.repeat(64),
  total: 1,
  depth: 1,
  leaves: [
    { prefix: '0', hash: 'h0', count: 1 },
    { prefix: '1', hash: 'h1', count: 0 },
  ],
};

// ── readObject ──

describe('The wire — an object, or nothing', () => {
  it('reads an object', () => {
    expect(readObject(bytes({ a: 1 }))).toEqual({ a: 1 });
  });

  it('refuses an empty payload, which is a body that was lost', () => {
    // `JSON.parse('')` throws, so the try answers what a length guard would have:
    // the two were the same rule, and the guard was a line nothing could tell
    // apart from the catch.
    expect(readObject(new Uint8Array())).toBeNull();
  });

  it('refuses text that is not JSON', () => {
    expect(readObject(text('{ not json'))).toBeNull();
  });

  it('refuses the four JSON values that are not an object', () => {
    for (const raw of ['null', '7', '"a string"', '[1,2,3]']) {
      expect(readObject(text(raw)), raw).toBeNull();
    }
  });
});

// ── isIntegerAtLeast ──

describe('The wire — a count is an integer at or above a floor', () => {
  it('accepts integers at the floor and above it', () => {
    expect(isIntegerAtLeast(0, 0)).toBe(true);
    expect(isIntegerAtLeast(0, 1)).toBe(false);
    expect(isIntegerAtLeast(1, 1)).toBe(true);
    expect(isIntegerAtLeast(5, 0)).toBe(true);
  });

  it('refuses a count written as text, because a string is not a quantity', () => {
    // The clause that made this work used to be `typeof value === 'number'`, and
    // the clause behind it, `Number.isInteger`, already answered `false` for a
    // string — so a mutant could delete the first and nothing objected.
    expect(isIntegerAtLeast('5', 0)).toBe(false);
    expect(isIntegerAtLeast('0', 0)).toBe(false);
  });

  it('refuses a fraction and the two infinities', () => {
    expect(isIntegerAtLeast(5.5, 0)).toBe(false);
    expect(isIntegerAtLeast(Number.POSITIVE_INFINITY, 0)).toBe(false);
    expect(isIntegerAtLeast(Number.NaN, 0)).toBe(false);
  });
});

// ── isFiniteNumber ──

describe('The wire — a duration is a finite number', () => {
  it('accepts a finite number, including the two that are not integers', () => {
    expect(isFiniteNumber(5)).toBe(true);
    expect(isFiniteNumber(0.5)).toBe(true);
    expect(isFiniteNumber(-1)).toBe(true);
  });

  it('refuses a number written as text, and both infinities', () => {
    expect(isFiniteNumber('5')).toBe(false);
    expect(isFiniteNumber(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isFiniteNumber(Number.NEGATIVE_INFINITY)).toBe(false);
    expect(isFiniteNumber(Number.NaN)).toBe(false);
    expect(isFiniteNumber(null)).toBe(false);
  });
});

// ── readClock / readEntry ──

describe('The wire — a clock and an entry', () => {
  it('reads a clock field by field', () => {
    expect(readClock({ wallTime: 1, logical: 2, nodeId: 'dc-a' })).toEqual({
      wallTime: 1,
      logical: 2,
      nodeId: 'dc-a',
    });
  });

  it('refuses a clock that is absent, null, or a number', () => {
    expect(readClock(undefined)).toBeNull();
    expect(readClock(null)).toBeNull();
    expect(readClock(7)).toBeNull();
  });

  it('refuses a clock whose wall time is text or infinite', () => {
    expect(readClock({ wallTime: '1', logical: 0, nodeId: 'dc-a' })).toBeNull();
    // `1e999` is the one infinity JSON *text* can carry, and it is the value that
    // makes `now - lastSeen > timeout` false for ever.
    expect(readClock(JSON.parse('{"wallTime":1e999,"logical":0,"nodeId":"dc-a"}'))).toBeNull();
  });

  it('refuses a clock whose logical counter is a fraction', () => {
    expect(readClock({ wallTime: 1, logical: 1.5, nodeId: 'dc-a' })).toBeNull();
    expect(readClock({ wallTime: 1, logical: '0', nodeId: 'dc-a' })).toBeNull();
  });

  it('refuses a clock whose node is not a string', () => {
    expect(readClock({ wallTime: 1, logical: 0, nodeId: 7 })).toBeNull();
  });

  it('reads an entry field by field', () => {
    expect(readEntry(entry)).toEqual(entry);
  });

  it('refuses an entry that is absent, null, or a number', () => {
    expect(readEntry(undefined)).toBeNull();
    expect(readEntry(null)).toBeNull();
    expect(readEntry(5)).toBeNull();
  });

  it('refuses an entry whose key, value or node is not a string', () => {
    expect(readEntry({ ...entry, key: 7 })).toBeNull();
    expect(readEntry({ ...entry, value: 7 })).toBeNull();
    expect(readEntry({ ...entry, nodeId: 7 })).toBeNull();
  });

  it('refuses an entry whose clock is absent, null or a number', () => {
    expect(readEntry({ ...entry, hlc: undefined })).toBeNull();
    expect(readEntry({ ...entry, hlc: null })).toBeNull();
    expect(readEntry({ ...entry, hlc: 1 })).toBeNull();
  });
});

// ── The frame families ──

describe('The wire — each family knows its own names and no others', () => {
  it('answers only for the type names its family owns', () => {
    expect(isAntiEntropyFrame(AE_PUSH_TYPE)).toBe(true);
    expect(isAntiEntropyFrame('bootstrap_chunk')).toBe(false);
    expect(isBootstrapFrame('handoff_end')).toBe(true);
    expect(isBootstrapFrame(undefined)).toBe(false);
    expect(isBootstrapFrame('fed_heartbeat')).toBe(false);
    expect(isHeartbeatFrame('fed_heartbeat')).toBe(true);
    expect(isHeartbeatFrame(undefined)).toBe(false);
  });
});

// ── decodeFetch ──

describe('The wire — a fetch frame that says "request" and carries a reply', () => {
  const request = { kind: 'request', shardId: 'default', prefix: '0', afterKey: null, limit: 10 };

  it('reads a request and a page', () => {
    expect(decodeFetch(bytes(request))).toEqual(request);
    const page = {
      kind: 'reply',
      shardId: 'default',
      prefix: '0',
      entries: [entry],
      more: true,
      nextAfterKey: 'a',
    };
    expect(decodeFetch(bytes({ ...page, more: false, nextAfterKey: null }))).not.toBeNull();
    expect(decodeFetch(bytes(page))).not.toBeNull();
  });

  it('refuses a kind from the summary family even when the reply fields are present', () => {
    // The guard was asked only with a body whose *other* fields were missing, so
    // the reply branch refused it anyway. A kind is a name for the frame, and a
    // frame named `summary` that carries entries is not a page.
    expect(
      decodeFetch(bytes({ ...request, kind: 'summary', entries: [], more: false, nextAfterKey: null })),
    ).toBeNull();
    expect(
      decodeFetch(
        bytes({ kind: 'probe', shardId: 'default', prefix: '0', entries: [], more: false, nextAfterKey: null }),
      ),
    ).toBeNull();
  });

  it('refuses a limit that is zero, a fraction, text, or absent', () => {
    expect(decodeFetch(bytes({ ...request, limit: 0 }))).toBeNull();
    expect(decodeFetch(bytes({ ...request, limit: 1.5 }))).toBeNull();
    expect(decodeFetch(bytes({ ...request, limit: '10' }))).toBeNull();
    expect(decodeFetch(bytes({ ...request, limit: undefined }))).toBeNull();
  });

  it('refuses a cursor that is not a string and not null', () => {
    expect(decodeFetch(bytes({ ...request, afterKey: 7 }))).toBeNull();
    expect(decodeFetch(bytes({ ...request, afterKey: {} }))).toBeNull();
  });

  it('refuses a page whose "more" and cursor disagree with its entries', () => {
    const page = { kind: 'reply', shardId: 'default', prefix: '0', entries: [entry] };
    expect(decodeFetch(bytes({ ...page, more: true, nextAfterKey: null }))).toBeNull();
    expect(decodeFetch(bytes({ ...page, more: false, nextAfterKey: 'a' }))).toBeNull();
    expect(decodeFetch(bytes({ ...page, more: true, nextAfterKey: 'b' }))).toBeNull();
  });

  it('refuses a page whose keys are not increasing', () => {
    const twice = { ...entry, key: 'b' };
    const page = { kind: 'reply', shardId: 'default', prefix: '0', more: false, nextAfterKey: null };
    expect(decodeFetch(bytes({ ...page, entries: [twice, entry] }))).toBeNull();
    expect(decodeFetch(bytes({ ...page, entries: [entry, entry] }))).toBeNull();
  });
});

// ── decodeSummary ──

describe('The wire — a summary body', () => {
  it('reads all four kinds', () => {
    expect(decodeSummary(bytes({ kind: 'probe', shardId: 'default' }))).not.toBeNull();
    expect(decodeSummary(bytes({ kind: 'probe-reply', shardId: 'default', digest }))).not.toBeNull();
    expect(decodeSummary(bytes({ kind: 'request', shardId: 'default', digest }))).not.toBeNull();
    expect(decodeSummary(bytes({ kind: 'reply', shardId: 'default', digest, want: ['0'] }))).not.toBeNull();
  });

  it('refuses a kind that is none of the four, even with a reply’s fields', () => {
    expect(decodeSummary(bytes({ kind: 'push', shardId: 'default', digest, want: [] }))).toBeNull();
  });

  it('refuses a digest that is null or not an object', () => {
    // `null` is the case that separates "the guard refused it" from "the guard was
    // gone": without the guard, reading `.shardId` of `null` throws, and a decoder
    // that throws on a peer's frame is a process that dies on a bad packet.
    expect(decodeSummary(bytes({ kind: 'request', shardId: 'default', digest: null }))).toBeNull();
    expect(decodeSummary(bytes({ kind: 'request', shardId: 'default', digest: 7 }))).toBeNull();
  });

  it('refuses a total that is text or infinite', () => {
    expect(decodeSummary(bytes({ kind: 'request', shardId: 'default', digest: { ...digest, total: '1' } }))).toBeNull();
    // `1e999` cannot be written by `JSON.stringify`; it is text a peer can send.
    const infinite = `{"kind":"request","shardId":"default","digest":${JSON.stringify(digest).replace(
      '"total":1',
      '"total":1e999',
    )}}`;
    expect(decodeSummary(text(infinite))).toBeNull();
  });

  it('refuses a depth that is zero, a fraction, or text', () => {
    for (const depth of [1.5, '1']) {
      expect(
        decodeSummary(bytes({ kind: 'request', shardId: 'default', digest: { ...digest, depth } })),
        String(depth),
      ).toBeNull();
    }
    // A depth of zero is the one that only its own rule refuses: `2 ** 0` is one
    // leaf, so a digest that says "no levels" and carries the single leaf that
    // matches decodes as a complete tree unless the floor is checked.
    expect(
      decodeSummary(
        bytes({
          kind: 'request',
          shardId: 'default',
          digest: { ...digest, depth: 0, leaves: [{ prefix: '', hash: 'h', count: 0 }] },
        }),
      ),
    ).toBeNull();
  });

  it('refuses a leaf that is null or not an object', () => {
    const two = (leaf: unknown) => ({ ...digest, leaves: [leaf, digest.leaves[1]!] });
    expect(decodeSummary(bytes({ kind: 'request', shardId: 'default', digest: two(null) }))).toBeNull();
    expect(decodeSummary(bytes({ kind: 'request', shardId: 'default', digest: two(7) }))).toBeNull();
  });

  it('refuses a leaf count that is negative, a fraction or text', () => {
    const withCount = (count: unknown) => ({
      ...digest,
      leaves: [{ prefix: '0', hash: 'h0', count }, digest.leaves[1]!],
    });
    for (const count of [-1, 1.5, '1']) {
      expect(
        decodeSummary(bytes({ kind: 'request', shardId: 'default', digest: withCount(count) })),
        String(count),
      ).toBeNull();
    }
  });
});

// ── decodePush ──

describe('The wire — a push body', () => {
  it('reads a bucket', () => {
    const push = { shardId: 'default', prefix: '0', entries: [entry], more: false };
    expect(decodePush(bytes(push))).toEqual(push);
  });

  it('refuses an entry that is null or a number', () => {
    for (const broken of [null, 7]) {
      expect(decodePush(bytes({ shardId: 'default', prefix: '0', entries: [broken], more: false }))).toBeNull();
    }
  });

  it('reads "more" as true only when it is literally true', () => {
    const push = { shardId: 'default', prefix: '0', entries: [entry], more: 'yes' };
    expect(decodePush(bytes(push))?.more).toBe(false);
  });
});

// ── decodeBootstrapFrame ──

describe('The wire — bootstrap frames', () => {
  const head = { transferId: 't-1', shardId: 'default' };

  it('refuses a request whose chunk index or floor is text or negative', () => {
    const request = { ...head, nextChunk: 0, fromLsn: 0 };
    expect(decodeBootstrapFrame('bootstrap_request', bytes({ ...request, nextChunk: '0' }))).toBeNull();
    expect(decodeBootstrapFrame('bootstrap_request', bytes({ ...request, nextChunk: -1 }))).toBeNull();
    expect(decodeBootstrapFrame('bootstrap_request', bytes({ ...request, fromLsn: 1.5 }))).toBeNull();
  });

  it('refuses a chunk whose index is past its total, or whose total is zero', () => {
    const chunk = { ...head, chunkIndex: 0, totalChunks: 1, snapshotLsn: 0, entries: [entry] };
    expect(decodeBootstrapFrame('bootstrap_chunk', bytes({ ...chunk, chunkIndex: 3 }))).toBeNull();
    expect(decodeBootstrapFrame('bootstrap_chunk', bytes({ ...chunk, totalChunks: 0 }))).toBeNull();
    expect(decodeBootstrapFrame('bootstrap_chunk', bytes({ ...chunk, totalChunks: 0, chunkIndex: 0 }))).toBeNull();
  });

  it('refuses a chunk whose entry is null or whose entries field is not a list', () => {
    const chunk = { ...head, chunkIndex: 0, totalChunks: 1, snapshotLsn: 0, entries: [entry] };
    expect(decodeBootstrapFrame('bootstrap_chunk', bytes({ ...chunk, entries: [null] }))).toBeNull();
    expect(decodeBootstrapFrame('bootstrap_chunk', bytes({ ...chunk, entries: entry }))).toBeNull();
  });

  it('refuses a handoff whose entry clock is absent, null or a number', () => {
    const handoff = { ...head, lsn: 1, entry };
    for (const hlc of [undefined, null, 1]) {
      expect(
        decodeBootstrapFrame(HANDOFF_TYPE, bytes({ ...handoff, entry: { ...entry, hlc } })),
        String(hlc),
      ).toBeNull();
    }
  });

  it('reads an absent "complete" as finished, and a false one as unfinished', () => {
    const done = { ...head, lastLsn: 0 };
    expect((decodeBootstrapFrame(HANDOFF_END_TYPE, bytes(done)) as { body: { complete: boolean } }).body.complete).toBe(
      true,
    );
    expect(
      (decodeBootstrapFrame(HANDOFF_END_TYPE, bytes({ ...done, complete: false })) as { body: { complete: boolean } })
        .body.complete,
    ).toBe(false);
    expect(decodeBootstrapFrame(HANDOFF_END_TYPE, bytes({ ...done, complete: 'yes' }))).toBeNull();
  });

  it('refuses a type this family does not own, and a done frame with no floor', () => {
    expect(decodeBootstrapFrame('bootstrap_nope', bytes({ ...head, highWaterMark: 0 }))).toBeNull();
    expect(decodeBootstrapFrame(BOOTSTRAP_DONE_TYPE, bytes(head))).toBeNull();
  });
});

// ── decodeHeartbeat ──

describe('The wire — a heartbeat', () => {
  const beat = {
    dcId: 'dc-east',
    nodeId: 'dc-east',
    seq: 1,
    sentAt: 1_700_000_000_000,
    hlc: { wallTime: 1_700_000_000_000, logical: 0, nodeId: 'dc-east' },
    appliedCount: 0,
  };

  it('reads a complete heartbeat', () => {
    expect(decodeHeartbeat(bytes(beat))).toEqual(beat);
  });

  it('refuses a sequence that is zero, a fraction or text', () => {
    for (const seq of [0, 1.5, '1']) {
      expect(decodeHeartbeat(bytes({ ...beat, seq })), String(seq)).toBeNull();
    }
  });

  it('refuses a send time or an applied count that is text or infinite', () => {
    expect(decodeHeartbeat(bytes({ ...beat, sentAt: '1' }))).toBeNull();
    expect(decodeHeartbeat(bytes({ ...beat, appliedCount: '1' }))).toBeNull();
    const infinite =
      '{"dcId":"dc-east","nodeId":"dc-east","seq":1,"sentAt":1e999,' +
      '"hlc":{"wallTime":1,"logical":0,"nodeId":"dc-east"},"appliedCount":0}';
    expect(decodeHeartbeat(text(infinite))).toBeNull();
  });

  it('refuses a clock that is absent, null or a number', () => {
    for (const hlc of [undefined, null, 1]) {
      expect(decodeHeartbeat(bytes({ ...beat, hlc })), String(hlc)).toBeNull();
    }
  });

  it('refuses a clock whose wall time is text, whose logical counter is a fraction, or whose node is a number', () => {
    expect(decodeHeartbeat(bytes({ ...beat, hlc: { ...beat.hlc, wallTime: '1' } }))).toBeNull();
    expect(decodeHeartbeat(bytes({ ...beat, hlc: { ...beat.hlc, logical: 1.5 } }))).toBeNull();
    expect(decodeHeartbeat(bytes({ ...beat, hlc: { ...beat.hlc, nodeId: 7 } }))).toBeNull();
  });

  it('refuses an empty datacenter or node name', () => {
    expect(decodeHeartbeat(bytes({ ...beat, dcId: '' }))).toBeNull();
    expect(decodeHeartbeat(bytes({ ...beat, nodeId: '' }))).toBeNull();
  });
});
