/**
 * Error coercion, in isolation.
 *
 * `asEdgeError` is what turns "a handler threw a `TypeError`" into a response
 * frame a caller can act on. Its three shapes are cheap to test here and
 * awkward to reach through a socket.
 */

import { describe, expect, it } from 'vitest';

import { asEdgeError, EdgeError, isEdgeError, toErrorFrame } from '../errors';

describe('asEdgeError', () => {
  it('passes a named error through untouched', () => {
    const original = new EdgeError('E_NOT_LEADER', 'not the leader', { leaderPort: 4 });
    expect(asEdgeError(original)).toBe(original);
  });

  it('keeps the message of an unnamed Error', () => {
    const coerced = asEdgeError(new TypeError('engine exploded'));
    expect(coerced.code).toBe('E_COMMAND_FAILED');
    expect(coerced.message).toBe('engine exploded');
  });

  it('uses the caller’s fallback code when one is supplied', () => {
    expect(asEdgeError(new Error('boom'), 'E_FACE_FAULT')).toMatchObject({ code: 'E_FACE_FAULT', message: 'boom' });
  });

  it('stringifies a thrown non-Error', () => {
    expect(asEdgeError('plain string')).toMatchObject({ code: 'E_COMMAND_FAILED', message: 'plain string' });
    expect(asEdgeError(42).message).toBe('42');
  });
});

describe('isEdgeError', () => {
  it('recognises only EdgeError', () => {
    expect(isEdgeError(new EdgeError('E_PROTOCOL', 'x'))).toBe(true);
    expect(isEdgeError(new Error('x'))).toBe(false);
    expect(isEdgeError(null)).toBe(false);
    expect(isEdgeError({ code: 'E_PROTOCOL' })).toBe(false);
  });
});

describe('toErrorFrame', () => {
  it('omits hints it does not have', () => {
    expect(toErrorFrame(7, new EdgeError('E_PIPELINE_FULL', 'full'))).toEqual({
      id: 7,
      ok: false,
      error: 'E_PIPELINE_FULL',
      detail: 'full',
    });
  });

  it('carries both hints when present', () => {
    const frame = toErrorFrame(8, new EdgeError('E_NOT_LEADER', 'go', { leaderPort: 4_501, leaderId: 'a2' }));
    expect(frame).toMatchObject({ id: 8, error: 'E_NOT_LEADER', leaderPort: 4_501, leaderId: 'a2' });
  });
});
