/**
 * The frame wire — length-prefixed JSON, and the only thing an access face
 * shares with the state owner.
 *
 * One frame is a 4-byte big-endian length and that many bytes of UTF-8 JSON.
 * The length is the authority on where a frame ends, so a reader never has to
 * guess, and a JSON body may contain newlines without ambiguity. A frame is
 * capped at {@link MAX_FRAME_BYTES}; a peer that announces more is refused
 * before a single byte of its body is buffered, which is what keeps a
 * mis-announced length from becoming an allocation.
 *
 * The decoder is deliberately a byte sink rather than a stream transform: the
 * same class serves the TCP face and the TCP client, and a caller that receives
 * two frames in one TCP read gets two messages back in one call.
 */

import { asEdgeError, EdgeError } from './errors';

/** Frame body ceiling. A length above this is a protocol fault, not a big message. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Bytes of big-endian body length in front of every frame. */
export const FRAME_HEADER_BYTES = 4;

/**
 * Encode one message as a frame.
 *
 * Throws `E_FRAME_TOO_LARGE` instead of truncating: a body that does not fit is
 * a caller bug, and truncating it would produce a frame the peer parses as
 * valid JSON with the tail missing.
 */
export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_FRAME_BYTES) {
    throw new EdgeError('E_FRAME_TOO_LARGE', `frame body is ${body.length} bytes; the ceiling is ${MAX_FRAME_BYTES}`);
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Write one frame, converting a response that exceeds the ceiling into a
 * named refusal.
 *
 * A response can be too large for real reasons — a `queryAll` over a wide key
 * space is the obvious one — and a face that throws instead of answering turns
 * a diagnosable refusal into a dropped connection. The fallback frame is tiny by
 * construction, so this cannot recurse.
 */
export function writeFrame(
  socket: { readonly destroyed: boolean; write(bytes: Buffer): unknown },
  frame: unknown,
): void {
  if (socket.destroyed) return;
  let bytes: Buffer;
  try {
    bytes = encodeFrame(frame);
  } catch (error) {
    const detail = asEdgeError(error).message;
    // Keep the correlation id: a refusal the caller cannot match to its request
    // is indistinguishable from a timeout, which is the outcome this avoids.
    const id =
      frame !== null && typeof frame === 'object' && 'id' in frame ? ((frame as { id?: unknown }).id ?? null) : null;
    bytes = encodeFrame({ id, ok: false, error: 'E_FRAME_TOO_LARGE', detail });
  }
  socket.write(bytes);
}

/**
 * Incremental frame decoder.
 *
 * `push()` accepts whatever a socket read delivered — half a header, half a
 * body, three frames at once — and returns every complete message it can now
 * parse. Partial input stays buffered; malformed input throws.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  /** Bytes received but not yet part of a complete frame. */
  get bufferedBytes(): number {
    return this.buffer.length;
  }

  push(chunk: Buffer): unknown[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    for (;;) {
      if (this.buffer.length < FRAME_HEADER_BYTES) return messages;
      const length = this.buffer.readUInt32BE(0);
      // Judged from the header alone: the body has not arrived, so there is
      // nothing yet to allocate and nothing to discard.
      if (length > MAX_FRAME_BYTES) {
        throw new EdgeError(
          'E_FRAME_TOO_LARGE',
          `peer announced a ${length}-byte frame; the ceiling is ${MAX_FRAME_BYTES}`,
        );
      }
      if (length === 0) {
        throw new EdgeError('E_PROTOCOL', 'peer sent an empty frame');
      }
      const end = FRAME_HEADER_BYTES + length;
      if (this.buffer.length < end) return messages;
      const body = this.buffer.subarray(FRAME_HEADER_BYTES, end);
      this.buffer = this.buffer.subarray(end);
      try {
        messages.push(JSON.parse(body.toString('utf8')));
      } catch {
        throw new EdgeError('E_PROTOCOL', 'frame body is not valid JSON');
      }
    }
  }
}
