/**
 * Prometheus text exposition, from a metrics snapshot.
 *
 * The registry already answers "what is every metric's value right now"; this
 * only formats it. Two details are not cosmetic:
 *
 *   - `# TYPE` must precede the first sample of a family, once, so families are
 *     grouped before anything is printed.
 *   - A snapshot point carries one aggregate number. A histogram therefore
 *     exposes `_sum` and says so, rather than inventing buckets it never
 *     measured — a scrape that reports fabricated quantiles is worse than one
 *     that reports none.
 */

import type { MetricsSnapshot } from '../../core/types.js';

/** Metric kinds that report one aggregate rather than per-bucket counters. */
const AGGREGATE_TYPES: ReadonlySet<string> = new Set(['histogram', 'summary']);

/** Escape a label value per the exposition format. */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** Render labels, or nothing when there are none. */
function renderLabels(labels: ReadonlyArray<{ key: string; value: string }>): string {
  if (labels.length === 0) return '';
  const pairs = labels
    .slice()
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((label) => `${label.key}="${escapeLabel(label.value)}"`);
  return `{${pairs.join(',')}}`;
}

/**
 * Format a snapshot as `text/plain; version=0.0.4`.
 *
 * Output is deterministic: families sorted by name, samples by their label set.
 */
export function renderPrometheus(snapshot: MetricsSnapshot): string {
  const families = new Map<string, { type: string; samples: Array<{ labels: string; value: number }> }>();

  for (const point of snapshot.points) {
    const family = families.get(point.name) ?? { type: point.type, samples: [] };
    family.samples.push({ labels: renderLabels(point.labels), value: point.value });
    families.set(point.name, family);
  }

  const lines: string[] = [];
  for (const name of [...families.keys()].sort()) {
    const family = families.get(name)!;
    lines.push(`# TYPE ${name} ${family.type}`);
    // One aggregate per point: a histogram reports its sum by name, and the
    // comment says so instead of leaving the reader to guess.
    const suffix = AGGREGATE_TYPES.has(family.type) ? '_sum' : '';
    if (suffix !== '')
      lines.push(`# NOTE ${name}${suffix} carries the aggregate this registry measured; no buckets are reported`);
    for (const sample of family.samples.sort((a, b) => a.labels.localeCompare(b.labels))) {
      lines.push(`${name}${suffix}${sample.labels} ${sample.value}`);
    }
  }

  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
