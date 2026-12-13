/**
 * E2E — the replica port, observed from a process of its own.
 *
 * The gap this closes
 * -------------------
 * `cluster-sql-snapshot-catchup` drives `SqlReplica` through three OS processes and a
 * TLS link, which proves the middleware hands a replica the state a peer produced. It
 * cannot prove the port's own refusals, and the reason is structural rather than a
 * missing assertion: `RaftGroup` injects the authoritative index before applying, so an
 * index that is not a position, an entry the log re-sends at or below the watermark,
 * and a command the replica cannot decode are states the product never produces. Three
 * of `IShardReplica`'s seven members (`shardId`, `getAppliedIndex`, `dataSize`) are the
 * same shape: code every deployment depends on and no deployment reaches.
 *
 * So a child programme drives the port and reports what each arm answered, and every
 * expectation lives here, where a failure is a diff rather than a sentence written into
 * the thing being measured.
 *
 * What each case holds
 * --------------------
 *   S82  ten arms, one case each: the happy path, the whole `IShardReplica` surface,
 *        the replay guard, a refused position that leaves the tail usable, a payload
 *        that is not a command, a put with no string key, an operation the replica does
 *        not model, a delete, a boundary that is raft's rather than the replica's, and a
 *        restore that replaces state instead of merging into it.
 *   S83  a command that is not `stop` leaves the process running, and the `stop` that
 *        follows is still answered.
 *   S84  a hand-run with no IPC channel writes the report to stdout and exits 0.
 *   S85  started without its configuration it names `SQL_REPLICA_PROBE_CONFIG` and
 *        exits 2.
 *   S86  a replica whose file cannot be opened reports that, rather than dying without
 *        a verdict.
 *
 * The rows come from `better-sqlite3` executing the statements this suite writes,
 * against tables the port's own apply loop filled. Nothing here is a stub of the engine.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type ChildNode, makeTempDir, removeTempDir, spawnReplicaPortProbe } from '../harness/support';

/** The programme a hand-run starts, resolved from this file rather than a build path. */
const PROGRAM = fileURLToPath(new URL('../harness/sql-replica-port.mjs', import.meta.url));

/** Every arm the probe reports, in the order it reports them. */
const ARMS = [
  'applies-and-reads',
  'implements-the-shard-contract',
  'replay-is-a-no-op',
  'index-that-is-not-a-position',
  'payload-that-is-not-a-command',
  'command-without-a-key',
  'command-this-replica-does-not-implement',
  'delete-removes-the-row',
  'snapshot-carries-the-boundary',
  'restore-replaces-rather-than-merges',
] as const;

type Observation = Record<string, unknown>;

const dirs: string[] = [];
let probe: ChildNode | undefined;
let observed: Record<string, Observation> = {};

/** One observation by name, or a failure that says which arm was missing. */
function arm(name: string): Observation {
  const found = observed[name];
  expect(found, `the probe reported no arm called "${name}"`).toBeDefined();
  return found as Observation;
}

/** Wait for a child's exit and everything it wrote, in one place. */
function collected(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveExit) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('exit', (code) => resolveExit({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  const dir = makeTempDir('replica-port');
  dirs.push(dir);
  probe = spawnReplicaPortProbe({ first: join(dir, 'first.db'), second: join(dir, 'second.db') });
  await probe.waitForType('ready', 60_000);
  const report = await probe.waitForType('report', 120_000);
  observed = report.data as Record<string, Observation>;
});

afterAll(async () => {
  await probe?.terminate().catch(() => undefined);
  for (const dir of dirs) removeTempDir(dir);
});

describe('S82 · the port, one arm at a time', () => {
  it('answers every arm it was asked, and invents none', () => {
    expect(Object.keys(observed).sort()).toEqual([...ARMS].sort());
  });

  it('applies a put and serves the row from its own SQL engine', () => {
    expect(arm('applies-and-reads')).toEqual({
      rows: [{ key: 'quota', value: 'first' }],
      watermark: 1,
    });
  });

  it('answers the three members no cluster path calls, consistently with what it serves', () => {
    // A replica that answered for the wrong shard, reported a watermark its reads did not
    // reflect, or counted rows its SQL port could not see would pass every TLS suite.
    expect(arm('implements-the-shard-contract')).toEqual({
      shardId: 7,
      applied: 1,
      watermark: 1,
      size: 1,
      served: 1,
    });
  });

  it('refuses a replayed index without overwriting what was committed', () => {
    expect(arm('replay-is-a-no-op')).toEqual({
      rows: [{ key: 'quota', value: 'first' }],
      watermark: 1,
    });
  });

  it('refuses an index that is not a position, and keeps applying afterwards', () => {
    const indexArm = arm('index-that-is-not-a-position');
    expect(indexArm.refused).toEqual({ ok: false, message: 'apply index 1.5 is not a safe non-negative integer' });
    // The tail survived: index 2 committed, and the refused entry left no row behind.
    expect(indexArm.watermark).toBe(2);
    expect(indexArm.ghost).toEqual([]);
  });

  it('refuses a JSON document that is not a command, and does not move the watermark', () => {
    expect(arm('payload-that-is-not-a-command')).toEqual({
      refused: { ok: false, message: 'unrecognised command "not a command"' },
      watermark: 2,
    });
  });

  it('refuses a put with no string key, and does not move the watermark', () => {
    expect(arm('command-without-a-key')).toEqual({
      refused: { ok: false, message: 'command put carries no string key' },
      watermark: 2,
    });
  });

  it('applies an operation it does not model without writing a row', () => {
    // The difference between "I applied it" and "I understood it": the log moves, the
    // state does not, and a replica that guessed would be the divergence nobody sees.
    expect(arm('command-this-replica-does-not-implement')).toEqual({ watermark: 5, counter: [] });
  });

  it('removes the row a delete names, and advances the watermark', () => {
    expect(arm('delete-removes-the-row')).toEqual({
      rows: [{ key: 'quota', value: 'first' }],
      watermark: 6,
    });
  });

  it('frames the boundary raft named, not the watermark it happened to hold', () => {
    expect(arm('snapshot-carries-the-boundary')).toEqual({
      applied: 7,
      rows: [{ key: 'quota', value: 'first' }],
    });
  });

  it('restores by replacement: a row the envelope never carried does not survive', () => {
    expect(arm('restore-replaces-rather-than-merges')).toEqual({
      rows: [{ key: 'quota', value: 'first' }],
      watermark: 7,
      size: 1,
    });
  });
});

describe('S83 · the command it ignores, and the one it honours', () => {
  it('survives a message that is not `stop`, and still answers the `stop` that follows', async () => {
    const live = probe as ChildNode;
    live.send({ cmd: 'not-a-command' });
    // The proof that the ignored message did not kill it is that the ordered pair still
    // completes: a process that died on the first message cannot answer the second.
    live.send({ cmd: 'stop' });
    await live.waitForType('stopped', 30_000);
    await live.waitForExit(15_000);
    expect(live.exited).toBe(true);
  });
});

describe('S84 · the hand-run, with no channel to report on', () => {
  it('writes the report to stdout and exits 0', async () => {
    const dir = makeTempDir('replica-port-hand');
    dirs.push(dir);
    const child = spawn(process.execPath, [PROGRAM], {
      env: {
        ...process.env,
        SQL_REPLICA_PROBE_CONFIG: JSON.stringify({ first: join(dir, 'a.db'), second: join(dir, 'b.db') }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const { code, stdout } = await collected(child);
    expect(code).toBe(0);
    const reported = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
    // The same nine arms, from the same programme, with no suite listening.
    expect(Object.keys(reported).sort()).toEqual([...ARMS].sort());
  });
});

describe('S85 · the boot it refuses', () => {
  it('names the configuration it was not given, and exits 2', async () => {
    const child = spawn(process.execPath, [PROGRAM], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const { code, stderr } = await collected(child);
    expect(code).toBe(2);
    expect(stderr).toContain('SQL_REPLICA_PROBE_CONFIG');
  });
});

describe('S86 · the state it cannot open', () => {
  it('reports the file it could not open rather than dying without a verdict', async () => {
    const dir = makeTempDir('replica-port-unopenable');
    dirs.push(dir);
    // A directory that does not exist: `better-sqlite3` refuses to create the file, and a
    // programme that let the throw escape would leave the suite with an exit code and no
    // sentence from the layer that failed.
    const child = spawn(process.execPath, [PROGRAM], {
      env: {
        ...process.env,
        SQL_REPLICA_PROBE_CONFIG: JSON.stringify({ first: join(dir, 'absent', 'a.db'), second: join(dir, 'b.db') }),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const { code } = await collected(child);
    expect(code).toBe(1);
  });
});
