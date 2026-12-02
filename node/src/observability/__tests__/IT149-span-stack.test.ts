/**
 * IT-149 — ending an ancestor must not forget a still-active child.
 *
 * `IDistributedTracer.getCurrentSpan` contracts "Returns undefined if no span
 * is active." `InMemoryDistributedTracer.end()` unconditionally reset
 * `currentSpanId` to the ended span's parent. Ending a *parent* while a child
 * is still active therefore cleared the current span even though the child is
 * active — the contract was broken exactly when a caller closed a scope out
 * of order. These cases pin the stack discipline.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryDistributedTracer } from '../impl/InMemoryDistributedTracer.js';

describe('IT-149 — current span survives ending an ancestor', () => {
  it('keeps an active child current when its parent ends first', () => {
    const tracer = new InMemoryDistributedTracer();
    const parent = tracer.startSpan('parent');
    const child = tracer.startSpan('child');
    const childTraceId = tracer.getCurrentSpan()!.traceId;

    parent.end();

    const current = tracer.getCurrentSpan();
    expect(current).toBeDefined();
    expect(current!.spanId).toBe(child.spanId);
    expect(current!.traceId).toBe(childTraceId);
    child.end();
  });

  it('CONTROL: the ordinary child-then-parent order still unwinds to undefined', () => {
    const tracer = new InMemoryDistributedTracer();
    const parent = tracer.startSpan('parent');
    const child = tracer.startSpan('child');

    child.end();
    expect(tracer.getCurrentSpan()!.spanId).toBe(parent.spanId);
    parent.end();
    expect(tracer.getCurrentSpan()).toBeUndefined();
  });

  it('CONTROL: a three-deep chain survives ending the root, then unwinds on child end', () => {
    const tracer = new InMemoryDistributedTracer();
    const root = tracer.startSpan('root');
    const mid = tracer.startSpan('mid');
    const leaf = tracer.startSpan('leaf');

    root.end();
    expect(tracer.getCurrentSpan()!.spanId).toBe(leaf.spanId);
    mid.end();
    expect(tracer.getCurrentSpan()!.spanId).toBe(leaf.spanId);
    leaf.end();
    expect(tracer.getCurrentSpan()).toBeUndefined();
  });
});
