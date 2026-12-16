/**
 * The wire form of a replicated audit append.
 *
 * The audit entry's own bytes and its 13-element pre-image stay exactly what
 * `@agentix-e/db-node/audit` has always sealed: no field is added to the entry, and no
 * field is added to the pre-image. Everything this layer needs beyond the entry —
 * the request id, the writer, the idempotency key, the causal parent and the epoch —
 * lives in the command envelope around it, so a trail exported from a cluster verifies
 * byte for byte with `verifyTrail` and with any verifier that already speaks the
 * domain separator `db-node/audit/chain/v1`.
 *
 * The decoder is strict for the same reason the artifact decoder is: an entry that
 * reaches a register must mean one thing on every replica. A payload without the marker
 * belongs to the engine; a marker-bearing payload that cannot be read is consumed and
 * counted as discarded rather than handed down.
 *
 * @module audit/AuditCommand
 */

import type { AuditEntry } from '@agentix-e/db-node/core/types';

/** Marks an entry as an audit command rather than an engine command. */
export const AUDIT_MARKER = '__dbAudit';

/** Envelope version. Bumped only for a layout change that older readers cannot parse. */
export const AUDIT_VERSION = 1;

/** The entry type an audit append is proposed with. */
export const AUDIT_ENTRY_TYPE = 'cluster-audit';

/** An entry before it has a position in its writer's chain. */
export type AuditEntryDraft = Omit<AuditEntry, 'chain'>;

/** One audit append, as it is written to the log. */
export interface AuditCommand {
  /** Request id this member is waiting on. */
  readonly id: string;
  readonly op: 'append';
  /** The chain this entry belongs to (`platform`, `tenant/<id>`, ...). */
  readonly writer: string;
  /** A retry with the same key and the same draft is the same event. */
  readonly idempotencyKey: string;
  /** The chain hash of an earlier committed entry, or `null` for a fresh root. */
  readonly causalParentHash: string | null;
  /** Leadership epoch; a command below the register's watermark is stale. */
  readonly epoch: number;
  /** The entry fields, without a chain link: the register seals it at apply. */
  readonly entry: AuditEntryDraft;
}

/** Why an entry that carries the marker was not an audit command after all. */
export type AuditDecodeFailure = 'marker' | 'version' | 'shape';

const RESULTS: ReadonlySet<string> = new Set(['success', 'failure', 'denied']);
const SEVERITIES: ReadonlySet<string> = new Set(['info', 'warning', 'error', 'critical']);
const HEX_DIGEST = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isDraft(value: unknown): value is AuditEntryDraft {
  if (!isRecord(value)) return false;
  if (value['chain'] !== undefined) return false;
  for (const field of ['id', 'timestamp', 'operation', 'actor', 'resource'] as const) {
    if (!isNonEmptyString(value[field])) return false;
  }
  if (!RESULTS.has(value['result'] as string)) return false;
  if (!SEVERITIES.has(value['severity'] as string)) return false;
  if (value['details'] !== undefined && !isRecord(value['details'])) return false;
  if (value['traceId'] !== undefined && typeof value['traceId'] !== 'string') return false;
  return true;
}

/** The entry payload for an audit command. */
export function encodeAudit(command: AuditCommand): string {
  return JSON.stringify({
    [AUDIT_MARKER]: AUDIT_VERSION,
    id: command.id,
    op: command.op,
    writer: command.writer,
    idempotencyKey: command.idempotencyKey,
    causalParentHash: command.causalParentHash,
    epoch: command.epoch,
    entry: command.entry,
  });
}

/**
 * The command envelope inside a proposed entry, for a host whose apply handler is handed
 * the payload consensus proposed rather than an `ApplyEntry`.
 */
export function auditPayload(proposed: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(proposed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed['command'] !== AUDIT_ENTRY_TYPE && parsed['type'] !== AUDIT_ENTRY_TYPE) return null;
  return typeof parsed['data'] === 'string' ? parsed['data'] : null;
}

/**
 * Read an audit command back, or say why the entry is not one.
 *
 * A payload with no marker belongs to the engine. A payload with the marker but an
 * unreadable shape is consumed and counted as discarded rather than handed to the engine.
 */
export function decodeAudit(data: string): AuditCommand | AuditDecodeFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return 'marker';
  }
  if (!isRecord(parsed)) return 'marker';
  const marker = parsed[AUDIT_MARKER];
  if (marker === undefined) return 'marker';
  if (marker !== AUDIT_VERSION) return 'version';
  const { id, op, writer, idempotencyKey, causalParentHash, epoch, entry } = parsed;
  if (!isNonEmptyString(id) || op !== 'append') return 'shape';
  if (!isNonEmptyString(writer) || !isNonEmptyString(idempotencyKey)) return 'shape';
  if (causalParentHash !== null && (typeof causalParentHash !== 'string' || !HEX_DIGEST.test(causalParentHash))) {
    return 'shape';
  }
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) return 'shape';
  if (!isDraft(entry)) return 'shape';
  return {
    id,
    op,
    writer,
    idempotencyKey,
    causalParentHash,
    epoch,
    entry: entry as AuditEntryDraft,
  };
}
