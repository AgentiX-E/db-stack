/**
 * IT-148 — W3C traceparent propagation contract.
 *
 * `IDistributedTracer.inject` promises "W3C Trace Context propagation" and the
 * W3CTraceContext module pins the format to 32-hex trace ids and 16-hex span
 * ids. A traceparent that cannot be read by the strict W3C provider is not
 * propagated at all — it is a header-looking string that every compliant
 * consumer rejects. These cases pin the two halves together.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryDistributedTracer } from '../impl/InMemoryDistributedTracer.js';
import { W3CTraceContextProvider } from '../impl/W3CTraceContext.js';

describe('IT-148 — InMemoryDistributedTracer W3C traceparent propagation', () => {
  it('injects a traceparent the strict W3C provider can extract', () => {
    const tracer = new InMemoryDistributedTracer();
    tracer.startSpan('client-op');
    const carrier: Record<string, string> = {};

    tracer.inject(carrier);

    const provider = new W3CTraceContextProvider();
    expect(() => provider.extract(carrier['traceparent']!)).not.toThrow();
    expect(provider.getTraceId()).toMatch(/^[0-9a-f]{32}$/);
    expect(provider.getSpanId()).toMatch(/^[0-9a-f]{16}$/);
  });

  it('generated trace id is 32 hex and span id is 16 hex', () => {
    const tracer = new InMemoryDistributedTracer();
    const span = tracer.startSpan('id-shape');

    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    const current = tracer.getCurrentSpan()!;
    expect(current.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(current.spanId).toBe(span.spanId);
    span.end();
  });

  it('CONTROL: the lenient extract still reads a hand-written traceparent verbatim', () => {
    // The lenient `extract` contract is unchanged: it is deliberately more
    // permissive than the strict W3C provider and reads any 4-part header.
    const tracer = new InMemoryDistributedTracer();
    const result = tracer.extract({ traceparent: '00-upstreamtrace-upstreamspan-01' });
    expect(result).toEqual({ traceId: 'upstreamtrace', parentSpanId: 'upstreamspan' });
  });
});
