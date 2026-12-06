/**
 * The wire, at the byte level.
 *
 * These cases are the ones a length-prefixed reader gets wrong: a frame split
 * across reads, several frames in one read, a length that announces more than
 * the ceiling, and a length of zero. Each one is cheap to test here and
 * expensive to debug on a socket.
 */

import { describe, expect, it } from 'vitest';
import { EdgeError } from '../errors';
import { encodeFrame, FRAME_HEADER_BYTES, FrameDecoder, MAX_FRAME_BYTES, writeFrame } from '../framing';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof EdgeError ? error.code : `NOT_EDGE_ERROR:${String(error)}`;
  }
  return 'NO_THROW';
}

function header(length: number): Buffer {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(length, 0);
  return buffer;
}

describe('encodeFrame', () => {
  it('prefixes the body with its big-endian length', () => {
    const frame = encodeFrame({ id: 1, cmd: 'health' });
    const body = Buffer.from(JSON.stringify({ id: 1, cmd: 'health' }), 'utf8');
    expect(frame.readUInt32BE(0)).toBe(body.length);
    expect(frame.subarray(FRAME_HEADER_BYTES).toString('utf8')).toBe(body.toString('utf8'));
    expect(frame.length).toBe(FRAME_HEADER_BYTES + body.length);
  });

  it('refuses a body above the ceiling instead of truncating it', () => {
    const oversized = 'x'.repeat(MAX_FRAME_BYTES + 1);
    expect(codeOf(() => encodeFrame({ payload: oversized }))).toBe('E_FRAME_TOO_LARGE');
  });
});

describe('FrameDecoder', () => {
  it('returns one message per frame', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(encodeFrame({ id: 1 }))).toEqual([{ id: 1 }]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  it('returns every frame when several arrive in one read', () => {
    const decoder = new FrameDecoder();
    const chunk = Buffer.concat([encodeFrame({ id: 1 }), encodeFrame({ id: 2 }), encodeFrame({ id: 3 })]);
    expect(decoder.push(chunk)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('reassembles a frame delivered one byte at a time', () => {
    const decoder = new FrameDecoder();
    const frame = encodeFrame({ id: 7, cmd: 'apply', value: 'v' });
    const messages: unknown[] = [];
    for (const byte of frame) {
      messages.push(...decoder.push(Buffer.from([byte])));
    }
    expect(messages).toEqual([{ id: 7, cmd: 'apply', value: 'v' }]);
  });

  it('buffers a partial header without emitting anything', () => {
    const decoder = new FrameDecoder();
    const frame = encodeFrame({ id: 1 });
    expect(decoder.push(frame.subarray(0, 3))).toEqual([]);
    expect(decoder.bufferedBytes).toBe(3);
    expect(decoder.push(frame.subarray(3))).toEqual([{ id: 1 }]);
  });

  it('buffers a partial body and completes it on the next read', () => {
    const decoder = new FrameDecoder();
    const frame = encodeFrame({ id: 9, cmd: 'query' });
    const half = Math.floor(frame.length / 2);
    expect(decoder.push(frame.subarray(0, half))).toEqual([]);
    expect(decoder.bufferedBytes).toBe(half);
    expect(decoder.push(frame.subarray(half))).toEqual([{ id: 9, cmd: 'query' }]);
  });

  it('refuses an announced length above the ceiling before buffering the body', () => {
    const decoder = new FrameDecoder();
    expect(codeOf(() => decoder.push(header(MAX_FRAME_BYTES + 1)))).toBe('E_FRAME_TOO_LARGE');
  });

  it('refuses an empty frame', () => {
    const decoder = new FrameDecoder();
    expect(codeOf(() => decoder.push(header(0)))).toBe('E_PROTOCOL');
  });

  it('refuses a body that is not JSON', () => {
    const decoder = new FrameDecoder();
    const body = Buffer.from('{not json', 'utf8');
    expect(codeOf(() => decoder.push(Buffer.concat([header(body.length), body])))).toBe('E_PROTOCOL');
  });

  it('returns nothing for an empty read', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(Buffer.alloc(0))).toEqual([]);
  });
});

interface Sink {
  destroyed: boolean;
  written: Buffer[];
  write(bytes: Buffer): void;
}

function sink(destroyed = false): Sink {
  return {
    destroyed,
    written: [],
    write(bytes: Buffer) {
      this.written.push(bytes);
    },
  };
}

describe('writeFrame', () => {
  it('writes nothing to a socket that is already gone', () => {
    const target = sink(true);
    writeFrame(target, { id: 1, ok: true });
    expect(target.written).toEqual([]);
  });

  it('writes the encoded frame', () => {
    const target = sink();
    writeFrame(target, { id: 1, ok: true, data: 7 });
    expect(new FrameDecoder().push(target.written[0] as Buffer)).toEqual([{ id: 1, ok: true, data: 7 }]);
  });

  it('converts a response above the ceiling into a refusal that keeps the id', () => {
    const target = sink();
    writeFrame(target, { id: 42, ok: true, data: 'x'.repeat(MAX_FRAME_BYTES + 1) });
    const [message] = new FrameDecoder().push(target.written[0] as Buffer) as Array<Record<string, unknown>>;
    expect(message).toMatchObject({ id: 42, ok: false, error: 'E_FRAME_TOO_LARGE' });
  });

  it('treats an undefined id as no id', () => {
    const target = sink();
    writeFrame(target, { id: undefined, ok: true, data: 'x'.repeat(MAX_FRAME_BYTES + 1) });
    const [message] = new FrameDecoder().push(target.written[0] as Buffer) as Array<Record<string, unknown>>;
    expect(message).toMatchObject({ ok: false, error: 'E_FRAME_TOO_LARGE' });
    expect(message?.['id']).toBeNull();
  });

  it('drops the id when the oversized frame had none to keep', () => {
    const target = sink();
    writeFrame(target, 'x'.repeat(MAX_FRAME_BYTES + 1));
    const [message] = new FrameDecoder().push(target.written[0] as Buffer) as Array<Record<string, unknown>>;
    expect(message).toMatchObject({ id: null, ok: false, error: 'E_FRAME_TOO_LARGE' });
  });
});
