/**
 * The wire form of a replicated artifact command.
 *
 * A content-addressed artifact becomes an ordinary replicated log entry, so the manifest
 * and the bytes that justify it commit at one position of the log and every replica
 * computes the same registry from the same entries. Bytes travel with the entry because
 * the whole point of this layer is that a node that never held the artifact in memory can
 * answer for it after a failover; a manifest without its bytes is a receipt for nothing.
 *
 * The encoder and decoder are deliberately strict. `Buffer.from(text, 'base64')` accepts
 * strings that are not canonical base64 and drops the characters it does not like, so a
 * decoder that trusted it would accept two encodings of two different byte sequences and
 * call them one digest. The shape check therefore proves the encoding round-trips before
 * a single byte is hashed.
 *
 * @module tiering/ArtifactCommand
 */

/** Marks an entry as an artifact command rather than an engine command. */
export const ARTIFACT_MARKER = '__dbArtifact';

/** Envelope version. Bumped only for a layout change that older readers cannot parse. */
export const ARTIFACT_VERSION = 1;

/**
 * The entry type an artifact command is proposed with.
 *
 * Carried through the outbox so a CDC consumer can skip the entry by reading a field
 * rather than by parsing the payload: an artifact is middleware state, not a row.
 */
export const ARTIFACT_ENTRY_TYPE = 'cluster-artifact';

/** One artifact command, as it is written to the log. */
export interface ArtifactCommand {
  readonly id: string;
  readonly op: 'put';
  readonly digest: string;
  readonly sizeBytes: number;
  /** Canonical base64 of the artifact bytes. */
  readonly content: string;
}

/** The entry payload for an artifact command. */
export function encodeArtifact(command: ArtifactCommand): string {
  return JSON.stringify({
    [ARTIFACT_MARKER]: ARTIFACT_VERSION,
    id: command.id,
    op: command.op,
    digest: command.digest,
    sizeBytes: command.sizeBytes,
    content: command.content,
  });
}

/**
 * The artifact envelope inside a proposed entry, for a host whose apply handler is handed
 * the payload consensus proposed rather than an `ApplyEntry`.
 */
export function artifactPayload(proposed: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(proposed);
  } catch {
    return null;
  }
  if (parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.command !== ARTIFACT_ENTRY_TYPE && record.type !== ARTIFACT_ENTRY_TYPE) return null;
  return typeof record.data === 'string' ? record.data : null;
}

/** Why an entry that carries the marker was not an artifact command after all. */
export type ArtifactDecodeFailure = 'marker' | 'version' | 'shape';

/**
 * Whether a value is canonical base64.
 *
 * Re-encoding is the whole test: `Buffer.from(..., 'base64')` ignores characters it
 * does not recognise and normalises padding, so only the original spelling survives a
 * decode/encode round trip. That one predicate covers the alphabet, padding and length.
 */
function isCanonicalBase64(value: unknown): value is string {
  return typeof value === 'string' && Buffer.from(value, 'base64').toString('base64') === value;
}

/**
 * Read an artifact command back, or say why the entry is not one.
 *
 * A payload with no marker belongs to the engine. A payload with the marker but an
 * unreadable shape is consumed and counted as discarded rather than handed to the engine,
 * exactly like a damaged decision: the engine cannot interpret middleware state, and
 * passing it through would be a second opinion about what the entry was.
 */
export function decodeArtifact(data: string): ArtifactCommand | ArtifactDecodeFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return 'marker';
  }
  if (parsed === null || Array.isArray(parsed)) return 'marker';
  const record = parsed as Record<string, unknown>;
  const marker = record[ARTIFACT_MARKER];
  if (marker === undefined) return 'marker';
  if (marker !== ARTIFACT_VERSION) return 'version';
  const { id, op, digest, sizeBytes, content } = record;
  if (typeof id !== 'string' || op !== 'put' || typeof digest !== 'string') return 'shape';
  if (!Number.isInteger(sizeBytes) || (sizeBytes as number) < 0) return 'shape';
  if (!isCanonicalBase64(content)) return 'shape';
  return { id, op, digest, sizeBytes: sizeBytes as number, content };
}
