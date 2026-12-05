/**
 * IT-177-C — metric kind declaration and safe cross-node aggregation (K-16).
 *
 * A Prometheus counter may be summed across nodes; a gauge that represents
 * state (leader id, current epoch, replica count) must never be summed, because
 * "sum of leaders" is meaningless; a histogram cannot be merged from quantile
 * summaries at all — it needs the raw observations or a mergeable sketch.
 *
 * The existing registry exposes counter/gauge/histogram/summary points but no
 * declaration of how a point may be combined, so an aggregator can silently
 * produce a plausible-looking but wrong number. This module adds that declaration
 * and a pure aggregator that refuses invalid combinations by name.
 *
 * Pure-data driven: no registry, no exporter, no mock.
 */

import { describe, it, expect } from 'vitest';
import { declareMetricKind, aggregateMetricPoints, type MetricKind, type AggregatablePoint } from '../MetricKind';

function counter(name: string, value: number, nodeId: string): AggregatablePoint {
  return { name, kind: 'summable', value, labels: [{ key: 'node', value: nodeId }], observations: undefined };
}
function state(name: string, value: number, nodeId: string): AggregatablePoint {
  return { name, kind: 'state', value, labels: [{ key: 'node', value: nodeId }], observations: undefined };
}
function distribution(name: string, observations: number[], nodeId: string): AggregatablePoint {
  return {
    name,
    kind: 'distribution',
    value: observations.length,
    labels: [{ key: 'node', value: nodeId }],
    observations,
  };
}

describe('IT-177-C MetricKind', () => {
  it('declares counter as summable, gauge/summary as state, histogram as distribution', () => {
    expect(declareMetricKind('counter')).toBe('summable');
    expect(declareMetricKind('histogram')).toBe('distribution');
    expect(declareMetricKind('gauge')).toBe('state');
    expect(declareMetricKind('summary')).toBe('state');
  });

  it('sums a counter across nodes by label group', () => {
    const result = aggregateMetricPoints([
      counter('writes', 10, 'n0'),
      counter('writes', 15, 'n1'),
      counter('reads', 4, 'n0'),
    ]);
    expect(result.get('writes')).toEqual({ kind: 'summable', value: 25 });
    expect(result.get('reads')).toEqual({ kind: 'summable', value: 4 });
  });

  it('refuses to sum a state metric across nodes by name', () => {
    expect(() => aggregateMetricPoints([state('leader_id', 1, 'n0'), state('leader_id', 2, 'n1')])).toThrow(
      /cannot sum state metric/i,
    );
  });

  it('keeps a single-node state metric as its value, not summed', () => {
    const result = aggregateMetricPoints([state('leader_term', 7, 'n0')]);
    expect(result.get('leader_term')).toEqual({ kind: 'state', value: 7 });
  });

  it('merges raw observations for a distribution', () => {
    const result = aggregateMetricPoints([
      distribution('latency', [1, 2, 3], 'n0'),
      distribution('latency', [4, 5], 'n1'),
    ]);
    expect(result.get('latency')).toEqual({ kind: 'distribution', value: [1, 2, 3, 4, 5] });
  });

  it('refuses a distribution missing raw observations by name', () => {
    const point: AggregatablePoint = {
      name: 'latency',
      kind: 'distribution',
      value: 100,
      labels: [],
      observations: undefined,
    };
    expect(() => aggregateMetricPoints([point])).toThrow(/raw observations/i);
  });

  it('rejects a mix of kinds under the same metric name', () => {
    expect(() => aggregateMetricPoints([counter('mixed', 1, 'n0'), state('mixed', 2, 'n1')])).toThrow(/kind mismatch/i);
  });

  it('returns an empty map for no points', () => {
    expect(aggregateMetricPoints([]).size).toBe(0);
  });

  it('rejects a negative counter value by name', () => {
    expect(() => aggregateMetricPoints([counter('writes', -1, 'n0')])).toThrow(/negative/i);
  });
});
