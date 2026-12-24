/**
 * The carried record: one cluster-ordered audit envelope or content-addressed
 * artifact, stamped with the home datacenter and epoch that produced it.
 *
 * The federation outbox is a byte queue. What has to travel through it for a
 * cross-datacenter audit and artifact mirror is a small, self-describing frame:
 * which home produced it, under which epoch, and which cluster object the
 * payload is. Putting the stamp on every record is what lets the receiver fence
 * a stale home out without trusting the channel it arrived on.
 *
 * The codec is strict on purpose. A record that cannot name its home, epoch or
 * payload is refused by name instead of being guessed at, because a guessed
 * epoch is a fence that does not hold.
 *
 * @module carriage/CarriedRecord
 */

import type { AuditEnvelope } from '@agentix-e/db-cluster';

/** Marker property that identifies a carriage wire body. */
export const CARRIAGE_MARKER = '__dbCarriage';

/** Current wire layout version. */
export const CARRIAGE_VERSION = 1;

/** The `OutboxEntry.type` and `TransportMessage.type` carriage frames carry. */
export const CARRIAGE_ENTRY_TYPE = 'cluster-carriage';

/** A carried content-addressed artifact: canonical base64 bytes and their digest. */
export interface CarriedArtifact {
  readonly digest: string;
  readonly sizeBytes: number;
  /** Canonical base64. Non-canonical encodings are refused at the wire boundary. */
  readonly content: string;
}

/** What a carriage payload is: a committed audit envelope or an artifact record. */
export type CarriedPayload =
  | { readonly kind: 'audit'; readonly envelope: AuditEnvelope }
  | { readonly kind: 'artifact'; readonly artifact: CarriedArtifact };

/** One record on the wire: the payload plus the home epoch that produced it. */
export type CarriedRecord = CarriedPayload & {
  readonly home: string;
  readonly epoch: number;
};

/** Why a carriage body could not be decoded. */
export type CarriageWireReason = 'marker' | 'version' | 'shape';

/** The wire refusal code. */
export const CARRIAGE_WIRE = 'E_CARRIAGE_WIRE';

/** A carriage body that does not say what the contract says. */
export class CarriageWireError extends Error {
  readonly code = CARRIAGE_WIRE;

  constructor(
    readonly reason: CarriageWireReason,
    detail: string,
  ) {
    super(`${CARRIAGE_WIRE}: ${reason}: ${detail}`);
    this.name = 'CarriageWireError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function assertEnvelopeShape(value: unknown): asserts value is AuditEnvelope {
  if (!isRecord(value)) throw new CarriageWireError('shape', 'audit envelope is not an object');
  if (!isPositiveInteger(value.lsn)) throw new CarriageWireError('shape', 'audit envelope has no positive integer lsn');
  if (!isNonNegativeInteger(value.epoch)) {
    throw new CarriageWireError('shape', 'audit envelope has no non-negative integer epoch');
  }
  if (typeof value.idempotencyKey !== 'string' || value.idempotencyKey.length === 0) {
    throw new CarriageWireError('shape', 'audit envelope has no idempotency key');
  }
  if (value.causalParentHash !== null && typeof value.causalParentHash !== 'string') {
    throw new CarriageWireError('shape', 'audit envelope causal parent is neither a string nor null');
  }
  if (!isRecord(value.entry) || typeof value.entry.id !== 'string') {
    throw new CarriageWireError('shape', 'audit envelope entry has no id');
  }
}

function readEnvelope(value: unknown): AuditEnvelope {
  assertEnvelopeShape(value);
  return value;
}

function readArtifact(value: unknown): CarriedArtifact {
  if (!isRecord(value)) throw new CarriageWireError('shape', 'artifact record is not an object');
  if (typeof value.digest !== 'string' || !/^[0-9a-f]{64}$/.test(value.digest)) {
    throw new CarriageWireError('shape', 'artifact digest is not a lowercase sha-256 hex string');
  }
  if (!isNonNegativeInteger(value.sizeBytes)) {
    throw new CarriageWireError('shape', 'artifact sizeBytes is not a non-negative integer');
  }
  if (typeof value.content !== 'string') throw new CarriageWireError('shape', 'artifact content is not a string');
  const bytes = Buffer.from(value.content, 'base64');
  if (bytes.toString('base64') !== value.content) {
    throw new CarriageWireError('shape', 'artifact content is not canonical base64');
  }
  return { digest: value.digest, sizeBytes: value.sizeBytes, content: value.content };
}

/** Encode one record into its JSON wire text. */
export function encodeCarriedRecord(record: CarriedRecord): string {
  if (record.kind === 'audit') {
    return JSON.stringify({
      [CARRIAGE_MARKER]: CARRIAGE_VERSION,
      kind: 'audit',
      home: record.home,
      epoch: record.epoch,
      envelope: record.envelope,
    });
  }
  if (record.kind === 'artifact') {
    return JSON.stringify({
      [CARRIAGE_MARKER]: CARRIAGE_VERSION,
      kind: 'artifact',
      home: record.home,
      epoch: record.epoch,
      artifact: record.artifact,
    });
  }
  throw new CarriageWireError('shape', `unknown carriage kind ${JSON.stringify((record as { kind?: unknown }).kind)}`);
}

/** Decode and validate one record, refusing unknown markers, layouts and shapes by name. */
export function decodeCarriedRecord(text: string): CarriedRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CarriageWireError('shape', 'payload is not JSON');
  }
  if (!isRecord(parsed) || !(CARRIAGE_MARKER in parsed)) {
    throw new CarriageWireError('marker', 'payload does not carry the carriage marker');
  }
  const marker = parsed[CARRIAGE_MARKER];
  if (marker !== CARRIAGE_VERSION) {
    throw new CarriageWireError('version', `unsupported carriage layout ${String(marker)}`);
  }
  if (typeof parsed.home !== 'string' || parsed.home.length === 0) {
    throw new CarriageWireError('shape', 'record has no home');
  }
  if (!isNonNegativeInteger(parsed.epoch)) {
    throw new CarriageWireError('shape', 'record has no non-negative integer epoch');
  }
  if (parsed.kind === 'audit') {
    return { kind: 'audit', home: parsed.home, epoch: parsed.epoch, envelope: readEnvelope(parsed.envelope) };
  }
  if (parsed.kind === 'artifact') {
    return { kind: 'artifact', home: parsed.home, epoch: parsed.epoch, artifact: readArtifact(parsed.artifact) };
  }
  throw new CarriageWireError('shape', `unknown carriage kind ${JSON.stringify(parsed.kind)}`);
}
