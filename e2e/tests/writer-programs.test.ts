/**
 * E2E — the two writer programs, driven to every answer they have.
 *
 * What this suite is for
 * ----------------------
 * `change-writer.mjs` and `audit-writer.mjs` are the harness processes that *produce*
 * the evidence the rest of the suite consumes: one appends to a change log and fsyncs
 * each record, the other appends to the store's own audit trail. Other suites boot them
 * and use them, so what they measure is the happy path — the campaign read 74.28 % and
 * 75.00 % statements — and the half that is missing is the half an operator meets:
 *
 *   a writer with no configuration      a supervisor that lost its environment must not
 *                                       start a process that fails somewhere else.
 *   a write the medium refuses          "the disk said no" has to reach the parent as a
 *                                       named refusal, not a silent stall.
 *   a log that cannot be created        the failure is at boot, and the exit code says so.
 *   SIGTERM                             what a container runtime sends, and what has to
 *                                       be a clean 0 rather than a kill.
 *   a message without a command         ignored, so an unrelated IPC message cannot end
 *                                       the process that holds the log.
 *
 * Each case runs its own process and ends it through the path it asserts — a `stop`, a
 * signal, or a refusal — because a child that is `SIGKILL`ed at teardown writes no V8
 * dump, and the measurement would then be a property of the teardown rather than of the
 * answers. That is the same lesson `face-standalone-control.test.ts` records, and it is
 * why these cases exist at all rather than being folded into the suites that use them.
 *
 * Nothing is stubbed: the log is a file this process `fsync`s, the trail is the store's
 * own on-disk format, and the refusals are produced by real filesystem failures
 * (`ENOTDIR` under a regular file, a directory removed while the writer holds it).
 *
 * Acceptance criteria:
 *   AC-W1  a change writer started without its configuration refuses, naming it
 *   AC-W2  a change writer answers `status`, and its two counters follow its writes
 *   AC-W3  a message without a command is ignored, and the writer keeps serving
 *   AC-W4  a record the log refuses answers `error`, consumes no position, and the
 *          writer stays alive
 *   AC-W5  SIGTERM ends a change writer with 0
 *   AC-W6  a log that cannot be created is a named fatal, exit 1
 *   AC-W7  an audit writer started without its configuration refuses, naming it
 *   AC-W8  an audit writer answers `status` and `stop`, and its entries reach the disk
 *   AC-W9  a message without a command is ignored, and the writer keeps serving
 *   AC-W10 a trail the disk refuses is a fatal error, exit 1
 *   AC-W11 a store that cannot be created is a named fatal, exit 1
 *   AC-W12 a writer with no parent channel still reports its boot failure on stderr
 */

import { afterAll, describe, expect, it } from 'vitest';
import { spawn, type StdioOptions } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ChildNode, makeTempDir, removeTempDir, waitUntil } from '../harness/support';

const dirs: string[] = [];
const children: ChildNode[] = [];

afterAll(async () => {
  // `terminate()`, not SIGKILL: every case below ends its writer through the path it
  // asserts, and a teardown that killed the rest would delete the dumps that measured
  // those paths.
  for (const child of children) if (!child.exited) await child.terminate().catch(() => undefined);
  for (const dir of dirs) removeTempDir(dir);
});

/** Absolute path of a harness program. */
function program(name: string): string {
  return fileURLToPath(new URL(`../harness/${name}`, import.meta.url));
}

/**
 * Start a writer with `config`, or with the variable deleted when `config` is absent.
 *
 * The absent case is the reason this helper exists rather than a `spawn*` function in
 * `support.ts`: those always set the variable, so "the environment did not carry it" —
 * the state a supervisor produces when it starts a process from a stripped environment —
 * cannot be expressed through them. `ipc: false` is the other state they cannot express:
 * a program started by hand, with no parent channel to answer to.
 */
function startWriter(
  programName: string,
  label: string,
  variable: string,
  config?: unknown,
  options: { ipc?: boolean } = {},
): ChildNode {
  const env = { ...process.env };
  delete env[variable];
  if (config !== undefined) env[variable] = JSON.stringify(config);
  // `ipc` is what makes the writer addressable. A program started by hand has no
  // parent channel, and that is the state the two "no parent" cases assert.
  const stdio: StdioOptions = options.ipc === false ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'ipc'];
  const child = new ChildNode(label, spawn(process.execPath, [program(programName)], { env, stdio }));
  children.push(child);
  return child;
}

/** A temporary directory this suite owns, removed after it. */
function tempDir(label: string): string {
  const dir = makeTempDir(label);
  dirs.push(dir);
  return dir;
}

describe('the change log writer — its own process, its own answers', () => {
  it('AC-W1: no CHANGE_WRITER_CONFIG exits 2, naming it', async () => {
    const writer = startWriter('change-writer.mjs', 'writer-unconfigured', 'CHANGE_WRITER_CONFIG');
    await waitUntil(async () => writer.exited, 20_000, 'the writer to refuse its boot');
    expect(writer.exitStatus).toBe(2);
    expect(writer.stderrTail.join('\n')).toContain('CHANGE_WRITER_CONFIG missing');
    // Nothing was opened: a refusal that leaves a directory behind is a refusal an
    // operator has to clean up, and the second start then reads a log it never wrote.
    expect(writer.messages).toHaveLength(0);
  });

  it('AC-W2: status answers, and both counters follow the writes', async () => {
    const dir = tempDir('writer-status');
    const writer = startWriter('change-writer.mjs', 'writer-status', 'CHANGE_WRITER_CONFIG', {
      dir,
      table: 'orders',
      nodeId: 'east',
    });
    const ready = await writer.waitForType('ready', 30_000);
    expect(ready.data).toMatchObject({ length: 0, lastLsn: null });

    const before = await writer.status<{ length: number; lastLsn: string | null }>();
    expect(before).toEqual({ length: 0, lastLsn: null });

    const done = await writer.request<{ length: number; lastLsn: string }>('write', { records: 2 }, 'done', 30_000);
    expect(done).toEqual({ length: 2, lastLsn: '0/00000002' });

    // The position of every record, in the order the log assigned them: the second
    // write is the one that proves the counter advanced rather than being echoed.
    const written = writer.messages
      .filter((message) => message.type === 'written')
      .map((message) => message.data as { lsn: string; seq: number });
    expect(written).toEqual([
      { lsn: '0/00000001', seq: 1 },
      { lsn: '0/00000002', seq: 2 },
    ]);

    const after = await writer.status<{ length: number; lastLsn: string | null }>();
    expect(after).toEqual({ length: 2, lastLsn: '0/00000002' });

    // A command that names no count writes one record. That is the fallback the IPC
    // contract states, and it is worth an assertion rather than a `?? 1` nobody runs:
    // `Number(undefined)` is `NaN`, and a loop bounded by `NaN` writes nothing while
    // answering `done` — the shape of a bug a reader would not suspect from the code.
    const one = await writer.request<{ length: number; lastLsn: string }>('write', {}, 'done', 30_000);
    expect(one).toEqual({ length: 3, lastLsn: '0/00000003' });

    const stopped = await writer.request<unknown>('stop', {}, 'stopped');
    expect(stopped).toBeUndefined();
    await waitUntil(async () => writer.exited, 20_000, 'the writer to exit after stop');
    expect(writer.exitStatus).toBe(0);
  });

  it('AC-W3: a message without a command is ignored, and the writer keeps serving', async () => {
    const dir = tempDir('writer-silent');
    const writer = startWriter('change-writer.mjs', 'writer-silent', 'CHANGE_WRITER_CONFIG', {
      dir,
      table: 'orders',
      nodeId: 'east',
    });
    await writer.waitForType('ready', 30_000);

    const start = writer.messages.length;
    // Neither of these is a command: one has no `cmd` key at all and one has an empty
    // string, which is falsy. Both are what an unrelated IPC message looks like, and a
    // writer that answered one of them would be a writer whose replies a supervisor
    // cannot attribute.
    writer.send({});
    writer.send({ cmd: '' });
    writer.send({ nope: true });

    const stats = await writer.status<{ length: number; lastLsn: string | null }>();
    expect(stats).toEqual({ length: 0, lastLsn: null });
    expect(writer.messages.slice(start).map((message) => message.type)).toEqual(['status']);

    await writer.request('stop', {}, 'stopped');
    await waitUntil(async () => writer.exited, 20_000, 'the writer to exit after stop');
    expect(writer.exitStatus).toBe(0);
  });

  it('AC-W4: a record the log refuses answers error, consumes no position, and the writer stays alive', async () => {
    const dir = tempDir('writer-refused');
    // A writer configured with no table name. Nothing checks it at boot — the log is
    // opened by directory, not by table — so the refusal is the log's, at the first
    // append, and it is the answer the parent has to receive.
    const writer = startWriter('change-writer.mjs', 'writer-refused', 'CHANGE_WRITER_CONFIG', {
      dir,
      table: '',
      nodeId: 'east',
    });
    await writer.waitForType('ready', 30_000);

    const failure = await writer.request<unknown>('write', { records: 1 }, 'error');
    expect(String(failure)).toContain('table must be a non-empty string');

    // Nothing was appended, so the position did not move: a refused record that took an
    // LSN would hand the next record a number the log never held.
    const stats = await writer.status<{ length: number; lastLsn: string | null }>();
    expect(stats).toEqual({ length: 0, lastLsn: null });
    // And the writer is still the one answering, which is the difference between a
    // refusal and a crash.
    expect(writer.exited).toBe(false);

    await writer.request('stop', {}, 'stopped');
    await waitUntil(async () => writer.exited, 20_000, 'the writer to exit after stop');
    expect(writer.exitStatus).toBe(0);
  });

  it('AC-W5: SIGTERM ends a change writer with 0', async () => {
    const dir = tempDir('writer-sigterm');
    const writer = startWriter('change-writer.mjs', 'writer-sigterm', 'CHANGE_WRITER_CONFIG', {
      dir,
      table: 'orders',
      nodeId: 'east',
    });
    await writer.waitForType('ready', 30_000);

    writer.process.kill('SIGTERM');
    await waitUntil(async () => writer.exited, 20_000, 'the writer to honour SIGTERM');
    expect(writer.exitStatus).toBe(0);
  });

  it('AC-W6: a log that cannot be created is a named fatal, exit 1', async () => {
    const base = tempDir('writer-fatal');
    // A path through a regular file: `mkdir -p` cannot make a directory under one, so
    // the log's own directory creation is what fails, at boot.
    const file = join(base, 'not-a-directory');
    writeFileSync(file, 'x');
    const writer = startWriter('change-writer.mjs', 'writer-fatal', 'CHANGE_WRITER_CONFIG', {
      dir: join(file, 'data'),
      table: 'orders',
      nodeId: 'east',
    });

    const failure = await writer.waitForType('error', 30_000);
    expect(failure).toMatchObject({ fatal: true });
    expect(String(failure.data)).toMatch(/ENOTDIR|ENOENT|not a directory/i);
    await waitUntil(async () => writer.exited, 20_000, 'the writer to give up');
    expect(writer.exitStatus).toBe(1);
    expect(writer.stderrTail.join('\n')).toContain('[writer] fatal');
  });
});

describe('the audit writer — its own process, its own answers', () => {
  it('AC-W7: no AUDIT_WRITER_CONFIG exits 2, naming it', async () => {
    const writer = startWriter('audit-writer.mjs', 'audit-unconfigured', 'AUDIT_WRITER_CONFIG');
    await waitUntil(async () => writer.exited, 20_000, 'the writer to refuse its boot');
    expect(writer.exitStatus).toBe(2);
    expect(writer.stderrTail.join('\n')).toContain('AUDIT_WRITER_CONFIG missing');
    expect(writer.messages).toHaveLength(0);
  });

  it('AC-W8: status and stop answer with the directory, and the entries reach the disk', async () => {
    const dataDir = join(tempDir('audit-status'), 'trail');
    const writer = startWriter('audit-writer.mjs', 'audit-status', 'AUDIT_WRITER_CONFIG', {
      store: { dataDir },
      padding: 0,
    });
    const ready = await writer.waitForType('ready', 30_000);
    expect(ready.data).toEqual({ dataDir });

    const status = await writer.request<{ dataDir: string }>('status', {}, 'status');
    expect(status).toEqual({ dataDir });

    // Three entries through one command: the writer's own loop, so the sequence it
    // reports is the sequence it wrote rather than the three it was asked for. This
    // writer acknowledges per entry and has no batch terminator, so the count of
    // acknowledgements is the only completion signal there is to wait for.
    writer.send({ cmd: 'write', entries: 3 });
    await waitUntil(
      async () => writer.messages.filter((message) => message.type === 'written').length === 3,
      30_000,
      'three written acknowledgements',
    );
    const written = writer.messages
      .filter((message) => message.type === 'written')
      .map((message) => message.data as { id: string; n: number });
    expect(written.map((entry) => entry.n)).toEqual([0, 1, 2]);
    expect(new Set(written.map((entry) => entry.id)).size).toBe(3);

    const stopped = await writer.request<{ dataDir: string }>('stop', {}, 'stopped');
    expect(stopped).toEqual({ dataDir });
    await waitUntil(async () => writer.exited, 20_000, 'the writer to exit after stop');
    expect(writer.exitStatus).toBe(0);

    // The segment is the store's own artefact: a writer that answered three
    // acknowledgements and left an empty directory promised three entries nobody has.
    const segments = readdirSync(dataDir).filter((name) => name.endsWith('.ndjson'));
    expect(segments).toHaveLength(1);
  });

  it('AC-W9: a message without a command is ignored, and the writer keeps serving', async () => {
    const dataDir = join(tempDir('audit-silent'), 'trail');
    const writer = startWriter('audit-writer.mjs', 'audit-silent', 'AUDIT_WRITER_CONFIG', {
      store: { dataDir },
      padding: 0,
    });
    await writer.waitForType('ready', 30_000);

    const start = writer.messages.length;
    writer.send({});
    writer.send({ cmd: '' });
    const status = await writer.request<{ dataDir: string }>('status', {}, 'status');
    expect(status).toEqual({ dataDir });
    expect(writer.messages.slice(start).map((message) => message.type)).toEqual(['status']);

    await writer.request('stop', {}, 'stopped');
    await waitUntil(async () => writer.exited, 20_000, 'the writer to exit after stop');
    expect(writer.exitStatus).toBe(0);
  });

  it('AC-W10: a trail the disk refuses is a fatal error, exit 1', async () => {
    const dataDir = join(tempDir('audit-refused'), 'trail');
    const writer = startWriter('audit-writer.mjs', 'audit-refused', 'AUDIT_WRITER_CONFIG', {
      store: { dataDir },
      padding: 0,
    });
    await writer.waitForType('ready', 30_000);

    // The volume went away under a process that is still holding the path: the next
    // append cannot create its segment, and the acknowledgement the caller is waiting
    // for will never be honest. A writer that swallowed this would report a durable
    // entry that is on no disk.
    removeTempDir(dataDir);
    writer.send({ cmd: 'write', entries: 1 });

    const failure = await writer.waitForType('error', 30_000);
    expect(failure).toMatchObject({ fatal: true });
    expect(String(failure.data)).toContain('write failed:');
    expect(String(failure.data)).toMatch(/ENOENT|ENOTDIR/);
    await waitUntil(async () => writer.exited, 20_000, 'the writer to give up');
    expect(writer.exitStatus).toBe(1);
    expect(writer.stderrTail.join('\n')).toContain('[audit-writer] fatal: write failed:');
  });

  it('AC-W11: a store that cannot be created is a named fatal, exit 1', async () => {
    const base = tempDir('audit-fatal');
    const file = join(base, 'not-a-directory');
    writeFileSync(file, 'x');
    const writer = startWriter('audit-writer.mjs', 'audit-fatal', 'AUDIT_WRITER_CONFIG', {
      store: { dataDir: join(file, 'trail') },
      padding: 0,
    });

    const failure = await writer.waitForType('error', 30_000);
    expect(failure).toMatchObject({ fatal: true });
    expect(String(failure.data)).toContain('start failed:');
    expect(String(failure.data)).toMatch(/ENOTDIR|ENOENT|not a directory/i);
    await waitUntil(async () => writer.exited, 20_000, 'the writer to give up');
    expect(writer.exitStatus).toBe(1);
    expect(writer.stderrTail.join('\n')).toContain('[audit-writer] fatal: start failed:');
  });

  it('AC-W12: both writers report a boot failure on stderr when no parent channel exists', async () => {
    // A person running the program by hand. `send` is guarded by `process.send`, so
    // without this case the guard's false arm is code no run takes — and the failure it
    // hides is real: a writer that answered "fatal" only over an IPC channel it does not
    // have would exit 1 and say nothing at all.
    const base = tempDir('writer-hand-run');
    const file = join(base, 'not-a-directory');
    writeFileSync(file, 'x');

    const writer = startWriter(
      'change-writer.mjs',
      'writer-hand-run',
      'CHANGE_WRITER_CONFIG',
      { dir: join(file, 'data'), table: 'orders', nodeId: 'east' },
      { ipc: false },
    );
    await waitUntil(async () => writer.exited, 20_000, 'the change writer to give up');
    expect(writer.exitStatus).toBe(1);
    expect(writer.stderrTail.join('\n')).toContain('[writer] fatal');

    const audit = startWriter(
      'audit-writer.mjs',
      'audit-hand-run',
      'AUDIT_WRITER_CONFIG',
      { store: { dataDir: join(file, 'trail') }, padding: 0 },
      { ipc: false },
    );
    await waitUntil(async () => audit.exited, 20_000, 'the audit writer to give up');
    expect(audit.exitStatus).toBe(1);
    // This line did not exist: the audit writer reported its boot failure only to a
    // parent, so the hand-run case exited 1 in silence.
    expect(audit.stderrTail.join('\n')).toContain('[audit-writer] fatal: start failed:');
  });
});
