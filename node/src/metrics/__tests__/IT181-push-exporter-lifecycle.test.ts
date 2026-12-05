/**
 * IT-181 — the push exporter owns one interval, and stop() ends it.
 *
 * Contract (docs/metrics/api/exposition.md:29-30): start() starts *the*
 * interval when pushIntervalMs > 0, with the first push one interval from
 * now; stop() stops the interval. A second start() must not leave a first
 * interval running, because stop() clears only the handle it owns — a caller
 * that initialises the exporter twice would keep pushing after it stopped.
 *
 * The transport is a real in-memory stand-in for the PushGateway: it counts
 * PUTs and returns a successful Response. No behaviour is faked at the
 * exporter boundary.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { MetricsRegistry } from '../impl/MetricsRegistry.js';
import { PrometheusPushExporter } from '../impl/PrometheusPushExporter.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
});

function countingTransport(): { puts: () => number } {
  let count = 0;
  globalThis.fetch = async (_input: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') count += 1;
    return new Response(null, { status: 202 });
  };
  return { puts: () => count };
}

describe('IT-181: push exporter interval lifecycle', () => {
  it('a repeated start does not add a second interval', async () => {
    vi.useFakeTimers();
    const transport = countingTransport();
    const exporter = new PrometheusPushExporter(new MetricsRegistry(), {
      pushGatewayUrl: 'http://pushgateway:9091',
      job: 'db-node',
      instance: 'node-1',
      pushIntervalMs: 5000,
    });

    exporter.start();
    exporter.start();
    expect(transport.puts()).toBe(0);

    await vi.advanceTimersByTimeAsync(5000);
    expect(transport.puts()).toBe(1);
  });

  it('stop ends pushes even after a repeated start', async () => {
    vi.useFakeTimers();
    const transport = countingTransport();
    const exporter = new PrometheusPushExporter(new MetricsRegistry(), {
      pushGatewayUrl: 'http://pushgateway:9091',
      job: 'db-node',
      instance: 'node-1',
      pushIntervalMs: 5000,
    });

    exporter.start();
    exporter.start();
    await vi.advanceTimersByTimeAsync(5000);
    exporter.stop();

    await vi.advanceTimersByTimeAsync(50000);
    expect(transport.puts()).toBe(1);
  });
});
