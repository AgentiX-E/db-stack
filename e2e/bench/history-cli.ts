/**
 * Append one benchmark run to the nightly history and render its summary.
 *
 * Usage:
 *   tsx bench/history-cli.ts --run bench-results/real-ycsb-*.json \
 *     --history bench-results/ycsb-history.json --chart bench-results/ycsb-history.svg \
 *     --summary bench-results/ycsb-history.md --corpus bench/corpus.json \
 *     --run-id "$GITHUB_RUN_ID" --timestamp "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appendHistory, loadHistory, renderHistoryChart, renderHistoryMarkdown } from './history.js';
import { loadCorpus, type BenchmarkCorpus } from './corpus.js';
import type { YcsbResultRow } from './ycsb-report.js';

function arg(name: string, fallback = ''): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function latestRunFile(): string {
  const dir = join(process.cwd(), 'bench-results');
  const files = readdirSync(dir)
    .filter((name) => /^real-ycsb-.*\.json$/.test(name))
    .sort();
  if (files.length === 0) throw new Error(`no run JSON found in ${dir}; pass --run`);
  return join(dir, files[files.length - 1]!);
}

const runPath = arg('run') || latestRunFile();
const historyPath = arg('history', 'bench-results/ycsb-history.json');
const chartPath = arg('chart', 'bench-results/ycsb-history.svg');
const summaryPath = arg('summary', 'bench-results/ycsb-history.md');
const corpusArg = arg('corpus', 'bench/corpus.json');
const corpus: BenchmarkCorpus | undefined = existsSync(corpusArg) ? loadCorpus(corpusArg) : undefined;
const timestamp = arg('timestamp', new Date().toISOString());
const runId = arg('run-id', process.env['GITHUB_RUN_ID'] ?? '');

const raw = JSON.parse(readFileSync(runPath, 'utf8')) as { results?: YcsbResultRow[]; generatedAt?: string };
if (!Array.isArray(raw.results)) throw new Error(`${runPath} has no results array`);
const history = appendHistory(loadHistory(historyPath), {
  timestamp: raw.generatedAt ?? timestamp,
  ...(runId !== '' ? { runId } : {}),
  results: raw.results,
});

for (const file of [historyPath, chartPath, summaryPath]) mkdirSync(dirname(file), { recursive: true });
writeFileSync(historyPath, JSON.stringify(history, null, 2));
const thresholds = corpus
  ? {
      workloads: Object.fromEntries(
        Object.entries(corpus.thresholds.workloads).map(([workload, threshold]) => [
          workload,
          {
            maxP95LatencyMs: threshold.maxP95LatencyMs,
            minThroughputOpsPerSec: threshold.minThroughputOpsPerSec,
          },
        ]),
      ),
    }
  : undefined;
writeFileSync(chartPath, renderHistoryChart(history, thresholds));
const summary = renderHistoryMarkdown(history, thresholds);
writeFileSync(summaryPath, summary);
process.stdout.write(`${summary}\n`);
