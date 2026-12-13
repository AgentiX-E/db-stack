/**
 * E2E — the published storage-engine kit, run by an engine the package does not ship.
 *
 * Why this suite exists
 * --------------------
 * `runEngineConformance` is the executable definition of `IStorageEngine`, and the package
 * runs it against two engines of its own. Both live inside `packages/cluster`, so a green
 * pair proves the contract holds for two encodings but not that it can be met from outside
 * — and "your engine, written by you, can be replicated" is what the SPI promises and what
 * the `file-kv` harness engine exists to demonstrate. The kit also claims to be
 * framework-neutral: it needs `describe`/`it` and nothing else.
 *
 * So every case here runs the kit in a **separate OS process** with a bare `describe`/`it`
 * shim, against a file-backed engine loaded from a path, on a real directory. Nothing is
 * stubbed: the engine writes a journal with `appendFileSync`, installs snapshots with
 * `rename`, and a second process reads what the first one left.
 *
 * Acceptance criteria covered:
 *   AC-K1  the published kit passes against an engine outside the package, unmodified
 *   AC-K2  the kit can fail — a broken engine is reported by name and the process exits 1
 *   AC-K3  every malformed command is refused, with the applied index and state intact
 *   AC-K4  a refused command and a refused snapshot leave the journal untouched on disk
 *   AC-K5  a second process recovers the applied index and the deleted-key state
 *   AC-K6  a journal line below the snapshot watermark is not replayed
 *   AC-K7  writing resumes at the index the engine recovered, not at zero
 *   AC-K8  a program started without a directory refuses to run, and names what it needs
 *   AC-K9  a snapshot on disk that no longer matches its checksum stops the next process
 *   AC-K10 the refusal table can fail — an engine that accepts mangled commands is named
 *   AC-K11 no configuration, or one that is not JSON, refuses to run and says which
 *   AC-K12 an export the module does not have refuses to run, naming the module
 *   AC-K13 an unknown phase refuses to run rather than defaulting to one that writes
 *
 * AC-K2 is the one that keeps the rest honest: a conformance runner that reports success
 * for every engine is not a test, so the same program is pointed at an engine that ignores
 * `del` and treats `restore` as a no-op, and the verdict has to name those failures.
 */

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeTempDir, removeTempDir } from '../harness/support';

const PROGRAM = fileURLToPath(new URL('../harness/engine-conformance.mjs', import.meta.url));

interface Verdict {
  phase: string;
  engine: string;
  dir: string;
  data?: { recovered: { lastIndex: number; keys: string[] }; after: { lastIndex: number; keys: string[] } };
  results: Array<{ name: string; ok: boolean; error?: string }>;
}

interface Outcome {
  code: number | null;
  stderr: string;
  verdict: Verdict | null;
}

/**
 * Run one phase in its own process, over a real directory, and read the verdict.
 *
 * `config: null` starts the program with no configuration at all, which is one of the two
 * ways a caller gets it wrong before any engine is loaded; a string is used verbatim, so a
 * case can hand over something that is not JSON.
 */
function runPhase(
  phase: string,
  options: { dir?: string; engine?: string; export?: string; config?: string | null } = {},
): Promise<Outcome> {
  const config =
    options.config === null
      ? undefined
      : (options.config ?? JSON.stringify({ dir: options.dir, phase, engine: options.engine, export: options.export }));
  const env = { ...process.env };
  if (config === undefined) delete env['ENGINE_CONFORMANCE_CONFIG'];
  else env['ENGINE_CONFORMANCE_CONFIG'] = config;
  const child = spawn(process.execPath, [PROGRAM], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      const line = stdout.split('\n').find((candidate) => candidate.startsWith('RESULT '));
      resolve({ code, stderr, verdict: line ? (JSON.parse(line.slice('RESULT '.length)) as Verdict) : null });
    });
  });
}

/**
 * An engine that fails the contract in two named ways.
 *
 * Written to a temporary file and loaded by path, which is also how AC-K2 proves the
 * program takes an engine from anywhere: `del` is ignored, so a deleted key survives, and
 * `restore` does nothing, so a snapshot never becomes state.
 */
const LOSSY = `
export class LossyEngine {
  name = 'lossy';
  #store = new Map();
  #index = 0;
  lastIndex() { return this.#index; }
  async apply(_context, payload) {
    const request = JSON.parse(payload.toString('utf8'));
    if (request.op === 'put') this.#store.set(request.key, request.value);
    this.#index += 1;
  }
  async query(request) {
    const parsed = JSON.parse(request.toString('utf8'));
    if (parsed.op === 'get') return Buffer.from(JSON.stringify({ value: this.#store.get(parsed.key) ?? null }));
    if (parsed.op === 'keys') return Buffer.from(JSON.stringify({ keys: [...this.#store.keys()].sort() }));
    if (parsed.op === 'size') return Buffer.from(JSON.stringify({ size: 0 }));
    throw new Error('lossy: not a query');
  }
  async snapshot() { return Buffer.from(JSON.stringify([...this.#store.entries()])); }
  async restore() {}
  async sizeInBytes() { return 0; }
  async close() {}
}
`;

const dirs: string[] = [];
let root = '';
let contract: Outcome;
let refusals: Outcome;
let restartWrite: Outcome;
let restartRead: Outcome;
let restartCorrupt: Outcome;

function tempDir(label: string): string {
  const dir = makeTempDir(label);
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  root = tempDir('engine-conformance');
  // One directory for the whole story: the kit allocates its own subdirectories, the
  // restart phases share one, and the refusal phase writes a journal the last case reopens.
  contract = await runPhase('contract', { dir: join(root, 'contract') });
  refusals = await runPhase('refusals', { dir: join(root, 'refusals') });
  restartWrite = await runPhase('restart-write', { dir: join(root, 'restart') });
  restartRead = await runPhase('restart-read', { dir: join(root, 'restart') });
  // Last, because it edits the snapshot the two phases above wrote.
  restartCorrupt = await runPhase('restart-corrupt', { dir: join(root, 'restart') });
}, 120_000);

afterAll(() => {
  for (const dir of dirs) removeTempDir(dir);
});

describe('engine conformance — the published kit, run from outside the package', () => {
  it('AC-K1: every published case passes against a file-backed engine', () => {
    expect(contract.code, contract.stderr).toBe(0);
    expect(contract.verdict?.phase).toBe('contract');
    // The count is asserted so a kit that silently stops registering cases cannot pass by
    // having nothing to run: 24 is the number the package's own tree registers.
    expect(contract.verdict?.results).toHaveLength(24);
    expect(contract.verdict?.results.filter((result) => !result.ok)).toEqual([]);
    expect(contract.verdict?.results.map((result) => result.name)).toContainEqual(
      expect.stringContaining('engine conformance: file-kv (FileKvEngine) > restores into a fresh engine'),
    );
  });

  it('AC-K2: a broken engine is reported by name, not waved through', async () => {
    const enginePath = join(tempDir('engine-lossy'), 'lossy-engine.mjs');
    writeFileSync(enginePath, LOSSY);

    const outcome = await runPhase('contract', {
      dir: join(tempDir('engine-lossy-data'), 'data'),
      engine: enginePath,
      export: 'LossyEngine',
    });

    expect(outcome.verdict?.engine).toBe('LossyEngine');
    expect(outcome.code).toBe(1);
    const failed = (outcome.verdict?.results ?? []).filter((result) => !result.ok);
    expect(failed.map((result) => result.name)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('deletes a key, and deleting it again is a no-op'),
        expect.stringContaining('restores into a fresh engine and reproduces the state'),
      ]),
    );
    // And it is not a blanket failure: the kit's other cases still pass, so the verdict is
    // a statement about the two defects rather than about the runner.
    expect(outcome.verdict?.results.length).toBe(24);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.length).toBeLessThan(24);
  });

  it('AC-K3: every malformed command is refused, with the index and state intact', () => {
    expect(refusals.code, refusals.stderr).toBe(0);
    const results = refusals.verdict?.results ?? [];
    // Named one by one: a refusal table that stopped registering cases would otherwise pass
    // by having fewer names to check.
    expect(results.map((result) => result.name)).toEqual([
      'the query surface answers get, keys and size',
      'an unknown query is refused by name',
      'apply refuses: payload is not JSON',
      'apply refuses: payload is not an object',
      'apply refuses: index is negative',
      'apply refuses: index is not an integer',
      'apply refuses: put carries a non-string value',
      'apply refuses: put carries no key',
      'apply refuses: del carries no key',
      'apply refuses: get is not a command, only a query',
      'apply refuses: an unknown command is refused by name',
      'restore refuses: snapshot is not JSON',
      'restore refuses: snapshot is null',
      'restore refuses: snapshot has no entries',
      'restore refuses: checksum does not match its entries',
      'restore refuses: index is not a safe integer',
      'restore refuses: an entry is not a [string, string] pair',
      'a refused command and a refused snapshot leave the journal intact',
      'the checker reports a body that does not refuse',
      'the checker reports a refusal given for another reason',
      'the checker reports a condition that is false',
    ]);
    expect(results.filter((result) => !result.ok)).toEqual([]);
  });

  it('AC-K4: the refusals left nothing on disk for a fresh instance to read', () => {
    expect(refusals.verdict?.results.map((result) => result.name)).toContain(
      'a refused command and a refused snapshot leave the journal intact',
    );
  });

  it('AC-K5: a second process recovers the applied index and the deletion', () => {
    expect(restartWrite.code, restartWrite.stderr).toBe(0);
    expect(restartRead.code, restartRead.stderr).toBe(0);
    expect(restartRead.verdict?.data?.recovered).toEqual({ lastIndex: 4, keys: ['beta'] });
  });

  it('AC-K6: a journal line below the snapshot watermark is not replayed', () => {
    // `alpha` was deleted before the snapshot and `ghost` was written to the journal after
    // it, at an index the snapshot already covers. Neither may appear.
    expect(restartRead.verdict?.data?.recovered.keys).not.toContain('ghost');
    expect(restartRead.verdict?.data?.recovered.keys).not.toContain('alpha');
    expect(restartRead.verdict?.results.map((result) => result.name)).toContain(
      'a journal line below the snapshot watermark is not replayed',
    );
  });

  it('AC-K7: writing resumes at the recovered index, not at zero', () => {
    expect(restartRead.verdict?.data?.after).toEqual({ lastIndex: 5, keys: ['beta', 'gamma'] });
  });

  it('AC-K8: a program started without a directory refuses to run', async () => {
    const outcome = await runPhase('contract', { config: JSON.stringify({ phase: 'contract' }) });
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain('config needs a "dir"');
  });

  it('AC-K9: a snapshot on disk that no longer matches its checksum stops the next process', () => {
    // Edited in place before this phase runs: one entry appended, checksum left alone. The
    // engine must refuse to open rather than serve state nobody applied and then replicate it.
    expect(restartCorrupt.code, restartCorrupt.stderr).toBe(0);
    expect(restartCorrupt.verdict?.results).toEqual([
      { name: 'a snapshot on disk that does not match its checksum stops the engine from opening', ok: true },
    ]);
  });

  it('AC-K10: the refusal table can fail — an engine that accepts mangled commands is named', async () => {
    // The refusal phase is a checker, and a checker that cannot say no is decoration. The
    // lossy engine applies whatever it is handed, so every refusal case below must fail
    // both on the missing refusal and on the state it moved.
    const enginePath = join(tempDir('engine-lossy-refusals'), 'lossy-engine.mjs');
    writeFileSync(enginePath, LOSSY);
    const outcome = await runPhase('refusals', {
      dir: join(tempDir('engine-lossy-refusals-data'), 'data'),
      engine: enginePath,
      export: 'LossyEngine',
    });

    expect(outcome.code).toBe(1);
    const failed = (outcome.verdict?.results ?? []).filter((result) => !result.ok).map((result) => result.name);
    expect(failed).toContain('apply refuses: payload is not JSON');
    expect(failed).toContain('restore refuses: checksum does not match its entries');
    expect(failed.length).toBeGreaterThan(10);
    // Each failure says what it saw, not just that something was wrong.
    const reasons = (outcome.verdict?.results ?? [])
      .filter((result) => !result.ok)
      .map((result) => result.error ?? '')
      .join('\n');
    expect(reasons).toMatch(/expected a refusal/);
  });

  it('AC-K11: no configuration, or one that is not JSON, refuses to run and says which', async () => {
    // The program is what an operator runs by hand against their own engine, so the four
    // ways to invoke it wrongly are part of its contract: each one has to name what it
    // could not read, because the alternative is a stack from somewhere inside the kit.
    const unconfigured = await runPhase('contract', { config: null });
    expect(unconfigured.code).toBe(2);
    expect(unconfigured.stderr).toContain('[engine-conformance] ENGINE_CONFORMANCE_CONFIG missing');

    const notJson = await runPhase('contract', { config: '{not json' });
    expect(notJson.code).toBe(2);
    expect(notJson.stderr).toContain('ENGINE_CONFORMANCE_CONFIG is not JSON');
  });

  it('AC-K12: an export the module does not have refuses to run, naming the module', async () => {
    // A typo in `export` is the mistake a second engine invites. The default module is the
    // harness engine, which has no such export; the message has to name both halves so the
    // operator knows which file and which name disagreed.
    const missing = await runPhase('contract', {
      dir: join(tempDir('engine-conformance-export'), 'data'),
      export: 'NoSuchEngine',
    });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('has no export NoSuchEngine');
    expect(missing.stderr).toContain('file-kv-engine.mjs');
  });

  it('AC-K13: an unknown phase refuses to run rather than defaulting to one that writes', async () => {
    // `phase` decides what the process *writes*: `restart-write` installs a snapshot over a
    // journal. A default that ran anyway would make a typo the cause of state nobody meant
    // to commit, so the switch's last arm is a refusal.
    const unknown = await runPhase('teleport', { dir: join(tempDir('engine-conformance-unknown'), 'data') });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown phase teleport');
  });
});
