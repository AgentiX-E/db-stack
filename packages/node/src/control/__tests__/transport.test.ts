/**
 * The two pure pieces of the control transport: problem documents and the
 * Prometheus exposition.
 *
 * They are tested apart from the server because every refusal in the server is
 * shaped by `problem()`, and every scrape is shaped by `renderPrometheus()`;
 * a defect in either would otherwise be attributed to routing.
 */

import { describe, expect, it } from 'vitest';
import { isControlProblem, problem } from '../server/Problem.js';
import { renderPrometheus } from '../server/prometheus.js';
import type { MetricsSnapshot } from '../../core/types.js';

describe('problem documents', () => {
  it('carries the code, the status and a human title', () => {
    expect(problem('E_SCOPE_DENIED', 403, 'needs admin')).toEqual({
      type: 'about:blank',
      title: 'Insufficient scope',
      status: 403,
      code: 'E_SCOPE_DENIED',
      detail: 'needs admin',
    });
  });

  it('adds the request instance when it is known', () => {
    const document = problem('E_UNKNOWN_ENDPOINT', 404, 'nowhere', '/control/nope');
    expect(document.instance).toBe('/control/nope');
    expect(problem('E_UNKNOWN_ENDPOINT', 404, 'nowhere').instance).toBeUndefined();
  });

  it('recognises its own documents and rejects look-alikes', () => {
    expect(isControlProblem(problem('E_PROTOCOL', 400, 'bad'))).toBe(true);
    expect(isControlProblem(null)).toBe(false);
    expect(isControlProblem('E_PROTOCOL')).toBe(false);
    expect(isControlProblem({ code: 'E_PROTOCOL' })).toBe(false);
    expect(isControlProblem({ code: 'E_PROTOCOL', status: 400, title: 'x' })).toBe(false);
  });
});

describe('the Prometheus exposition', () => {
  const snapshot: MetricsSnapshot = {
    capturedAt: 1,
    points: [
      { name: 'writes_total', type: 'counter', value: 12, labels: [{ key: 'group', value: 'g1' }], timestamp: 1 },
      { name: 'writes_total', type: 'counter', value: 3, labels: [{ key: 'group', value: 'g0' }], timestamp: 1 },
      { name: 'queue_depth', type: 'gauge', value: 4, labels: [], timestamp: 1 },
      { name: 'apply_seconds', type: 'histogram', value: 0.5, labels: [{ key: 'le', value: 'inf' }], timestamp: 1 },
      { name: 'render_seconds', type: 'summary', value: 0.25, labels: [], timestamp: 1 },
    ],
  };

  it('prints one TYPE line per family, before its samples', () => {
    const text = renderPrometheus(snapshot);
    const lines = text.split('\n');
    expect(lines[0]).toBe('# TYPE apply_seconds histogram');
    expect(lines.indexOf('# TYPE queue_depth gauge')).toBeLessThan(lines.indexOf('queue_depth 4'));
    // One TYPE per family, not one per sample.
    expect(lines.filter((line) => line === '# TYPE writes_total counter')).toHaveLength(1);
  });

  it('sorts families by name and samples by label set, so a scrape is stable', () => {
    const lines = renderPrometheus(snapshot)
      .split('\n')
      .filter((line) => line.startsWith('writes_total{'));
    expect(lines).toEqual(['writes_total{group="g0"} 3', 'writes_total{group="g1"} 12']);
  });

  it('omits the braces for a metric with no labels', () => {
    expect(renderPrometheus(snapshot)).toContain('\nqueue_depth 4\n');
  });

  it('reports a histogram aggregate as a sum and says so, rather than inventing buckets', () => {
    const text = renderPrometheus(snapshot);
    expect(text).toContain('# NOTE apply_seconds_sum carries the aggregate');
    expect(text).toContain('apply_seconds_sum{le="inf"} 0.5');
    expect(text).toContain('render_seconds_sum 0.25');
  });

  it('escapes backslashes, quotes and newlines in a label value', () => {
    const text = renderPrometheus({
      capturedAt: 1,
      points: [{ name: 'm', type: 'gauge', value: 1, labels: [{ key: 'k', value: 'a\\b"c\nd' }], timestamp: 1 }],
    });
    expect(text).toContain('m{k="a\\\\b\\"c\\nd"} 1');
  });

  it('renders nothing for an empty snapshot', () => {
    expect(renderPrometheus({ capturedAt: 1, points: [] })).toBe('');
  });

  it('keeps the input order of two samples that carry the same label set', () => {
    // Merged snapshots legitimately repeat a family with identical labels; the
    // comparator must be a total order and leave the pair untouched.
    const text = renderPrometheus({
      capturedAt: 1,
      points: [
        { name: 'm', type: 'gauge', value: 1, labels: [{ key: 'a', value: '1' }], timestamp: 1 },
        { name: 'm', type: 'gauge', value: 2, labels: [{ key: 'a', value: '1' }], timestamp: 2 },
      ],
    });
    expect(text).toBe('# TYPE m gauge\nm{a="1"} 1\nm{a="1"} 2\n');
  });
});
