/**
 * Benchmark history: append a night's rows and render a chart with thresholds.
 *
 * The nightly workflow restores the previous history JSON from the Actions cache,
 * appends this run's rows, writes the chart and summary, and saves the file back.
 * Keeping the data and the renderer here means the chart can be regenerated
 * deterministically from the JSON artifact without re-running the benchmark.
 */

import { existsSync, readFileSync } from 'node:fs';
import type { Workload, YcsbResultRow } from './ycsb-report.js';

export const HISTORY_VERSION = 1;
/** Points kept per workload; enough for a month of nightly runs. */
export const MAX_POINTS_PER_WORKLOAD = 30;

export interface HistoryPoint {
  timestamp: string;
  runId?: string;
  workload: Workload;
  throughputOpsPerSec: number;
  p95LatencyMs: number;
  failureRate: number;
}

export interface HistoryFile {
  version: number;
  points: HistoryPoint[];
}

export interface HistoryRun {
  timestamp: string;
  runId?: string;
  results: readonly YcsbResultRow[];
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validate a history document loaded from disk. */
export function validateHistory(raw: unknown): HistoryFile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('history: expected an object');
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== HISTORY_VERSION) {
    throw new Error(`history version: expected ${HISTORY_VERSION}, got ${String(value.version)}`);
  }
  if (!Array.isArray(value.points)) {
    throw new Error('history points: expected an array');
  }
  const points: HistoryPoint[] = value.points.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`history points[${index}]: expected an object`);
    }
    const p = item as Record<string, unknown>;
    if (typeof p.timestamp !== 'string' || p.timestamp === '') {
      throw new Error(`history points[${index}].timestamp: expected a non-empty string`);
    }
    if (typeof p.workload !== 'string' || !['A', 'B', 'C', 'D', 'E', 'F'].includes(p.workload)) {
      throw new Error(`history points[${index}].workload: expected one of A-F`);
    }
    if (!isFiniteNumber(p.throughputOpsPerSec) || !isFiniteNumber(p.p95LatencyMs) || !isFiniteNumber(p.failureRate)) {
      throw new Error(`history points[${index}]: metrics must be finite numbers`);
    }
    if (p.runId !== undefined && typeof p.runId !== 'string') {
      throw new Error(`history points[${index}].runId: expected a string when present`);
    }
    return {
      timestamp: p.timestamp,
      ...(p.runId !== undefined ? { runId: p.runId } : {}),
      workload: p.workload as Workload,
      throughputOpsPerSec: p.throughputOpsPerSec,
      p95LatencyMs: p.p95LatencyMs,
      failureRate: p.failureRate,
    };
  });
  return { version: HISTORY_VERSION, points };
}

/** Load a history file, treating an absent file as an empty history. */
export function loadHistory(path: string): HistoryFile {
  if (!existsSync(path)) return { version: HISTORY_VERSION, points: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`history ${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return validateHistory(parsed);
}

/** Append one run's rows, keeping the newest `maxPoints` per workload. */
export function appendHistory(existing: unknown, run: HistoryRun, maxPoints = MAX_POINTS_PER_WORKLOAD): HistoryFile {
  if (!Number.isInteger(maxPoints) || maxPoints < 1) {
    throw new Error('history maxPoints: expected a positive integer');
  }
  if (typeof run.timestamp !== 'string' || run.timestamp === '') {
    throw new Error('history run timestamp: expected a non-empty string');
  }
  const base =
    existing === undefined || existing === null ? { version: HISTORY_VERSION, points: [] } : validateHistory(existing);
  const added: HistoryPoint[] = [];
  for (const row of run.results) {
    if (
      !isFiniteNumber(row.throughputOpsPerSec) ||
      !isFiniteNumber(row.latencyMs?.p95) ||
      (row.failureRate !== undefined && !isFiniteNumber(row.failureRate))
    ) {
      throw new Error(`history result ${row.workload}: metrics must be finite numbers`);
    }
    const operations = row.operations;
    const failureRate =
      row.failureRate ??
      (isFiniteNumber(row.failedOps) && isFiniteNumber(operations) && operations > 0 ? row.failedOps / operations : 0);
    added.push({
      timestamp: run.timestamp,
      ...(run.runId !== undefined ? { runId: run.runId } : {}),
      workload: row.workload,
      throughputOpsPerSec: row.throughputOpsPerSec,
      p95LatencyMs: row.latencyMs.p95,
      failureRate,
    });
  }

  const all = [...base.points, ...added];
  const byWorkload = new Map<string, HistoryPoint[]>();
  for (const point of all) {
    const list = byWorkload.get(point.workload) ?? [];
    list.push(point);
    byWorkload.set(point.workload, list);
  }
  const kept: HistoryPoint[] = [];
  for (const workload of ['A', 'B', 'C', 'D', 'E', 'F']) {
    const list = byWorkload.get(workload) ?? [];
    kept.push(...list.slice(-maxPoints));
  }
  return { version: HISTORY_VERSION, points: kept };
}

export interface HistoryThresholds {
  workloads: Record<string, { maxP95LatencyMs: number; minThroughputOpsPerSec: number }>;
}

function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/**
 * Render one small panel per workload plotting p95 latency over runs, with the
 * corpus ceiling as a dashed line. SVG is self-contained so it can be attached
 * to the workflow artifact and previewed without JavaScript.
 */
export function renderHistoryChart(history: HistoryFile, thresholds?: HistoryThresholds): string {
  const workloads: Workload[] = ['A', 'B', 'C', 'D', 'E', 'F'];
  const panelWidth = 230;
  const panelHeight = 130;
  const cols = 3;
  const rows = 2;
  const width = panelWidth * cols;
  const height = panelHeight * rows + 20;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="YCSB p95 latency history with regression thresholds">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    '<style>text{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;fill:#1f2937}.muted{fill:#6b7280}.line{fill:none;stroke-width:1.5}.threshold{stroke:#dc2626;stroke-width:1;stroke-dasharray:3 3}.axis{stroke:#d1d5db;stroke-width:1}</style>',
  ];
  const colors: Record<string, string> = {
    A: '#2563eb',
    B: '#059669',
    C: '#7c3aed',
    D: '#d97706',
    E: '#0891b2',
    F: '#be185d',
  };

  workloads.forEach((workload, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const x0 = col * panelWidth + 12;
    const y0 = row * panelHeight + 22;
    const plotW = panelWidth - 24;
    const plotH = panelHeight - 46;
    const points = history.points.filter((point) => point.workload === workload);
    const ceiling = thresholds?.workloads[workload]?.maxP95LatencyMs;
    const maxValue = Math.max(1, ceiling ?? 0, ...points.map((point) => point.p95LatencyMs));
    parts.push(`<text x="${x0}" y="${y0 - 8}">${workload} p95 ms${ceiling ? ` (limit ${ceiling})` : ''}</text>`);
    parts.push(`<rect x="${x0}" y="${y0}" width="${plotW}" height="${plotH}" fill="#f9fafb" stroke="#e5e7eb"/>`);
    parts.push(`<line class="axis" x1="${x0}" y1="${y0 + plotH}" x2="${x0 + plotW}" y2="${y0 + plotH}"/>`);

    if (ceiling !== undefined) {
      const y = y0 + plotH - (ceiling / maxValue) * plotH;
      parts.push(`<line class="threshold" x1="${x0}" y1="${y.toFixed(2)}" x2="${x0 + plotW}" y2="${y.toFixed(2)}"/>`);
    }

    if (points.length === 0) {
      parts.push(`<text class="muted" x="${x0 + 8}" y="${y0 + 18}">no history yet</text>`);
      return;
    }
    const coordinates = points.map((point, pointIndex) => {
      const x = points.length === 1 ? x0 + plotW / 2 : x0 + (pointIndex / (points.length - 1)) * plotW;
      const y = y0 + plotH - (point.p95LatencyMs / maxValue) * plotH;
      return [Number(x.toFixed(2)), Number(y.toFixed(2))] as const;
    });
    parts.push(
      `<polyline class="line" stroke="${colors[workload] ?? '#111827'}" points="${coordinates.map(([x, y]) => `${x},${y}`).join(' ')}"/>`,
    );
    const last = coordinates[coordinates.length - 1]!;
    parts.push(`<circle cx="${last[0]}" cy="${last[1]}" r="2.5" fill="${colors[workload] ?? '#111827'}"/>`);
    const latest = points[points.length - 1]!;
    parts.push(
      `<text class="muted" x="${x0 + 4}" y="${y0 + plotH - 4}">latest ${latest.p95LatencyMs.toFixed(2)} ms</text>`,
    );
  });

  parts.push(
    `<text class="muted" x="12" y="${height - 6}">${escapeXml(`last ${Math.max(0, ...workloads.map((w) => history.points.filter((p) => p.workload === w).length))} run(s) per workload; dashed line = corpus p95 ceiling`)}</text>`,
  );
  parts.push('</svg>');
  return parts.join('\n');
}

/** Markdown summary of the latest point per workload and its threshold status. */
export function renderHistoryMarkdown(history: HistoryFile, thresholds?: HistoryThresholds): string {
  const lines = [
    '## Nightly YCSB history',
    '',
    '| Workload | Latest run | Throughput (ops/s) | p95 (ms) | Failure rate | p95 limit | Status |',
    '|----------|------------|-------------------:|---------:|-------------:|----------:|--------|',
  ];
  for (const workload of ['A', 'B', 'C', 'D', 'E', 'F'] as Workload[]) {
    const points = history.points.filter((point) => point.workload === workload);
    const latest = points[points.length - 1];
    if (!latest) {
      lines.push(`| ${workload} | — | — | — | — | — | no data |`);
      continue;
    }
    const limit = thresholds?.workloads[workload]?.maxP95LatencyMs;
    const minThroughput = thresholds?.workloads[workload]?.minThroughputOpsPerSec;
    const status =
      limit === undefined
        ? 'n/a'
        : latest.p95LatencyMs <= limit && (minThroughput === undefined || latest.throughputOpsPerSec >= minThroughput)
          ? 'pass'
          : 'FAIL';
    lines.push(
      `| ${workload} | ${latest.timestamp}${latest.runId ? ` (${latest.runId})` : ''} | ${latest.throughputOpsPerSec.toFixed(1)} | ${latest.p95LatencyMs.toFixed(2)} | ${latest.failureRate.toFixed(4)} | ${limit ?? '—'} | ${status} |`,
    );
  }
  lines.push('', 'Chart: `ycsb-history.svg` (uploaded with the benchmark artifacts).');
  return lines.join('\n');
}
