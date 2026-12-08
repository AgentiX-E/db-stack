/**
 * AntiEntropy frames — every refusal a decoder makes, one row at a time.
 *
 * IT-221. The codec sat at 89.40 % with 37 survivors, and every one of them was
 * the same shape: `if (typeof parsed.x !== 'string') return null` mutated to
 * `if (false)`. A decoder is mostly refusals, and a suite that only decodes
 * frames this build produced never asks a single one of them.
 *
 * That matters more here than in most files. These bytes come off a wire from a
 * peer that may be older, newer, or wrong, and the refusal is what keeps a
 * malformed frame from becoming a divergence report — or worse, an `undefined`
 * that is written into the store as a value. A decoder that accepts a digest
 * with no `root` does not fail loudly; it compares against `undefined` and
 * reports every bucket as different, for ever.
 *
 * The rows are written as **one field broken per row**, with the field named in
 * the title, because a frame that is broken in two places proves only that the
 * decoder refuses something.
 */

import { describe, expect, it } from 'vitest';
import {
  AE_FETCH_TYPE,
  AE_PUSH_TYPE,
  AE_SUMMARY_TYPE,
  decodeFetch,
  decodePush,
  decodeSummary,
  isAntiEntropyFrame,
} from './antientropyFrames';

// ── Fixtures ──

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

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

const fetchRequest = { kind: 'request', shardId: 'default', prefix: '0', afterKey: null, limit: 10 };
const fetchReply = {
  kind: 'reply',
  shardId: 'default',
  prefix: '0',
  entries: [entry],
  more: false,
  nextAfterKey: null,
};
const summaryRequest = { kind: 'request', shardId: 'default', digest };
const summaryReply = { kind: 'reply', shardId: 'default', digest, want: ['0'] };
const probe = { kind: 'probe', shardId: 'default' };
const probeReply = { kind: 'probe-reply', shardId: 'default', digest };
const push = { shardId: 'default', prefix: '0', entries: [entry], more: false };

/** A row: the body, and the field whose absence or wrong type it encodes. */
type Row = [what: string, body: unknown];

function refuses(decoder: (payload: Uint8Array) => unknown, rows: Row[]): void {
  for (const [what, body] of rows) {
    it(`refuses a frame whose ${what}`, () => {
      expect(decoder(bytes(body))).toBeNull();
    });
  }
}

// ── The wire names ──

describe('AntiEntropy frames — the three type names', () => {
  it('names the three families on the wire, and knows all of them', () => {
    // These strings are a promise to every other build of this protocol, not an
    // internal label: a renamed constant silently stops routing frames, and the
    // symptom is a peer that reconciles nothing while both sides log success.
    expect(AE_SUMMARY_TYPE).toBe('fed_ae_summary');
    expect(AE_PUSH_TYPE).toBe('fed_ae_push');
    expect(AE_FETCH_TYPE).toBe('fed_ae_fetch');

    expect(isAntiEntropyFrame(AE_SUMMARY_TYPE)).toBe(true);
    expect(isAntiEntropyFrame(AE_PUSH_TYPE)).toBe(true);
    expect(isAntiEntropyFrame(AE_FETCH_TYPE)).toBe(true);
    expect(isAntiEntropyFrame('fed_heartbeat')).toBe(false);
    expect(isAntiEntropyFrame(undefined)).toBe(false);
  });
});

// ── parseObject, through every decoder ──

describe('AntiEntropy frames — payloads that are not an object', () => {
  const notAnObject: Row[] = [
    ['payload is empty', undefined],
    ['payload is not JSON at all', '{ this is not json'],
    ['payload is JSON null', null],
    ['payload is a JSON array', [1, 2, 3]],
    ['payload is a JSON string', 'a string'],
    ['payload is a JSON number', 7],
  ];

  describe('decodeFetch', () => {
    refuses(decodeFetch, notAnObject);
  });

  describe('decodeSummary', () => {
    refuses(decodeSummary, notAnObject);
  });

  describe('decodePush', () => {
    refuses(decodePush, notAnObject);
  });

  it('reads an empty payload as nothing rather than as an empty frame', () => {
    // A zero-length payload is a frame whose body was lost, not a frame that
    // says "I hold nothing". `JSON.parse('')` throws, so the two agree by
    // accident today; the guard is what keeps them agreeing.
    expect(decodeFetch(new Uint8Array())).toBeNull();
    expect(decodePush(new Uint8Array())).toBeNull();
    expect(decodeSummary(new Uint8Array())).toBeNull();
  });
});

// ── decodeFetch ──

describe('AntiEntropy frames — decodeFetch refusals', () => {
  refuses(decodeFetch, [
    ['kind is neither request nor reply', { ...fetchRequest, kind: 'summary' }],
    ['kind is absent', { ...fetchRequest, kind: undefined }],
    ['shardId is not a string', { ...fetchRequest, shardId: 7 }],
    ['shardId is absent', { ...fetchRequest, shardId: undefined }],
    ['prefix is not a string', { ...fetchRequest, prefix: null }],
    ['prefix is absent', { ...fetchRequest, prefix: undefined }],
  ]);

  it('refuses a request whose cursor is neither null nor a string', () => {
    // `afterKey: 0` would be read as a key and compared with `>` against real
    // strings, which narrows the page to nothing without saying so.
    expect(decodeFetch(bytes({ ...fetchRequest, afterKey: 0 }))).toBeNull();
    expect(decodeFetch(bytes({ ...fetchRequest, afterKey: {} }))).toBeNull();
    expect(decodeFetch(bytes({ ...fetchRequest, afterKey: 'k' }))).not.toBeNull();
  });

  it('refuses a request whose page limit is not a positive integer', () => {
    for (const limit of [0, -1, 1.5, '10', null, undefined, Number.NaN]) {
      expect(decodeFetch(bytes({ ...fetchRequest, limit })), `limit ${String(limit)}`).toBeNull();
    }
    expect(decodeFetch(bytes({ ...fetchRequest, limit: 1 }))).not.toBeNull();
  });

  refuses(decodeFetch, [
    ['reply has no entries array', { ...fetchReply, entries: undefined }],
    ['reply entries is an object', { ...fetchReply, entries: { 0: entry } }],
  ]);

  it('refuses a reply whose entries cannot all be read', () => {
    // The whole page is refused, not the bad entry dropped: a page that quietly
    // loses one entry looks like a bucket whose keys are not the ones the digest
    // hashed, and the divergence it reports is invented.
    for (const broken of [null, 'a string', 7, { ...entry, key: 7 }, { ...entry, hlc: null }]) {
      expect(decodeFetch(bytes({ ...fetchReply, entries: [entry, broken] }))).toBeNull();
    }
  });

  it('refuses a reply whose keys are out of order, or repeated', () => {
    const second = { ...entry, key: 'b' };
    expect(decodeFetch(bytes({ ...fetchReply, entries: [second, entry] }))).toBeNull();
    expect(decodeFetch(bytes({ ...fetchReply, entries: [entry, entry] }))).toBeNull();
    expect(decodeFetch(bytes({ ...fetchReply, entries: [entry, second] })), 'in order').not.toBeNull();
  });

  it('refuses a cursor that is neither a string nor null', () => {
    expect(decodeFetch(bytes({ ...fetchReply, nextAfterKey: 7 }))).toBeNull();
    expect(decodeFetch(bytes({ ...fetchReply, nextAfterKey: undefined }))).toBeNull();
  });

  it('refuses a page that says "more" without naming the last key it sent', () => {
    // The reader would have no way to continue and no way to stop: the next
    // request goes out with the same cursor and the same page comes back.
    expect(decodeFetch(bytes({ ...fetchReply, more: true, nextAfterKey: null }))).toBeNull();
    expect(decodeFetch(bytes({ ...fetchReply, more: true, nextAfterKey: 'a' }))).not.toBeNull();
    // And the mirror: a last page that still carries a cursor skips nothing but
    // claims a page follows it.
    expect(decodeFetch(bytes({ ...fetchReply, more: false, nextAfterKey: 'a' }))).toBeNull();
  });

  it('reads the two kinds it accepts, field by field', () => {
    expect(decodeFetch(bytes(fetchRequest))).toEqual(fetchRequest);
    expect(decodeFetch(bytes(fetchReply))).toEqual(fetchReply);
  });
});

// ── decodeSummary ──

describe('AntiEntropy frames — decodeSummary refusals', () => {
  refuses(decodeSummary, [
    ['kind is not one of the four', { ...summaryRequest, kind: 'push' }],
    ['kind is absent', { ...summaryRequest, kind: undefined }],
    ['shardId is not a string', { ...summaryRequest, shardId: null }],
  ]);

  refuses(decodeSummary, [
    ['digest is absent', { ...summaryRequest, digest: undefined }],
    ['digest is not an object', { ...summaryRequest, digest: 'digest' }],
    ['digest is an array', { ...summaryRequest, digest: [digest] }],
    ['digest has no shardId', { ...summaryRequest, digest: { ...digest, shardId: undefined } }],
    ['digest has no root', { ...summaryRequest, digest: { ...digest, root: 7 } }],
    ['digest total is not a number', { ...summaryRequest, digest: { ...digest, total: '1' } }],
    ['digest total is not finite', { ...summaryRequest, digest: { ...digest, total: Number.POSITIVE_INFINITY } }],
    ['digest depth is not an integer', { ...summaryRequest, digest: { ...digest, depth: 1.5 } }],
    ['digest depth is zero', { ...summaryRequest, digest: { ...digest, depth: 0 } }],
    ['digest leaves is not an array', { ...summaryRequest, digest: { ...digest, leaves: undefined } }],
    ['digest has fewer leaves than its depth promises', { ...summaryRequest, digest: { ...digest, depth: 2 } }],
    [
      'digest has more leaves than its depth promises',
      { ...summaryRequest, digest: { ...digest, leaves: [...digest.leaves, { prefix: '2', hash: 'h', count: 0 }] } },
    ],
    ['digest leaf is not an object', { ...summaryRequest, digest: { ...digest, leaves: [null, digest.leaves[1]] } }],
    [
      'digest leaf has no prefix',
      { ...summaryRequest, digest: { ...digest, leaves: [{ hash: 'h', count: 0 }, digest.leaves[1]] } },
    ],
    [
      'digest leaf has no hash',
      { ...summaryRequest, digest: { ...digest, leaves: [{ prefix: '0', count: 0 }, digest.leaves[1]] } },
    ],
    [
      'digest leaf count is not an integer',
      { ...summaryRequest, digest: { ...digest, leaves: [{ prefix: '0', hash: 'h', count: 0.5 }, digest.leaves[1]] } },
    ],
    [
      'digest leaf count is negative',
      { ...summaryRequest, digest: { ...digest, leaves: [{ prefix: '0', hash: 'h', count: -1 }, digest.leaves[1]] } },
    ],
    [
      'digest leaf prefix is the wrong length for the depth',
      { ...summaryRequest, digest: { ...digest, leaves: [{ prefix: '00', hash: 'h', count: 0 }, digest.leaves[1]] } },
    ],
  ]);

  it('refuses a reply whose want list is not a list of prefixes', () => {
    expect(decodeSummary(bytes({ ...summaryReply, want: '0' }))).toBeNull();
    expect(decodeSummary(bytes({ ...summaryReply, want: undefined }))).toBeNull();
    expect(decodeSummary(bytes({ ...summaryReply, want: ['0', 1] }))).toBeNull();
    expect(decodeSummary(bytes({ ...summaryReply, want: [] }))).toEqual({ ...summaryReply, want: [] });
  });

  it('reads the four kinds it accepts', () => {
    expect(decodeSummary(bytes(summaryRequest))).toEqual(summaryRequest);
    expect(decodeSummary(bytes(summaryReply))).toEqual(summaryReply);
    expect(decodeSummary(bytes(probe))).toEqual(probe);
    expect(decodeSummary(bytes(probeReply))).toEqual(probeReply);
  });

  it('reads a probe without a digest, because a probe is the question', () => {
    // The probe asks "what do you hold"; a probe that carried a digest would be
    // a summary, and the peer answers it by pushing.
    expect(decodeSummary(bytes({ kind: 'probe', shardId: 'default' }))).toEqual(probe);
    expect(decodeSummary(bytes({ kind: 'probe-reply', shardId: 'default' }))).toBeNull();
  });
});

// ── decodePush ──

describe('AntiEntropy frames — decodePush refusals', () => {
  refuses(decodePush, [
    ['shardId is not a string', { ...push, shardId: 7 }],
    ['shardId is absent', { ...push, shardId: undefined }],
    ['prefix is not a string', { ...push, prefix: null }],
    ['prefix is absent', { ...push, prefix: undefined }],
    ['entries is not an array', { ...push, entries: undefined }],
    ['entries is not an array of entries', { ...push, entries: { a: entry } }],
  ]);

  it('refuses a push whose entries cannot all be read', () => {
    for (const broken of [null, 7, { ...entry, value: 7 }, { ...entry, nodeId: 7 }]) {
      expect(decodePush(bytes({ ...push, entries: [entry, broken] }))).toBeNull();
    }
  });

  it('reads a push, and reads `more` as exactly true', () => {
    expect(decodePush(bytes(push))).toEqual(push);
    // `more` is a boolean promise, not a truthy one: `more: 'yes'` on a frame
    // from a build that serialised it wrongly must read as "no more", which is
    // the answer that ends the transfer rather than extending it.
    expect(decodePush(bytes({ ...push, more: 'yes' }))?.more).toBe(false);
    expect(decodePush(bytes({ ...push, more: true }))?.more).toBe(true);
  });
});

// ── Entries ──

describe('AntiEntropy frames — an entry is four fields and a clock', () => {
  const entryRows: Row[] = [
    ['entry is not an object', { ...push, entries: ['a'] }],
    ['entry key is not a string', { ...push, entries: [{ ...entry, key: 7 }] }],
    ['entry value is not a string', { ...push, entries: [{ ...entry, value: null }] }],
    ['entry nodeId is not a string', { ...push, entries: [{ ...entry, nodeId: null }] }],
    ['entry has no clock', { ...push, entries: [{ ...entry, hlc: undefined }] }],
    ['entry clock is not an object', { ...push, entries: [{ ...entry, hlc: 'hlc' }] }],
    [
      'entry clock wallTime is not a number',
      { ...push, entries: [{ ...entry, hlc: { ...entry.hlc, wallTime: '1' } }] },
    ],
    [
      'entry clock wallTime is not finite',
      { ...push, entries: [{ ...entry, hlc: { ...entry.hlc, wallTime: Number.NaN } }] },
    ],
    [
      'entry clock logical is not an integer',
      { ...push, entries: [{ ...entry, hlc: { ...entry.hlc, logical: 0.5 } }] },
    ],
    ['entry clock nodeId is not a string', { ...push, entries: [{ ...entry, hlc: { ...entry.hlc, nodeId: 7 } }] }],
  ];

  refuses(decodePush, entryRows);
});
