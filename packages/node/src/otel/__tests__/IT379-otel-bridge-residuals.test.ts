/**
 * IT-379 — residual decisions in the in-memory OTEL bridge.
 *
 * The bridge's span ids must advance monotonically, a default trace id must
 * carry its timestamps and six-character suffix, supplied attributes must
 * survive, and an unfinished span must report the documented 'ok' status.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryOTELBridge } from '../impl/InMemoryOTELBridge.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IT-379: InMemoryOTELBridge residual decisions', () => {
  it('advances the span counter by one for each startSpan', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const bridge = new InMemoryOTELBridge();

    const first = bridge.startSpan('first').spanId;
    const second = bridge.startSpan('second').spanId;

    const firstCounter = Number(/^span-(\d+)-1700000000000$/.exec(first)?.[1]);
    const secondCounter = Number(/^span-(\d+)-1700000000000$/.exec(second)?.[1]);
    expect(Number.isNaN(firstCounter)).toBe(false);
    expect(secondCounter).toBe(firstCounter + 1);
  });

  it('generates a default trace id from the timestamp and six random characters', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.123456789);
    const suffix = (0.123456789).toString(36).slice(2, 8);
    expect(suffix).toHaveLength(6);

    const bridge = new InMemoryOTELBridge();
    bridge.startSpan('default-trace');

    const span = bridge.getSpans()[0]!;
    expect(span.traceId).toBe(`trace-1700000000000-${suffix}`);
  });

  it('retains supplied parent, trace and attributes on the recorded span', () => {
    const bridge = new InMemoryOTELBridge();
    const handle = bridge.startSpan('query', {
      parentSpanId: 'parent-9',
      traceId: 'trace-abc',
      attributes: { db: 'postgres', attempt: 2, readOnly: true },
    });

    const span = bridge.getSpans()[0]!;
    expect(span.spanId).toBe(handle.spanId);
    expect(span.traceId).toBe('trace-abc');
    expect(span.parentSpanId).toBe('parent-9');
    expect(span.name).toBe('query');
    expect(span.attributes).toEqual({
      db: 'postgres',
      attempt: 2,
      readOnly: true,
    });
  });

  it('reports status ok for a span whose end has not been called', () => {
    const bridge = new InMemoryOTELBridge();
    bridge.startSpan('open');

    const span = bridge.getSpans()[0]!;
    expect(span.status).toBe('ok');
    expect(span.endTime).toBeUndefined();
  });
});
