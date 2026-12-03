/**
 * IT-161 — setStatus preserves an explicitly empty description.
 *
 * Contract (docs/observability/api/trace-context.md:63): "setStatus(code,
 * description?) sets the outcome without ending the span. end() without a
 * status keeps what this set." setStatus used `if (description)`, dropping an
 * empty string, while end() used `!== undefined` and kept it — the two paths
 * disagreed about what "explicitly provided" means.
 */

import { describe, it, expect } from 'vitest';
import { W3CTraceContextProvider } from '../impl/W3CTraceContext.js';

describe('IT-161: setStatus keeps an empty description', () => {
  it('an empty string description survives end()', () => {
    const ctx = new W3CTraceContextProvider();
    const span = ctx.createChildSpan('op');
    span.setStatus('error', '');
    span.end();
    expect(ctx.flush()[0]!.errorMessage).toBe('');
  });

  it('a non-empty description is preserved (CONTROL)', () => {
    const ctx = new W3CTraceContextProvider();
    const span = ctx.createChildSpan('op');
    span.setStatus('error', 'boom');
    span.end();
    expect(ctx.flush()[0]!.errorMessage).toBe('boom');
  });
});
