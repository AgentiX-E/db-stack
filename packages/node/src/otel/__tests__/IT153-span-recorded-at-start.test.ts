/**
 * IT-153 — a span is recorded at startSpan, so an unfinished one is visible.
 *
 * docs/otel/api/otel-bridge.md states that startSpan's span "is recorded
 * immediately and finished by end(status?)", and that "An end() that is never
 * called leaves a span with no endTime in the buffer ... which is what makes a
 * leak visible in getSpans()". The implementation pushed to the buffer only in
 * end(), so a truncated trace — the exact leak the contract wants surfaced —
 * was invisible: getSpans() returned nothing for a span that had started but
 * never finished.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryOTELBridge } from '../impl/InMemoryOTELBridge';

describe('IT-153: a span is recorded immediately at start', () => {
  it('an unfinished span is visible with no endTime', async () => {
    const bridge = new InMemoryOTELBridge();
    const { spanId } = bridge.startSpan('leaked');

    const spans = bridge.getSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe('leaked');
    expect(spans[0]!.spanId).toBe(spanId);
    expect(spans[0]!.endTime).toBeUndefined();
  });

  it('finishing the same span updates it in place without duplicating it', async () => {
    const bridge = new InMemoryOTELBridge();
    const handle = bridge.startSpan('finished');
    handle.end('error');

    const spans = bridge.getSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.endTime).toBeTypeOf('number');
    expect(spans[0]!.status).toBe('error');
  });
});
