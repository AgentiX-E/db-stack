import type { IDistributedTracer, Span } from '../interfaces/index.js';

/**
 * Generate a lowercase hex identifier of an exact character length.
 *
 * W3C Trace Context fixes trace IDs at 32 hex chars and span IDs at 16. A
 * UUID (36 chars including hyphens) is not a legal traceparent component, so a
 * header built from one is rejected by any compliant consumer — including this
 * package's own strict `W3CTraceContextProvider.extract`. Emitting the exact
 * widths keeps `inject` compatible with the propagation contract it advertises.
 */
function randomHex(len: number): string {
  const bytes = new Uint8Array(len / 2);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const TRACE_ID_HEX_LEN = 32;
const SPAN_ID_HEX_LEN = 16;

/**
 * In-memory distributed tracer for testing.
 *
 * - startSpan creates a span with unique ID and optional parent/trace context
 * - end finalizes the span with status and optional error message
 * - Supports W3C Trace Context propagation (inject/extract)
 */
export class InMemoryDistributedTracer implements IDistributedTracer {
  private spans: Span[] = [];
  private active = new Map<string, Span>();
  private currentSpanId: string | undefined;

  startSpan(
    name: string,
    options?: {
      parentSpanId?: string;
      traceId?: string;
      attributes?: Record<string, string | number | boolean>;
    },
  ): {
    spanId: string;
    end: (status?: 'ok' | 'error', errorMessage?: string) => void;
  } {
    const spanId = randomHex(SPAN_ID_HEX_LEN);
    const current = this.currentSpanId ? this.active.get(this.currentSpanId) : undefined;
    const traceId = options?.traceId ?? current?.traceId ?? randomHex(TRACE_ID_HEX_LEN);
    const parentSpanId = options?.parentSpanId ?? this.currentSpanId;
    const span: Span = {
      spanId,
      traceId,
      parentSpanId,
      name,
      startTime: Date.now(),
      attributes: options?.attributes ?? {},
      status: 'ok',
    };

    this.active.set(spanId, span);
    this.currentSpanId = spanId;

    return {
      spanId,
      end: (status?: 'ok' | 'error', errorMessage?: string) => {
        const s = this.active.get(spanId);
        if (!s) return;
        s.endTime = Date.now();
        s.status = status ?? 'ok';
        s.errorMessage = errorMessage;
        this.active.delete(spanId);
        this.spans.push(s);
        // Rewind only when the span that just ended was the current one. If an
        // ancestor is closed while a descendant is still active, the current
        // span must stay on the descendant: "no span is active" is the only
        // condition under which getCurrentSpan may report undefined.
        if (this.currentSpanId === spanId) {
          this.currentSpanId = this.determineReturnParent(spanId);
        }
      },
    };
  }

  getCurrentSpan(): { traceId: string; spanId: string } | undefined {
    if (!this.currentSpanId) return undefined;
    const span = this.active.get(this.currentSpanId);
    if (!span) return undefined;
    return { traceId: span.traceId, spanId: span.spanId };
  }

  getCompletedSpans(): Span[] {
    return [...this.spans];
  }

  clearCompletedSpans(): void {
    this.spans = [];
  }

  inject(carrier: Record<string, string>): void {
    const current = this.getCurrentSpan();
    if (current) {
      carrier['traceparent'] = `00-${current.traceId}-${current.spanId}-01`;
    }
  }

  extract(carrier: Record<string, string>): { traceId: string; parentSpanId: string } | undefined {
    const header = carrier['traceparent'];
    if (!header) return undefined;

    // Format: 00-{traceId}-{spanId}-01
    const parts = header.split('-');
    // Always extract traceId and spanId from parts[1] and parts[2]
    // regardless of part count; undefined parts default to ''
    return { traceId: parts[1] ?? '', parentSpanId: parts[2] ?? '' };
  }

  private determineReturnParent(spanId: string): string | undefined {
    const span = this.spans.find((s) => s.spanId === spanId);
    return span?.parentSpanId;
  }
}
