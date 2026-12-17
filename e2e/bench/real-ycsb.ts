/**
 * Real YCSB benchmark against a real Raft cluster.
 *
 * The repository already ships a YCSB *simulator* (bench/raft-ycsb.ts) that
 * models Raft operations against an in-memory map. That measures nothing about
 * the implementation. This runner executes the same YCSB workload mixes against
 * three real node processes connected over mutual TLS, so the numbers include
 * consensus, fsync and serialisation cost end to end.
 *
 * Workload mixes (YCSB core, Cooper et al., 2010):
 *   A  50% read / 50% update        (session store)
 *   B  95% read /  5% update        (photo tagging)
 *   C 100% read                     (profile cache)
 *   D  95% read /  5% insert        (latest news)
 *   E  95% scan /  5% insert        (threaded discussions) — scan-as-read, degraded
 *   F  50% read / 50% read-modify-write (user database)
 *
 * Workload E is executed as scan-as-read (each scan maps to a single-key read)
 * and is emitted with a `degraded` marker plus a Markdown footnote; it is not
 * comparable to a native range-scan engine.
 *
 * Usage:
 *   tsx bench/real-ycsb.ts --workload A --records 1000 --ops 2000 --threads 8
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ChildNode,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnRaftNode,
  waitUntil,
} from '../harness/support';
import {
  annotateDegradation,
  degradedReasonOf,
  recordOutcome,
  renderYcsbTable,
  summarizeLatencies,
  type OpOutcome,
  type Workload,
  type YcsbResultRow,
} from './ycsb-report.js';
import { evaluateCorpus, loadCorpus, renderCorpusGate, type BenchmarkCorpus } from './corpus.js';

const MIX: Record<Workload, Array<{ op: 'read' | 'update' | 'insert' | 'rmw' | 'scan'; weight: number }>> = {
  A: [
    { op: 'read', weight: 0.5 },
    { op: 'update', weight: 0.5 },
  ],
  B: [
    { op: 'read', weight: 0.95 },
    { op: 'update', weight: 0.05 },
  ],
  C: [{ op: 'read', weight: 1 }],
  D: [
    { op: 'read', weight: 0.95 },
    { op: 'insert', weight: 0.05 },
  ],
  E: [
    { op: 'scan', weight: 0.95 },
    { op: 'insert', weight: 0.05 },
  ],
  F: [
    { op: 'read', weight: 0.5 },
    { op: 'rmw', weight: 0.5 },
  ],
};

const DESCRIPTION: Record<Workload, string> = {
  A: 'Update heavy (50/50 read/update)',
  B: 'Read mostly (95/5 read/update)',
  C: 'Read only (100% read)',
  D: 'Read latest (95/5 read/insert)',
  E: 'Short ranges (95/5 scan/insert) — scan-as-read, degraded',
  F: 'Read-modify-write (50/50 read/RMW)',
};

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function pickOp(workload: Workload, random: () => number): 'read' | 'update' | 'insert' | 'rmw' | 'scan' {
  const roll = random();
  let cumulative = 0;
  for (const entry of MIX[workload]) {
    cumulative += entry.weight;
    if (roll <= cumulative) return entry.op;
  }
  return MIX[workload][0]!.op;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Options {
  workload: Workload;
  records: number;
  ops: number;
  threads: number;
  nodes: number;
  /** PRNG seed shared by the workload mix, fixed by the corpus for comparability. */
  seed: number;
  /** Optional health threshold; when set, a run above it is marked invalid. */
  maxFailureRate?: number;
}

async function startCluster(nodes: number): Promise<{
  leader: () => ChildNode;
  all: ChildNode[];
  cleanup: () => Promise<void>;
}> {
  const certs = makeCertificates(nodes);
  const ports = await getFreePorts(nodes);
  const baseDir = makeTempDir('ycsb');

  const specs = Array.from({ length: nodes }, (_, i) => ({
    id: i + 1,
    host: '127.0.0.1',
    port: ports[i]!,
    dataDir: join(baseDir, `node-${i + 1}`),
    cert: certs.nodes[i]!,
    peers: [] as Array<{ id: number; host: string; port: number }>,
    electionTick: 10,
    heartbeatTick: 3,
  }));
  for (const spec of specs) {
    spec.peers = specs.filter((p) => p.id !== spec.id).map((p) => ({ id: p.id, host: p.host, port: p.port }));
  }

  const children = specs.map((spec) => spawnRaftNode(spec));
  await Promise.all(children.map((child) => child.waitForType('ready', 90_000)));

  const leaderHolder: { current: ChildNode | null } = { current: null };
  leaderHolder.current = await waitUntil(
    async () => {
      for (const child of children) {
        if (child.exited) continue;
        try {
          const status = await child.status<{ isLeader: boolean }>();
          if (status.isLeader) return child;
        } catch {
          // still electing
        }
      }
      return undefined;
    },
    60_000,
    'a leader',
    250,
  );

  return {
    leader: () => leaderHolder.current!,
    all: children,
    cleanup: async () => {
      await Promise.all(children.map((c) => c.terminate().catch(() => undefined)));
      removeTempDir(baseDir);
    },
  };
}

async function propose(leader: ChildNode, key: string, value: string): Promise<void> {
  leader.send({ cmd: 'propose', data: JSON.stringify({ key, value }) });
  await leader.waitFor((m) => m.type === 'proposed' || m.type === 'error', 30_000, `propose ${key}`);
}

async function read(leader: ChildNode, key: string): Promise<string | null> {
  leader.send({ cmd: 'read', key });
  const msg = await leader.waitFor((m) => m.type === 'read', 30_000, `read ${key}`);
  return (msg.data as { value: string | null }).value;
}

async function runWorkload(options: Options): Promise<
  YcsbResultRow & {
    nodes: number;
    records: number;
    threads: number;
    loadSeconds: number;
    runSeconds: number;
    commitIndex: number;
  }
> {
  const cluster = await startCluster(options.nodes);
  try {
    const leader = cluster.leader();
    const random = mulberry32(options.seed);

    // ── Load phase ──
    const loadStart = Date.now();
    for (let i = 0; i < options.records; i++) {
      await propose(leader, `user${i}`, JSON.stringify({ field0: `value-${i}` }));
    }
    const loadMs = Date.now() - loadStart;

    // ── Run phase ──
    const outcomes: OpOutcome[] = [];
    let inserts = options.records;

    const worker = async (): Promise<void> => {
      const localRandom = mulberry32(Math.floor(random() * 1e9));
      for (let i = 0; i < Math.floor(options.ops / options.threads); i++) {
        const key = `user${Math.floor(localRandom() * options.records)}`;
        const op = pickOp(options.workload, localRandom);
        const started = process.hrtime.bigint();
        let ok = true;
        try {
          if (op === 'read' || op === 'scan') {
            await read(leader, key);
          } else if (op === 'rmw') {
            const current = await read(leader, key);
            await propose(leader, key, JSON.stringify({ field0: `${current ?? ''}-rmw` }));
          } else {
            const target = op === 'insert' ? `user${inserts++}` : key;
            await propose(leader, target, JSON.stringify({ field0: `v-${Date.now()}` }));
          }
        } catch {
          ok = false;
        }
        outcomes.push(recordOutcome(ok, Number(process.hrtime.bigint() - started) / 1e6));
      }
    };

    const runStart = Date.now();
    await Promise.all(Array.from({ length: options.threads }, () => worker()));
    const runMs = Date.now() - runStart;

    const summary = summarizeLatencies(
      outcomes,
      options.maxFailureRate === undefined ? {} : { maxFailureRate: options.maxFailureRate },
    );
    const round2 = (n: number): number => Number(n.toFixed(2));

    return annotateDegradation(
      {
        workload: options.workload,
        description: DESCRIPTION[options.workload],
        nodes: options.nodes,
        records: options.records,
        operations: summary.totalOps,
        threads: options.threads,
        loadSeconds: Number((loadMs / 1000).toFixed(2)),
        runSeconds: Number((runMs / 1000).toFixed(2)),
        throughputOpsPerSec: Number(((summary.totalOps / runMs) * 1000).toFixed(1)),
        latencyMs: {
          p50: round2(summary.successLatencyMs.p50),
          p95: round2(summary.successLatencyMs.p95),
          p99: round2(summary.successLatencyMs.p99),
          max: round2(summary.successLatencyMs.max),
        },
        failedOps: summary.failedCount,
        failureRate: Number(summary.failureRate.toFixed(4)),
        ...(summary.failedLatencyMs
          ? {
              failedLatencyMs: {
                p50: round2(summary.failedLatencyMs.p50),
                p95: round2(summary.failedLatencyMs.p95),
                p99: round2(summary.failedLatencyMs.p99),
                max: round2(summary.failedLatencyMs.max),
              },
            }
          : {}),
        ...(options.maxFailureRate !== undefined
          ? { valid: summary.valid, ...(summary.invalidReason ? { invalidReason: summary.invalidReason } : {}) }
          : {}),
        commitIndex: (await leader.status<{ commitIndex: number }>()).commitIndex,
      },
      options.workload,
    );
  } finally {
    await cluster.cleanup();
  }
}

async function main(): Promise<void> {
  const corpusPath = arg('corpus', '');
  const corpus: BenchmarkCorpus | undefined = corpusPath === '' ? undefined : loadCorpus(corpusPath);
  const gateRequested = process.argv.includes('--gate');
  if (gateRequested && corpus === undefined) {
    process.stderr.write('--gate requires --corpus <path>\n');
    process.exit(2);
  }

  const workloadArg = arg('workload', '');
  const workloads = (workloadArg === '' ? (corpus ? corpus.workloads.join(',') : 'A') : workloadArg).split(
    ',',
  ) as Workload[];
  const rawThreshold = arg('max-failure-rate', '');
  const parsedThreshold = rawThreshold === '' ? undefined : Number(rawThreshold);
  const maxFailureRate =
    parsedThreshold !== undefined && Number.isFinite(parsedThreshold)
      ? parsedThreshold
      : corpus?.thresholds.maxFailureRate;
  const options: Omit<Options, 'workload'> = {
    records: Number(arg('records', String(corpus?.records ?? 200))),
    ops: Number(arg('ops', String(corpus?.operations ?? 600))),
    threads: Number(arg('threads', String(corpus?.threads ?? 4))),
    nodes: Number(arg('nodes', String(corpus?.nodes ?? 3))),
    seed: Number(arg('seed', String(corpus?.seed ?? 0x5eed))),
    ...(maxFailureRate !== undefined && Number.isFinite(maxFailureRate) ? { maxFailureRate } : {}),
  };

  const results: YcsbResultRow[] = [];
  for (const workload of workloads) {
    const caveat = degradedReasonOf(workload);
    process.stderr.write(
      `\n▶ YCSB workload ${workload} — ${DESCRIPTION[workload]}${caveat ? `\n  ⚠ ${caveat}` : ''}\n`,
    );
    results.push(await runWorkload({ ...options, workload }));
  }

  const gate = corpus !== undefined && gateRequested ? evaluateCorpus(corpus, results) : undefined;
  const outDir = join(process.cwd(), 'bench-results');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(outDir, `real-ycsb-${stamp}.json`);
  writeFileSync(
    file,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        options,
        ...(corpus !== undefined
          ? {
              corpus: {
                name: corpus.name,
                version: corpus.version,
                seed: corpus.seed,
                thresholds: corpus.thresholds,
              },
            }
          : {}),
        ...(gate !== undefined ? { gate } : {}),
        results,
      },
      null,
      2,
    ),
  );

  console.log('\n## Real YCSB against a 3-node Raft cluster (mTLS)\n');
  console.log(renderYcsbTable(results));
  if (gate !== undefined) {
    console.log('');
    console.log(renderCorpusGate(gate, corpus));
  }
  console.log(`\nRaw results: ${file}`);
  if (gate !== undefined && !gate.ok) {
    process.exitCode = 1;
  }
}

await main();
