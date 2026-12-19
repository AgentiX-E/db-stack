/**
 * IT-379 — residual decisions in the W3C Trace Context provider.
 *
 * The provider draws random bytes for its ids, keeps supplied child attributes,
 * and treats setStatus without a description as leaving the field untouched.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { W3CTraceContextProvider } from '../impl/W3CTraceContext.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IT-379: W3CTraceContextProvider residual decisions', () => {
  it('fills trace and span ids from crypto random bytes', () => {
    const fill = (array: Uint8Array): Uint8Array => {
      array.fill(0xab);
      return array;
    };
    const spy = vi
      .spyOn(crypto, 'getRandomValues')
      .mockImplementation(fill as unknown as typeof crypto.getRandomValues);

    const ctx = new W3CTraceContextProvider();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls.map((call) => (call[0] as Uint8Array).length)).toEqual([16, 8]);
    expect(ctx.getTraceId()).toBe('ab'.repeat(16));
    expect(ctx.getSpanId()).toBe('ab'.repeat(8));
    expect(ctx.getTraceParent()).toBe(`00-${'ab'.repeat(16)}-${'ab'.repeat(8)}-01`);
  });

  it('keeps supplied attributes and the parent link on a child span', () => {
    const ctx = new W3CTraceContextProvider('a'.repeat(32));
    const parentSpanId = ctx.getSpanId();
    ctx.createChildSpan('query', { method: 'GET', rows: 3, cached: false });

    const data = ctx.flush()[0]!;
    expect(data.parentSpanId).toBe(parentSpanId);
    expect(data.traceId).toBe('a'.repeat(32));
    expect(data.attributes).toEqual({ method: 'GET', rows: 3, cached: false });
    expect(data.events).toEqual([]);
    expect(data.status).toBe('ok');
  });

  it('setStatus without a description leaves the field absent', () => {
    const ctx = new W3CTraceContextProvider();
    const span = ctx.createChildSpan('op');
    span.setStatus('error');
    span.end();

    const data = ctx.flush()[0]!;
    expect(data.errorMessage).toBeUndefined();
    expect(Object.hasOwn(data, 'errorMessage')).toBe(false);
  });

  it('setStatus without a description keeps a description set earlier', () => {
    const ctx = new W3CTraceContextProvider();
    const span = ctx.createChildSpan('op');
    span.setStatus('error', 'boom');
    span.setStatus('ok');
    span.end();

    const data = ctx.flush()[0]!;
    expect(data.status).toBe('ok');
    expect(data.errorMessage).toBe('boom');
  });
});
