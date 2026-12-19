/**
 * IT-378 — residual cases for the in-memory SLA collector.
 *
 * `violated` is decided once at record time and every window boundary is
 * inclusive. These cases pin the boundary value, the filtered-empty answers and
 * the per-metric arithmetic an operator reads as compliance.
 */

import { describe, it, expect } from 'vitest';
import { InMemorySLACollector } from '../impl/InMemorySLACollector.js';

describe('InMemorySLACollector residuals', () => {
  it('treats a value equal to the threshold as compliant', () => {
    const col = new InMemorySLACollector();
    col.record({ timestamp: new Date('2026-06-01T00:00:00Z'), metric: 'latency', value: 100, threshold: 100 });
    expect(col.getViolations()).toHaveLength(0);
    expect(col.getSLACompliance().get('latency')).toBe(100);
  });

  it('includes an event exactly at since in violations, compliance and uptime', () => {
    const col = new InMemorySLACollector();
    const boundary = new Date('2026-06-01T00:00:00Z');
    col.record({
      timestamp: new Date('2026-01-01T00:00:00Z'),
      metric: 'latency',
      value: 200,
      threshold: 100,
    });
    col.record({ timestamp: boundary, metric: 'latency', value: 200, threshold: 100 });
    col.record({
      timestamp: new Date('2026-07-01T00:00:00Z'),
      metric: 'latency',
      value: 50,
      threshold: 100,
    });

    expect(col.getViolations(boundary)).toHaveLength(1);
    expect(col.getSLACompliance(boundary).get('latency')).toBeCloseTo(50, 10);
    expect(col.getUptime(boundary)).toBe(50);
  });

  it('computes each metric as its own percentage', () => {
    const col = new InMemorySLACollector();
    const now = new Date('2026-06-01T00:00:00Z');
    col.record({ timestamp: now, metric: 'latency', value: 50, threshold: 100 });
    col.record({ timestamp: now, metric: 'latency', value: 150, threshold: 100 });
    col.record({ timestamp: now, metric: 'error_rate', value: 1, threshold: 5 });
    col.record({ timestamp: now, metric: 'error_rate', value: 2, threshold: 5 });
    const compliance = col.getSLACompliance();
    expect(compliance.size).toBe(2);
    expect(compliance.get('latency')).toBeCloseTo(50, 10);
    expect(compliance.get('error_rate')).toBe(100);
  });

  it('reports a third of events as 33.33 percent compliance', () => {
    const col = new InMemorySLACollector();
    const now = new Date('2026-06-01T00:00:00Z');
    col.record({ timestamp: now, metric: 'latency', value: 50, threshold: 100 });
    col.record({ timestamp: now, metric: 'latency', value: 150, threshold: 100 });
    col.record({ timestamp: now, metric: 'latency', value: 160, threshold: 100 });
    expect(col.getSLACompliance().get('latency')).toBeCloseTo(100 / 3, 5);
    expect(col.getUptime()).toBeCloseTo(100 / 3, 5);
  });

  it('returns an empty compliance map and full uptime when since excludes every event', () => {
    const col = new InMemorySLACollector();
    col.record({
      timestamp: new Date('2020-01-01T00:00:00Z'),
      metric: 'latency',
      value: 200,
      threshold: 100,
    });
    const since = new Date('2026-01-01T00:00:00Z');
    expect(col.getSLACompliance(since).size).toBe(0);
    expect(col.getUptime(since)).toBe(100);
    expect(col.getUptime()).toBe(0);
    expect(col.getSLACompliance().get('latency')).toBe(0);
  });

  it('reports only compliant events as 100 percent uptime in the window', () => {
    const col = new InMemorySLACollector();
    const since = new Date('2026-01-01T00:00:00Z');
    col.record({
      timestamp: new Date('2025-01-01T00:00:00Z'),
      metric: 'uptime',
      value: 200,
      threshold: 100,
    });
    col.record({
      timestamp: new Date('2026-06-01T00:00:00Z'),
      metric: 'uptime',
      value: 50,
      threshold: 100,
    });
    expect(col.getUptime(since)).toBe(100);
    expect(col.getViolations(since)).toHaveLength(0);
  });
});
