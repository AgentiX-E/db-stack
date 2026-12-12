/**
 * E2E — the layout diagnosis on the boots issue #7 measured as clean.
 *
 * Issue #7's finding was not that the hoisted reach is admitted — that is a stated boundary —
 * but that the control the docs name for it answered `ok: true` in every deployment that
 * produces the reach. Four measurements, one story, and each of the four now has a case here:
 *
 *   S67  the host's own package declares what it holds, so a split of it is refused (R38)
 *   S68  the second boot in one process still sees the extension's copy (R46/R47)
 *   S69  the host's own installation is a subject, whatever the working directory (R40/R41)
 *   S70  one installation still boots twice, and observes the same copy both times
 *
 * The apps are the ones `npm install` produced: two real copies of `@agentix-e/db-node` on
 * disk, both real directories, no symlinks. The host is a real process, the boots happen in it
 * in sequence, and `process.chdir` between them is the deployment's working directory rather
 * than a fixture's convenience.
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildExtensionFixtures, installCoreCopy, installExtensionCopy } from '../harness/extension-fixtures.mjs';
import { makeTempDir, removeTempDir } from '../harness/support';

const HARNESS = join(import.meta.dirname, '..', 'harness', 'extension-host-twice.mjs');

/** Where the workspace's `@agentix-e/db-extension` is, which is a copy only a host can see. */
const WORKSPACE_EXTENSION = join(import.meta.dirname, '..', '..', 'packages', 'extension');

interface BootSpec {
  label: string;
  cwd: string;
  sharedPackages?: string[];
  failOnAnySplit?: boolean;
}

interface BootReport {
  label: string;
  cwd: string;
  ok: boolean | null;
  code: string | null;
  message: string | null;
  started: number;
}

let dir: string;
let apps: ReturnType<typeof buildExtensionFixtures>;
/** The second installation inside `ext-writer`'s own tree — the nested copy, not the hoisted one. */
let nestedCore: string;
/** The second installation of the host's dependency, nested the same way. */
let nestedDependency: string;

/**
 * Boot a host some number of times, in one process, and return what each boot answered.
 *
 * The harness reports a refused boot as a result: two of the four cases assert the refusal, and
 * a child that exited on it could not report the boot after it — which is the one S68 is about.
 */
function bootHost(app: string, extensions: string[], boots: BootSpec[]): Promise<BootReport[]> {
  // `NODE_PATH` is deleted rather than inherited. Vitest exports it pointing at pnpm's shadow
  // store, where every package in the workspace resolves from every directory — a layout defect
  // cannot be observed under it, because the missing copy is found through a path no deployment
  // has. Measured: with it inherited, a host whose working directory is an empty temp directory
  // still resolved `@agentix-e/db-extension` to `packages/extension`.
  const env = { ...process.env };
  delete env['NODE_PATH'];
  const child = spawn(process.execPath, [HARNESS], {
    env: { ...env, EXTENSION_HOST_TWICE_CONFIG: JSON.stringify({ app, extensions, boots }) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });

  return new Promise<BootReport[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the twice-booting host did not finish: ${tail.join(' | ')}`));
    }, 120_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: { boots?: BootReport[]; message?: string } };
      if (typed.type === 'result' && typed.data?.boots) {
        clearTimeout(timer);
        resolve(typed.data.boots);
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`the twice-booting host failed: ${typed.data?.message}`));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the twice-booting host exited with ${code}: ${tail.join(' | ')}`));
    });
  });
}

beforeAll(() => {
  dir = makeTempDir('ext-boot-twice');
  apps = buildExtensionFixtures(dir);
  // The split app already holds the hoisted copy. This is the second one: an installation
  // nested inside the extension that declares a different range, which is what `npm` does and
  // what the installer's own output looks like.
  nestedCore = installCoreCopy(apps.split, { under: 'ext-writer' });
  nestedDependency = installExtensionCopy(apps.pinned, { under: 'ext-writer' });
  // The pinned app gets the hoisted copy of the host's package, because S70 is the control:
  // one installation, booted twice, has to stay one.
  installCoreCopy(apps.pinned);
}, 300_000);

afterAll(() => {
  if (dir) removeTempDir(dir);
});

describe('the layout diagnosis across boots', () => {
  it('S67 — a split of the host’s own package is refused, because the package declares it', async () => {
    // R38: two real copies, `ok: true`, and a message about a package that "declares none" —
    // about the package whose registries the guard exists to keep single. The declaration is
    // the only thing that changed for this case: the two copies were always visible from the
    // working directory and from the extension.
    const [boot] = await bootHost(
      apps.split,
      ['ext-writer'],
      [{ label: 'split', cwd: apps.split, sharedPackages: ['@agentix-e/db-node'] }],
    );

    expect(boot!.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
    expect(boot!.message).toContain(join(apps.split, 'node_modules', '@agentix-e', 'db-node'));
    expect(boot!.message).toContain(nestedCore);
    expect(boot!.message).toContain('at risk: process-unique identity');
    // The refusal happens before the first extension is evaluated, which is why nothing loaded.
    expect(boot!.started).toBe(0);
  });

  it('S68 — the second boot in one process still sees the extension’s copy', async () => {
    // R46/R47: the first boot loaded an extension and installed the reach guard, and from then
    // on the diagnosis asked its question from inside an extension root — so the answer was a
    // refusal, the probe called it "absent", and the second boot reported a healthy layout.
    // The first boot here declares no shared package: it exists to load an extension.
    const boots = await bootHost(
      apps.split,
      ['ext-writer'],
      [
        { label: 'first', cwd: apps.split, sharedPackages: [] },
        { label: 'second', cwd: apps.split, sharedPackages: ['@agentix-e/db-node'] },
      ],
    );

    expect(boots[0]!.ok).toBeNull();
    expect(boots[0]!.started).toBe(1);

    expect(boots[1]!.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
    // The nested copy is the one only the extension's directory can answer for. A diagnosis that
    // reported "1 package(s) observed" would be looking with one subject fewer.
    expect(boots[1]!.message).toContain(nestedCore);
    expect(boots[1]!.message).toContain(join(apps.split, 'node_modules', '@agentix-e', 'db-node'));
  });

  it('S69 — the host’s own installation is a subject, wherever it was started', async () => {
    // R40/R41: a host started one directory up reported `copiesSeen=0, ok=true`, because
    // `process.cwd()` was the definition of the install root. The copy the host *runs* is the
    // one only it can see, and it is now a subject in its own right.
    //
    // The package under diagnosis is a dependency of the host rather than the host itself,
    // because in this workspace the host's package is not installed inside its own tree: this is
    // the "one installation the host runs, one the app or extension installed" shape, and
    // `failOnAnySplit` is what makes a package that declares nothing still a refusal.
    const [boot] = await bootHost(
      apps.pinned,
      ['ext-writer'],
      [
        {
          label: 'elsewhere',
          cwd: dirname(apps.pinned),
          sharedPackages: ['@agentix-e/db-extension'],
          failOnAnySplit: true,
        },
      ],
    );

    expect(boot!.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
    expect(boot!.message).toContain(nestedDependency);
    // The workspace's copy, which the working directory cannot reach: `packages/extension` is a
    // dependency of the host, and the host is the only subject that resolves it.
    expect(boot!.message).toContain(WORKSPACE_EXTENSION);
    // And the working directory really was outside the app, so neither of the two copies above
    // came from it.
    expect(boot!.cwd).toBe(dirname(apps.pinned));
  });

  it('S71 — started without a config, the program says which variable it wants and exits 2', async () => {
    // The harness's own contract, asserted where it lives: a suite that inherits an empty
    // environment has to learn which variable was missing rather than read a stack trace from
    // `JSON.parse(undefined)`.
    const env = { ...process.env };
    delete env['NODE_PATH'];
    delete env['EXTENSION_HOST_TWICE_CONFIG'];
    const child = spawn(process.execPath, [HARNESS], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const errors: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));

    expect(code).toBe(2);
    expect(errors.join('')).toContain('EXTENSION_HOST_TWICE_CONFIG');
  });

  it('S72 — run by hand, with no parent to answer, the report goes to stdout', async () => {
    // The other arm of the program's own contract: an operator reading a layout outside the suite
    // starts it the way a person does — no IPC channel — and has to be handed the same report
    // rather than a silent exit.
    const env = { ...process.env };
    delete env['NODE_PATH'];
    env['EXTENSION_HOST_TWICE_CONFIG'] = JSON.stringify({
      app: apps.pinned,
      extensions: ['ext-writer'],
      boots: [{ label: 'hand-run', cwd: apps.pinned }],
    });
    const child = spawn(process.execPath, [HARNESS], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: string[] = [];
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));

    expect(code).toBe(0);
    const report = JSON.parse(out.join('')) as { boots: BootReport[] };
    expect(report.boots).toHaveLength(1);
    expect(report.boots[0]!.label).toBe('hand-run');
    expect(report.boots[0]!.ok).toBe(true);
  });

  it('S70 — one installation still boots twice, and observes the same copy both times', async () => {
    // The control: the cases above must not come from a diagnosis that refuses everything. One
    // copy, two boots, the same answer — and the second boot is the one that used to lose it.
    const boots = await bootHost(
      apps.pinned,
      ['ext-writer', 'ext-reader'],
      [
        { label: 'first', cwd: apps.pinned },
        { label: 'second', cwd: apps.pinned },
      ],
    );

    for (const boot of boots) {
      expect(boot.ok).toBe(true);
      expect(boot.started).toBe(2);
      expect(boot.message).toBe('no shared dependency is installed twice (1 package(s) observed)');
    }
    expect(boots[1]!.message).toBe(boots[0]!.message);
  });
});
