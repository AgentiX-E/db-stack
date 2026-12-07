/**
 * antientropyFrames — the two frames of the reconciliation protocol, and the
 * rules for reading one.
 *
 * Why these exist
 * ---------------
 * `AntiEntropy` used to be constructed with a data provider and, in every
 * product path, compared the local dataset with the local dataset: its "remote"
 * Merkle root was whatever the caller passed in, and no product caller passed
 * anything. A component that measures one node against itself reports perfect
 * agreement in a partition, which is the one situation it exists to notice.
 *
 * The only way to compare two nodes is to ask one of them. These frames are that
 * question and its answer, carried over the same `FederationTransport` — and
 * therefore the same TLS peer identity, the same epoch stamp and the same
 * reachability model — as the replication frames they are about.
 *
 * The protocol, in three frames
 * -----------------------------
 *   1. `ae_summary` (kind `request`) — "here is my digest; what does yours look
 *      like?" Both digests are cut from the key space, so the reply is a
 *      comparison and not a coincidence.
 *   2. `ae_summary` (kind `reply`) — the peer's digest plus the buckets it wants
 *      pushed. One round trip settles both directions: the requester learns what
 *      to send, and the replier says what it needs.
 *   3. `ae_push` — the entries of one bucket. Sent by both sides, in parallel,
 *      with no acknowledgement: a push that is lost shows up as the same
 *      divergence on the next sweep, which is the cheapest possible detector.
 *
 * Why the reply carries `want` instead of a second request
 * -------------------------------------------------------
 * A second request would make a sweep four frames and leave a window in which
 * both sides are waiting for the other. The replier can compute its own want from
 * the requester's digest alone — it has both digests in hand at the instant it
 * answers — so the extra frame buys nothing.
 */

import type { TransportMessage } from '../interfaces/transport/TransportMessage';
import type { IHLCTimestamp } from '../interfaces/hlc/IHLCTimestamp';
import type { DatasetDigest } from '../interfaces/replication/IAntiEntropy';
import type { DataEntry } from '../replication/AntiEntropy';

/** The `TransportMessage.type` of a digest request or its answer. */
export const AE_SUMMARY_TYPE = 'fed_ae_summary';

/** The `TransportMessage.type` of a bucket being handed over. */
export const AE_PUSH_TYPE = 'fed_ae_push';

/**
 * The `TransportMessage.type` of a bucket being *asked for*.
 *
 * A push is the reconciliation direction the protocol always had: the side that
 * holds more hands the difference over. It cannot answer the other question —
 * "what does that side hold that I do not?" — because a digest carries hashes,
 * not values. An audit that can only push can name the bucket two data centres
 * disagree about, and stops exactly where an operator needs it to continue: at
 * the key. This frame is the read half.
 *
 * It is deliberately an audit primitive rather than a repair one. Repair keeps
 * flowing through `ae_push`, which is unacknowledged and idempotent; a fetch is
 * a bounded read with a cursor, because an auditor needs the entries it named
 * and nothing else.
 */
export const AE_FETCH_TYPE = 'fed_ae_fetch';

/** "Here is my digest — what does yours look like?" */
export interface SummaryRequestBody {
  kind: 'request';
  shardId: string;
  digest: DatasetDigest;
}

/** The peer's digest, plus the buckets it cannot fill for itself. */
export interface SummaryReplyBody {
  kind: 'reply';
  shardId: string;
  digest: DatasetDigest;
  want: string[];
}

/**
 * "What is your root right now?" — a digest request with no dataset attached.
 *
 * The ordinary summary carries the requester's digest, and the replier answers it
 * by *pushing* every bucket that differs. That is what reconciliation wants and
 * exactly what an auditor does not: a control-plane read that asked with an empty
 * digest would make both data centres push their entire store into the auditor,
 * which is a mutation disguised as a query. A probe is the read-only half — the
 * answer is the peer's digest and nothing else is sent in either direction.
 */
export interface SummaryProbeBody {
  kind: 'probe';
  shardId: string;
}

/** The answer to a probe: one digest, no push and no `want`. */
export interface SummaryProbeReplyBody {
  kind: 'probe-reply';
  shardId: string;
  digest: DatasetDigest;
}

export type SummaryBody = SummaryRequestBody | SummaryReplyBody | SummaryProbeBody | SummaryProbeReplyBody;

/** Entries of one bucket, in key order. */
export interface PushBody {
  shardId: string;
  prefix: string;
  entries: DataEntry[];
  /**
   * True when this bucket did not fit in one frame.
   *
   * The receiver has no cursor to resume from, deliberately: a push is
   * idempotent, so "the rest is coming" only has to be visible in a status page.
   * A resume protocol here would need its own expiry and its own failure modes to
   * save bandwidth that the next sweep spends anyway.
   */
  more: boolean;
}

/** True when this frame type belongs to the reconciliation protocol. */
export function isAntiEntropyFrame(type: string | undefined): boolean {
  return type === AE_SUMMARY_TYPE || type === AE_PUSH_TYPE || type === AE_FETCH_TYPE;
}

/**
 * "Give me the entries of one bucket, from this key onwards."
 *
 * `afterKey` is a cursor rather than a page number, and `null` means "from the
 * beginning". Keys are unique and ordered, so a cursor is the only resume point
 * that survives a concurrent write: a page index would shift under an insert and
 * silently skip the entry that shifted into the page already read.
 */
export interface FetchRequestBody {
  kind: 'request';
  shardId: string;
  prefix: string;
  afterKey: string | null;
  /** How many entries the requester will accept in one answer. */
  limit: number;
}

/** One page of a bucket, with the cursor that continues it. */
export interface FetchReplyBody {
  kind: 'reply';
  shardId: string;
  prefix: string;
  entries: DataEntry[];
  /** Whether entries remain after `nextAfterKey`. */
  more: boolean;
  /** The last key of this page, or `null` when the page is empty. */
  nextAfterKey: string | null;
}

export type FetchBody = FetchRequestBody | FetchReplyBody;

/**
 * Build a digest request.
 *
 * `messageId` is supplied by the caller rather than generated here, because the
 * *peer* matches its reply to it: an id invented inside this function would be
 * unreachable to the caller that is waiting for the answer.
 */
export function buildSummaryRequest(
  messageId: string,
  fromNodeId: string,
  toNodeId: string,
  body: SummaryRequestBody,
  timestamp: IHLCTimestamp,
): TransportMessage {
  return {
    messageId,
    sourcePeerId: fromNodeId,
    targetPeerId: toNodeId,
    payload: new TextEncoder().encode(JSON.stringify(body)),
    timestamp,
    createdAt: Date.now(),
    type: AE_SUMMARY_TYPE,
  };
}

/** Build a probe: a digest request that carries no dataset. */
export function buildProbeRequest(
  messageId: string,
  fromNodeId: string,
  toNodeId: string,
  body: SummaryProbeBody,
  timestamp: IHLCTimestamp,
): TransportMessage {
  return {
    messageId,
    sourcePeerId: fromNodeId,
    targetPeerId: toNodeId,
    payload: new TextEncoder().encode(JSON.stringify(body)),
    timestamp,
    createdAt: Date.now(),
    type: AE_SUMMARY_TYPE,
  };
}

/** Build the answer to a digest request or a probe. */
export function buildSummaryReply(
  inReplyTo: TransportMessage,
  fromNodeId: string,
  body: SummaryReplyBody | SummaryProbeReplyBody,
  timestamp: IHLCTimestamp,
): TransportMessage {
  return {
    messageId: inReplyTo.messageId,
    sourcePeerId: fromNodeId,
    targetPeerId: inReplyTo.sourcePeerId,
    payload: new TextEncoder().encode(JSON.stringify(body)),
    timestamp,
    createdAt: Date.now(),
    type: AE_SUMMARY_TYPE,
  };
}

/** Build one bucket handover. `messageId` is fresh: a push is not an answer. */
export function buildPushFrame(
  messageId: string,
  fromNodeId: string,
  toNodeId: string,
  body: PushBody,
  timestamp: IHLCTimestamp,
): TransportMessage {
  return {
    messageId,
    sourcePeerId: fromNodeId,
    targetPeerId: toNodeId,
    payload: new TextEncoder().encode(JSON.stringify(body)),
    timestamp,
    createdAt: Date.now(),
    type: AE_PUSH_TYPE,
  };
}

/**
 * Build a fetch request.
 *
 * `messageId` is the caller's, for the same reason the digest request's is: the
 * reply is matched to the wait by that id, and an id invented here would be
 * unreachable to the caller doing the waiting.
 */
export function buildFetchRequest(
  messageId: string,
  fromNodeId: string,
  toNodeId: string,
  body: FetchRequestBody,
  timestamp: IHLCTimestamp,
): TransportMessage {
  return {
    messageId,
    sourcePeerId: fromNodeId,
    targetPeerId: toNodeId,
    payload: new TextEncoder().encode(JSON.stringify(body)),
    timestamp,
    createdAt: Date.now(),
    type: AE_FETCH_TYPE,
  };
}

/** Build the answer to a fetch request. */
export function buildFetchReply(
  inReplyTo: TransportMessage,
  fromNodeId: string,
  body: FetchReplyBody,
  timestamp: IHLCTimestamp,
): TransportMessage {
  return {
    messageId: inReplyTo.messageId,
    sourcePeerId: fromNodeId,
    targetPeerId: inReplyTo.sourcePeerId,
    payload: new TextEncoder().encode(JSON.stringify(body)),
    timestamp,
    createdAt: Date.now(),
    type: AE_FETCH_TYPE,
  };
}

/**
 * Read a fetch body.
 *
 * The cursor is validated against the page it came with: `more: true` without a
 * `nextAfterKey` would leave the caller with no way to continue and no way to
 * stop, and `nextAfterKey` that is not the last key of the page would skip every
 * key between them. Both are refused here rather than discovered as a missing
 * key in a divergence report.
 */
export function decodeFetch(payload: Uint8Array): FetchBody | null {
  const parsed = parseObject(payload);
  if (!parsed) return null;
  const kind = parsed.kind;
  if (kind !== 'request' && kind !== 'reply') return null;
  if (typeof parsed.shardId !== 'string' || typeof parsed.prefix !== 'string') return null;

  if (kind === 'request') {
    const afterKey = parsed.afterKey;
    if (afterKey !== null && typeof afterKey !== 'string') return null;
    const limit = parsed.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) return null;
    return { kind, shardId: parsed.shardId, prefix: parsed.prefix, afterKey, limit };
  }

  if (!Array.isArray(parsed.entries)) return null;
  const entries: DataEntry[] = [];
  for (const raw of parsed.entries) {
    const entry = decodeEntry(raw);
    if (!entry) return null;
    entries.push(entry);
  }
  // Keys arrive in order and the cursor is the last of them; a page that says
  // otherwise is refused rather than trusted to be sorted by the caller.
  for (let i = 1; i < entries.length; i += 1) {
    if (entries[i - 1]!.key >= entries[i]!.key) return null;
  }
  const more = parsed.more === true;
  const last = entries.length > 0 ? entries[entries.length - 1]!.key : null;
  const nextAfterKey = parsed.nextAfterKey;
  if (nextAfterKey !== null && typeof nextAfterKey !== 'string') return null;
  if (more && nextAfterKey !== last) return null;
  if (!more && nextAfterKey !== null) return null;

  return { kind, shardId: parsed.shardId, prefix: parsed.prefix, entries, more, nextAfterKey };
}

/**
 * Read a summary body.
 *
 * Strict on the digest, because a digest that is accepted while missing a field
 * is worse than one that is rejected: `leaves: []` parses fine and means "I hold
 * nothing", which would have this node push its entire dataset to a peer that
 * simply could not encode its answer. The depth is checked against the leaves
 * actually present for the same reason — a reply built at a different depth is
 * not comparable, and comparing across depths would report agreement on buckets
 * that never lined up.
 */
export function decodeSummary(payload: Uint8Array): SummaryBody | null {
  const parsed = parseObject(payload);
  if (!parsed) return null;

  const kind = parsed.kind;
  if (kind !== 'request' && kind !== 'reply' && kind !== 'probe' && kind !== 'probe-reply') return null;
  if (typeof parsed.shardId !== 'string') return null;

  if (kind === 'probe') return { kind, shardId: parsed.shardId };

  const digest = decodeDigest(parsed.digest);
  if (!digest) return null;

  if (kind === 'probe-reply') return { kind, shardId: parsed.shardId, digest };
  if (kind === 'request') return { kind, shardId: parsed.shardId, digest };

  const want = parsed.want;
  if (!Array.isArray(want) || want.some((prefix) => typeof prefix !== 'string')) return null;
  return { kind, shardId: parsed.shardId, digest, want: want as string[] };
}

/** Read a push body. Entries that cannot be read are dropped, not invented. */
export function decodePush(payload: Uint8Array): PushBody | null {
  const parsed = parseObject(payload);
  if (!parsed) return null;
  if (typeof parsed.shardId !== 'string' || typeof parsed.prefix !== 'string') return null;
  if (!Array.isArray(parsed.entries)) return null;

  const entries: DataEntry[] = [];
  for (const raw of parsed.entries) {
    const entry = decodeEntry(raw);
    if (!entry) return null;
    entries.push(entry);
  }

  return { shardId: parsed.shardId, prefix: parsed.prefix, entries, more: parsed.more === true };
}

// ── Field readers ──

function parseObject(payload: Uint8Array): Record<string, unknown> | null {
  if (payload.byteLength === 0) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function decodeDigest(raw: unknown): DatasetDigest | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  if (typeof input.shardId !== 'string') return null;
  if (typeof input.root !== 'string') return null;
  if (typeof input.total !== 'number' || !Number.isFinite(input.total)) return null;
  if (typeof input.depth !== 'number' || !Number.isInteger(input.depth) || input.depth < 1) return null;
  if (!Array.isArray(input.leaves)) return null;
  // A complete tree has exactly 2 ** depth leaves — AntiEntropy.ts emits one
  // for every bucket, empty ones included. Fewer leaves (notably `[]`) means a
  // peer that could not encode its answer, which must not be read as "I hold
  // nothing" and trigger a full push; the depth is checked against the leaves
  // actually present here, not just each prefix's length below.
  if (input.leaves.length !== 2 ** input.depth) return null;

  const leaves: DatasetDigest['leaves'] = [];
  for (const rawLeaf of input.leaves) {
    if (rawLeaf === null || typeof rawLeaf !== 'object') return null;
    const leaf = rawLeaf as Record<string, unknown>;
    if (typeof leaf.prefix !== 'string' || typeof leaf.hash !== 'string') return null;
    if (typeof leaf.count !== 'number' || !Number.isInteger(leaf.count) || leaf.count < 0) return null;
    // The prefix is the only field that makes two digests comparable; one that is
    // the wrong length is a digest this node cannot line up with its own.
    if (leaf.prefix.length !== input.depth) return null;
    leaves.push({ prefix: leaf.prefix, hash: leaf.hash, count: leaf.count });
  }

  return {
    shardId: input.shardId,
    depth: input.depth,
    root: input.root,
    total: input.total,
    leaves,
  };
}

function decodeEntry(raw: unknown): DataEntry | null {
  if (raw === null || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.key !== 'string' || typeof entry.value !== 'string') return null;
  if (typeof entry.nodeId !== 'string') return null;
  const hlc = entry.hlc;
  if (hlc === null || typeof hlc !== 'object') return null;
  const clock = hlc as Record<string, unknown>;
  if (typeof clock.wallTime !== 'number' || !Number.isFinite(clock.wallTime)) return null;
  if (typeof clock.logical !== 'number' || !Number.isInteger(clock.logical)) return null;
  if (typeof clock.nodeId !== 'string') return null;
  return {
    key: entry.key,
    value: entry.value,
    hlc: { wallTime: clock.wallTime, logical: clock.logical, nodeId: clock.nodeId },
    nodeId: entry.nodeId,
  };
}
