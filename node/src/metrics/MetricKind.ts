/**
 * Metric kind declaration and safe cross-node aggregation (K-16).
 *
 * Prometheus-style registries expose counters, gauges, histograms and
 * summaries, but the type alone does not say how a datapoint may be combined
 * across nodes. Summing a gauge that encodes a state (current leader id, epoch,
 * replica count) produces a plausible-looking number with no meaning; merging
 * histograms from quantile summaries is simply invalid. An aggregator that
 * silently does either is worse than one that refuses.
 *
 * This module declares the aggregation kind of each metric type and provides a
 * pure combiner that rejects invalid operations by name. It has no dependency
 * on the registry, exporter, transport or any engine: callers project their
 * points into {@link AggregatablePoint} and combine them here.
 */

import type { MetricType } from '../core/types.js';

/** How a metric may be combined across nodes. */
export type MetricKind = 'summable' | 'state' | 'distribution';

/**
 * Declare the aggregation kind for a registry metric type.
 *
 * - `counter` accumulates events, so it is summable.
 * - `histogram` needs raw observations to merge, so it is a distribution.
 * - `gauge` and `summary` encode a point-in-time state or pre-aggregated
 *   quantiles that cannot be safely summed, so both are state.
 */
export function declareMetricKind(type: MetricType): MetricKind {
  switch (type) {
    case 'counter':
      return 'summable';
    case 'histogram':
      return 'distribution';
    case 'gauge':
    case 'summary':
      return 'state';
  }
}

/** One projectable datapoint with its declared aggregation kind. */
export interface AggregatablePoint {
  /** Metric name; points with the same name are combined together. */
  name: string;
  /** Declared aggregation kind. */
  kind: MetricKind;
  /** Count/state value. For a distribution this is the observation count. */
  value: number;
  /** Labels (node id, shard, etc.); carried for callers, not used in the merge. */
  labels: ReadonlyArray<{ key: string; value: string }>;
  /** Raw observations, required for a distribution. */
  observations?: number[] | undefined;
}

/** Aggregated result for one metric name. */
export type AggregatedMetric =
  { kind: 'summable'; value: number } | { kind: 'state'; value: number } | { kind: 'distribution'; value: number[] };

/**
 * Combine points by metric name. All points for one name must declare the same
 * kind; a mismatch, a summed state, a distribution without raw observations,
 * or a negative counter is rejected by name rather than silently producing a
 * misleading number.
 */
export function aggregateMetricPoints(points: AggregatablePoint[]): Map<string, AggregatedMetric> {
  const grouped = new Map<string, AggregatablePoint[]>();
  for (const point of points) {
    const group = grouped.get(point.name) ?? [];
    group.push(point);
    grouped.set(point.name, group);
  }

  const result = new Map<string, AggregatedMetric>();
  for (const [name, group] of grouped) {
    // A group is created only when a point with that name is first seen, so it
    // always has at least one member. The assertion records that invariant
    // without adding a defensive branch that no input can reach.
    const first = group[0] as AggregatablePoint;
    const kind = first.kind;
    for (const point of group) {
      if (point.kind !== kind) {
        throw new Error(`kind mismatch for metric ${name}: ${kind} vs ${point.kind}`);
      }
    }
    switch (kind) {
      case 'summable': {
        let sum = 0;
        for (const point of group) {
          if (!Number.isFinite(point.value) || point.value < 0) {
            throw new Error(`cannot sum metric ${name}: negative or non-finite counter value ${point.value}`);
          }
          sum += point.value;
        }
        result.set(name, { kind: 'summable', value: sum });
        break;
      }
      case 'state': {
        if (group.length > 1) {
          throw new Error(`cannot sum state metric ${name} across ${group.length} nodes`);
        }
        result.set(name, { kind: 'state', value: first.value });
        break;
      }
      case 'distribution': {
        const observations: number[] = [];
        for (const point of group) {
          if (point.observations === undefined) {
            throw new Error(`cannot merge distribution ${name}: raw observations are required`);
          }
          observations.push(...point.observations);
        }
        result.set(name, { kind: 'distribution', value: observations });
        break;
      }
    }
  }
  return result;
}
