/**
 * IT-379 — residual decisions in the in-memory metrics registry.
 *
 * Covers label identity for absent and empty labels, zero increments, shared
 * instances per metric kind, name/label key separation, histogram snapshot
 * points and quantile boundaries.
 */

import { describe, it, expect } from 'vitest';
import { MetricsRegistry } from '../impl/MetricsRegistry.js';

describe('IT-379: MetricsRegistry residual decisions', () => {
  it('shares one series between absent labels and an empty label object', () => {
    const registry = new MetricsRegistry();
    const bare = registry.counter('visits');
    const empty = registry.counter('visits', {});

    expect(empty).toBe(bare);
    bare.inc();
    expect(empty.get()).toBe(1);
    expect(registry.snapshot().points).toEqual([
      {
        name: 'visits',
        type: 'counter',
        value: 1,
        labels: [],
        timestamp: expect.any(Number),
      },
    ]);
  });

  it('accepts a zero increment without throwing', () => {
    const registry = new MetricsRegistry();
    const counter = registry.counter('zero');

    expect(() => counter.incBy(0)).not.toThrow();
    expect(counter.get()).toBe(0);
  });

  it('returns the same gauge and histogram instance for an existing key', () => {
    const registry = new MetricsRegistry();
    const gaugeA = registry.gauge('temperature', { room: 'a' });
    const gaugeB = registry.gauge('temperature', { room: 'a' });
    const histA = registry.histogram('latency', { route: '/x' });
    const histB = registry.histogram('latency', { route: '/x' });

    expect(gaugeB).toBe(gaugeA);
    gaugeA.set(21.5);
    expect(gaugeB.get()).toBe(21.5);

    expect(histB).toBe(histA);
    histA.observe(15);
    expect(histB.getCount()).toBe(1);
    expect(histB.getSum()).toBe(15);
  });

  it('keeps names ending in a colon separate from the separator in the map key', () => {
    const registry = new MetricsRegistry();
    const labels = { method: 'GET' };

    const counterA = registry.counter('requests:', labels);
    const counterB = registry.counter('requests', labels);
    const gaugeA = registry.gauge('load:', labels);
    const gaugeB = registry.gauge('load', labels);
    const histA = registry.histogram('duration:', labels);
    const histB = registry.histogram('duration', labels);

    expect(counterA).not.toBe(counterB);
    counterA.incBy(3);
    expect(counterA.get()).toBe(3);
    expect(counterB.get()).toBe(0);

    expect(gaugeA).not.toBe(gaugeB);
    gaugeA.set(7);
    expect(gaugeA.get()).toBe(7);
    expect(gaugeB.get()).toBe(0);

    expect(histA).not.toBe(histB);
    histA.observe(9);
    expect(histA.getCount()).toBe(1);
    expect(histB.getCount()).toBe(0);
  });

  it('reports histogram count and sum points as gauge gauges with labels', () => {
    const registry = new MetricsRegistry();
    const hist = registry.histogram('latency_ms', { service: 'api' });
    hist.observe(10);
    hist.observe(30);

    expect(registry.snapshot().points).toEqual([
      {
        name: 'latency_ms_count',
        type: 'gauge',
        value: 2,
        labels: [{ key: 'service', value: 'api' }],
        timestamp: expect.any(Number),
      },
      {
        name: 'latency_ms_sum',
        type: 'gauge',
        value: 40,
        labels: [{ key: 'service', value: 'api' }],
        timestamp: expect.any(Number),
      },
    ]);
  });

  it('returns the minimum and maximum at quantile boundaries and undefined when empty', () => {
    const registry = new MetricsRegistry();
    const hist = registry.histogram('samples');
    expect(hist.getQuantile(0.5)).toBeUndefined();

    hist.observe(50);
    hist.observe(10);
    hist.observe(30);
    expect(hist.getQuantile(0)).toBe(10);
    expect(hist.getQuantile(1)).toBe(50);
  });
});
