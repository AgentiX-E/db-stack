/**
 * Bootstrap frames — the refusals, and the two fields a sender may leave out.
 *
 * IT-222. `bootstrapFrames.ts` stood at 88.27 % with 23 survivors, all of one
 * shape: a validation guard mutated to `false`, or a wire constant mutated to
 * the empty string. The codec is almost entirely refusals, and the suite that
 * judged it only ever read frames this build produced.
 *
 * A bootstrap is the one transfer in this package that moves a whole dataset, so
 * the decoder is where "chunk 7 of 3" and "a snapshot at a log position that is
 * not a position" are stopped. Neither is a crash: both are a receiver that
 * applies half a snapshot and then reports convergence, which is why every row
 * below exists.
 *
 * Two fields are deliberately optional, and they are the interesting ones:
 * `complete` absent means `true` (a build that predates the field always
 * finished), and `complete: false` means an incomplete handoff. A decoder that
 * reads absence as `false` makes every older peer trigger a full re-bootstrap on
 * every handoff — a loop no counter would show as an error.
 */

import { describe, expect, it } from 'vitest';
import {
  BOOTSTRAP_CHUNK_TYPE,
  BOOTSTRAP_DONE_TYPE,
  BOOTSTRAP_FRAME_TYPES,
  BOOTSTRAP_REQUEST_TYPE,
  HANDOFF_END_TYPE,
  HANDOFF_TYPE,
  decodeBootstrapFrame,
  isBootstrapFrame,
} from './bootstrapFrames';

// ── Fixtures ──

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

const entry = {
  key: 'a',
  value: 'v',
  nodeId: 'dc-a',
  hlc: { wallTime: 1, logical: 0, nodeId: 'dc-a' },
};

const head = { transferId: 't-1', shardId: 'default' };

const request = { ...head, nextChunk: 0, fromLsn: 0 };
const chunk = { ...head, chunkIndex: 0, totalChunks: 1, snapshotLsn: 0, entries: [entry] };
const done = { ...head, highWaterMark: 0 };
const handoff = { ...head, lsn: 0, entry };
const handoffEnd = { ...head, lastLsn: 0 };

type Row = [what: string, body: unknown];

function refuses(type: string, rows: Row[]): void {
  for (const [what, body] of rows) {
    it(`refuses a ${type} frame whose ${what}`, () => {
      expect(decodeBootstrapFrame(type, bytes(body))).toBeNull();
    });
  }
}

// ── The wire names ──

describe('Bootstrap frames — the five type names', () => {
  it('names the five families on the wire, and knows all of them', () => {
    // A renamed constant silently stops routing frames. The symptom is a
    // receiver that waits for a snapshot nobody sends, on both sides healthy.
    expect(BOOTSTRAP_REQUEST_TYPE).toBe('bootstrap_request');
    expect(BOOTSTRAP_CHUNK_TYPE).toBe('bootstrap_chunk');
    expect(BOOTSTRAP_DONE_TYPE).toBe('bootstrap_done');
    expect(HANDOFF_TYPE).toBe('handoff_entry');
    expect(HANDOFF_END_TYPE).toBe('handoff_end');

    expect(BOOTSTRAP_FRAME_TYPES).toEqual([
      'bootstrap_request',
      'bootstrap_chunk',
      'bootstrap_done',
      'handoff_entry',
      'handoff_end',
    ]);
    for (const type of BOOTSTRAP_FRAME_TYPES) expect(isBootstrapFrame(type)).toBe(true);
    expect(isBootstrapFrame('fed_ae_push')).toBe(false);
    expect(isBootstrapFrame(undefined)).toBe(false);
  });
});

// ── The envelope every frame shares ──

describe('Bootstrap frames — payloads and the envelope', () => {
  const notAnObject: Row[] = [
    ['payload is empty', undefined],
    ['payload is not JSON', 'not json at all'],
    ['payload is JSON null', null],
    ['payload is a JSON array', [1, 2, 3]],
    ['payload is a JSON string', 'a string'],
    ['payload is a JSON number', 7],
  ];

  for (const [what, body] of notAnObject) {
    it(`refuses a frame whose ${what}`, () => {
      for (const type of BOOTSTRAP_FRAME_TYPES) {
        expect(decodeBootstrapFrame(type, bytes(body))).toBeNull();
      }
      expect(decodeBootstrapFrame(BOOTSTRAP_CHUNK_TYPE, new Uint8Array())).toBeNull();
    });
  }

  it('refuses a frame with no transfer to attach to, or with no shard', () => {
    // An empty transfer id is not an id: two frames that both carry `""` would
    // be counted against the same transfer by every reader that groups on it.
    for (const transferId of [undefined, '', 7, null]) {
      expect(decodeBootstrapFrame(BOOTSTRAP_REQUEST_TYPE, bytes({ ...request, transferId }))).toBeNull();
    }
    for (const shardId of [undefined, 7, null]) {
      expect(decodeBootstrapFrame(BOOTSTRAP_REQUEST_TYPE, bytes({ ...request, shardId }))).toBeNull();
    }
  });

  it('refuses a type it does not know, even when the body is well formed', () => {
    expect(decodeBootstrapFrame('bootstrap_unknown', bytes(request))).toBeNull();
  });
});

// ── bootstrap_request ──

describe('Bootstrap frames — bootstrap_request', () => {
  refuses(BOOTSTRAP_REQUEST_TYPE, [
    ['nextChunk is negative', { ...request, nextChunk: -1 }],
    ['nextChunk is fractional', { ...request, nextChunk: 0.5 }],
    ['nextChunk is a string', { ...request, nextChunk: '0' }],
    ['nextChunk is absent', { ...request, nextChunk: undefined }],
    ['fromLsn is negative', { ...request, fromLsn: -1 }],
    ['fromLsn is fractional', { ...request, fromLsn: 1.5 }],
    ['fromLsn is a string', { ...request, fromLsn: '0' }],
    ['fromLsn is absent', { ...request, fromLsn: undefined }],
  ]);

  it('reads a request at chunk zero, which is a position and not an absence', () => {
    expect(decodeBootstrapFrame(BOOTSTRAP_REQUEST_TYPE, bytes(request))).toEqual({
      type: BOOTSTRAP_REQUEST_TYPE,
      body: request,
    });
  });
});

// ── bootstrap_chunk ──

describe('Bootstrap frames — bootstrap_chunk', () => {
  refuses(BOOTSTRAP_CHUNK_TYPE, [
    ['chunkIndex is negative', { ...chunk, chunkIndex: -1 }],
    ['chunkIndex is fractional', { ...chunk, chunkIndex: 0.5 }],
    ['chunkIndex is absent', { ...chunk, chunkIndex: undefined }],
    ['totalChunks is zero', { ...chunk, totalChunks: 0 }],
    ['totalChunks is negative', { ...chunk, totalChunks: -2 }],
    ['totalChunks is fractional', { ...chunk, totalChunks: 1.5 }],
    ['totalChunks is absent', { ...chunk, totalChunks: undefined }],
    ['chunkIndex is past the last chunk', { ...chunk, chunkIndex: 1, totalChunks: 1 }],
    ['snapshotLsn is negative', { ...chunk, snapshotLsn: -1 }],
    ['snapshotLsn is fractional', { ...chunk, snapshotLsn: 0.5 }],
    ['entries is not an array', { ...chunk, entries: { 0: entry } }],
    ['entries is absent', { ...chunk, entries: undefined }],
    ['entries holds something unreadable', { ...chunk, entries: [entry, null] }],
    ['entries holds an entry with no clock', { ...chunk, entries: [{ ...entry, hlc: null }] }],
  ]);

  it('reads the last chunk of a one-chunk snapshot', () => {
    // `0 of 1` is the ordinary case, and the boundary a `>=` mutant moves.
    expect(decodeBootstrapFrame(BOOTSTRAP_CHUNK_TYPE, bytes(chunk))).toEqual({
      type: BOOTSTRAP_CHUNK_TYPE,
      body: chunk,
    });
    expect(
      decodeBootstrapFrame(BOOTSTRAP_CHUNK_TYPE, bytes({ ...chunk, chunkIndex: 1, totalChunks: 2 })),
    ).not.toBeNull();
  });
});

// ── bootstrap_done ──

describe('Bootstrap frames — bootstrap_done', () => {
  refuses(BOOTSTRAP_DONE_TYPE, [
    ['highWaterMark is negative', { ...done, highWaterMark: -1 }],
    ['highWaterMark is fractional', { ...done, highWaterMark: 0.5 }],
    ['highWaterMark is a string', { ...done, highWaterMark: '0' }],
    ['highWaterMark is absent', { ...done, highWaterMark: undefined }],
  ]);

  it('reads a completion at position zero', () => {
    expect(decodeBootstrapFrame(BOOTSTRAP_DONE_TYPE, bytes(done))).toEqual({
      type: BOOTSTRAP_DONE_TYPE,
      body: done,
    });
  });
});

// ── handoff_entry ──

describe('Bootstrap frames — handoff_entry', () => {
  refuses(HANDOFF_TYPE, [
    ['lsn is negative', { ...handoff, lsn: -1 }],
    ['lsn is fractional', { ...handoff, lsn: 1.5 }],
    ['lsn is absent', { ...handoff, lsn: undefined }],
    ['entry is absent', { ...handoff, entry: undefined }],
    ['entry is not an object', { ...handoff, entry: 'entry' }],
    ['entry key is not a string', { ...handoff, entry: { ...entry, key: 7 } }],
    ['entry value is not a string', { ...handoff, entry: { ...entry, value: null } }],
    ['entry nodeId is not a string', { ...handoff, entry: { ...entry, nodeId: 7 } }],
    ['entry clock is not an object', { ...handoff, entry: { ...entry, hlc: 'clock' } }],
    [
      'entry clock wallTime is not finite',
      { ...handoff, entry: { ...entry, hlc: { ...entry.hlc, wallTime: Number.NaN } } },
    ],
    ['entry clock logical is not an integer', { ...handoff, entry: { ...entry, hlc: { ...entry.hlc, logical: 0.5 } } }],
    ['entry clock nodeId is not a string', { ...handoff, entry: { ...entry, hlc: { ...entry.hlc, nodeId: 7 } } }],
  ]);

  it('reads one change handed over after the snapshot', () => {
    expect(decodeBootstrapFrame(HANDOFF_TYPE, bytes(handoff))).toEqual({ type: HANDOFF_TYPE, body: handoff });
  });
});

// ── handoff_end ──

describe('Bootstrap frames — handoff_end', () => {
  refuses(HANDOFF_END_TYPE, [
    ['lastLsn is negative', { ...handoffEnd, lastLsn: -1 }],
    ['lastLsn is fractional', { ...handoffEnd, lastLsn: 0.5 }],
    ['lastLsn is absent', { ...handoffEnd, lastLsn: undefined }],
    ['complete is not a boolean', { ...handoffEnd, complete: 'yes' }],
    ['complete is a number', { ...handoffEnd, complete: 1 }],
  ]);

  it('reads an absent `complete` as a finished handoff', () => {
    // A build that predates the field always finished. Reading absence as
    // incomplete makes every older peer trigger a full re-bootstrap on every
    // handoff — a loop that looks like a slow link and reports no error.
    expect(decodeBootstrapFrame(HANDOFF_END_TYPE, bytes(handoffEnd))?.body).toEqual({
      ...handoffEnd,
      complete: true,
    });
    expect(decodeBootstrapFrame(HANDOFF_END_TYPE, bytes({ ...handoffEnd, complete: false }))?.body).toMatchObject({
      complete: false,
    });
    expect(decodeBootstrapFrame(HANDOFF_END_TYPE, bytes({ ...handoffEnd, complete: true }))?.body).toMatchObject({
      complete: true,
    });
  });
});
