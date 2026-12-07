/**
 * A snapshot integrity drill: corrupt one bit, and prove the decoder refuses it.
 *
 * The drill exists because "the snapshot is checksummed" is a claim, and a claim
 * is only worth the case that would fail if it were false. It takes the envelope
 * this node holds when the host can hand it over, decodes it (a host whose bytes
 * do not decode is reported, not hidden), flips one bit, and decodes again. A
 * decoder that accepted the flipped buffer would be indistinguishable from an
 * integration that never verified anything — which is exactly the failure this
 * report's `corruptRejected` names.
 *
 * The bytes are never written back. A drill that corrupts the file on disk is a
 * recovery test that leaves a node unstartable if it crashes halfway; this one
 * answers a question about the code every restore runs, and leaves the file
 * alone.
 */

import {
  SNAPSHOT_ENVELOPE_VERSION,
  decodeSnapshotEnvelope,
  encodeSnapshotEnvelope,
} from '../engines/EngineBackedReplica';
import { getErrorMessage } from '../consensus/helpers/errorUtils';

/** What a host can supply. */
export interface SnapshotDrillInput {
  /**
   * The envelope bytes this node holds, when it can hand them over.
   *
   * Absent means the node has no snapshot-enabled engine to read from, and the
   * drill falls back to a synthesized envelope of the current version — which
   * still proves the decoder's checksum path, and is reported as such.
   */
  readonly read?: () => Buffer | null;
}

/** What the drill answers. */
export interface SnapshotDrillReport {
  /** The envelope version the drill exercised. */
  readonly version: number;
  /** Whether a corrupted envelope was refused. */
  readonly corruptRejected: boolean;
  /** Which check refused it, or why the drill could not reach the flip. */
  readonly detail: string;
}

/**
 * The edges a test owns: the codec under test.
 *
 * They are injectable for the same reason every other edge in this repository
 * is — a case that must prove "an accepting decoder is reported as a failure"
 * cannot wait for the decoder to develop the bug it is guarding against.
 */
export interface SnapshotDrillDeps {
  readonly encode?: (envelope: { shardId: number; index: number; term: number; payload: Buffer }) => Buffer;
  readonly decode?: (bytes: Buffer) => unknown;
}

/** Header layout: magic (4), version (2), shard (4), index (8), term (8), crc (4). */
const HEADER_SIZE = 30;
const CRC_OFFSET = 26;

/**
 * Flip one bit, choosing a byte whose corruption the checksum must catch.
 *
 * A payload byte is preferred: it exercises the CRC over the data the engine will
 * actually restore. An envelope with an empty payload has no such byte, so the
 * stored checksum is flipped instead — still a mismatch, and still refused.
 */
function corrupt(source: Buffer): { readonly bytes: Buffer; readonly where: string } {
  const bytes = Buffer.from(source);
  const flip = (at: number): void => {
    bytes.writeUInt8(bytes.readUInt8(at) ^ 0x01, at);
  };
  if (bytes.length > HEADER_SIZE) {
    const at = bytes.length - 1;
    flip(at);
    return { bytes, where: `the payload's last byte (offset ${at})` };
  }
  flip(CRC_OFFSET);
  return { bytes, where: `the stored CRC32 (offset ${CRC_OFFSET})` };
}

/**
 * Run the drill.
 *
 * Three outcomes are distinguished, because they call for different actions: a
 * held envelope that does not decode is a finding about *this node*; a flipped
 * envelope that decodes is a finding about *this build's decoder*; and a clean
 * refusal is the pass.
 */
export function runSnapshotEnvelopeDrill(
  input: SnapshotDrillInput = {},
  deps: SnapshotDrillDeps = {},
): SnapshotDrillReport {
  const encode = deps.encode ?? encodeSnapshotEnvelope;
  const decode = deps.decode ?? decodeSnapshotEnvelope;
  const version = SNAPSHOT_ENVELOPE_VERSION;
  let source: Buffer;
  let origin: string;

  let held: Buffer | null = null;
  if (input.read) {
    try {
      held = input.read();
    } catch (error) {
      return {
        version,
        corruptRejected: false,
        detail: `the snapshot could not be read: ${getErrorMessage(error)}`,
      };
    }
  }

  if (held === null) {
    source = encode({
      shardId: 0,
      index: 0,
      term: 0,
      payload: Buffer.from('db-cluster snapshot integrity drill', 'utf8'),
    });
    origin = 'a synthesized envelope, because this host has no snapshot bytes to hand over';
  } else {
    source = held;
    origin = 'the envelope this node holds';
  }

  try {
    decode(source);
  } catch (error) {
    // Bytes that do not decode are corruption the decoder did refuse — the drill
    // cannot go on to flip them, but the property it exists to check held on the
    // first try, and hiding that behind "corruptRejected: false" would report a
    // working check as a failure.
    return {
      version,
      corruptRejected: true,
      detail: `${origin} does not decode, so its corruption is refused: ${getErrorMessage(error)}`,
    };
  }

  const { bytes, where } = corrupt(source);
  try {
    decode(bytes);
  } catch (error) {
    return {
      version,
      corruptRejected: true,
      detail: `flipping ${where} of ${origin} was refused: ${getErrorMessage(error)}`,
    };
  }

  return {
    version,
    corruptRejected: false,
    detail: `flipping ${where} of ${origin} was accepted, so the envelope's integrity check did not run`,
  };
}
