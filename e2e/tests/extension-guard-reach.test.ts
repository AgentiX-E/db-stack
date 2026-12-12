/**
 * E2E — the import guard, asked the two questions issue #4 put to it.
 *
 * S5 refuses an extension that *imports* the core package, and IT-268 made that rule
 * follow a renamed callee. Issue #4 then measured the pair of answers still missing, in
 * separate processes with real TLS between them:
 *
 *   - a name the program **assembles** (`['@agentix-e', 'db-node'].join('/')`) was
 *     admitted, and the extension built a `ProviderRegistry` the host never consults
 *     (`ownHas: true`, `hostHas: false`) — the exact state `E_EXTENSION_IMPORTS_CORE`
 *     exists to prevent;
 *   - the same rule refused an extension that returned the package's name as **data**,
 *     which imports nothing and constructs nothing.
 *
 * Both are asserted here on installed extensions, in a child process, because the answers
 * depend on resolution — and resolution is what an in-process stub cannot perform.
 *
 *   S29  every fixture the guard must refuse is refused, and every fixture it must admit
 *        is admitted — both directions, from one list (`GUARD_FIXTURES`), so a suite that
 *        only tested refusals fails gate rule 14 instead of looking thorough
 *   S30  the refusal says which guard fired: `specifier` for a literal in import
 *        position, `reach` for a resolution caught at run time, and nothing at all for a
 *        value
 *   S43  the same target named by an **absolute path** is refused — the reach is decided on
 *        the file that was resolved, and a comparison against the name cannot see it
 *   S44  the same target reached through `../` is refused, and the message says which file
 *        the path resolved to, because a relative path is unreadable without it
 *   S45  the same reach taken from a closure `activate` returned, after the host is up, is
 *        refused — the guard is a lifetime, and a window is the defect issue #5 measured
 *   S47  the deployment's own application still resolves the package with the guard
 *        installed, so a permanent patch has no collateral a deployment notices
 *   S58  a computed `import()` in an **ES module** extension is refused — the half the page
 *        used to say was out of reach
 *   S59  the same line in a **CommonJS** extension is refused — the half the page said was
 *        enforced while an ESM resolution walked past it
 *
 * The `reach` answer is the one this iteration adds, and the late fixture is why it is a
 * run-time guard rather than a load-time check: `ext-late` reaches from inside `activate`,
 * after the loader has finished looking.
 *
 * The identifiers continue from `S25`–`S28` in `extension-budget-concurrency`: `S18`–`S20`
 * belong to the adjudicator cases in `contract-cluster`, so the issue's block moved rather
 * than collided.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GUARD_FIXTURES, HOST_CONTRACT, buildExtensionFixtures } from '../harness/extension-fixtures.mjs';
import { makeCertificates, makeTempDir, removeTempDir } from '../harness/support';

const HOST = join(import.meta.dirname, '..', 'harness', 'extension-host.mjs');

interface Refusal {
  name: string;
  code: string;
  via: 'specifier' | 'reach' | null;
  message: string;
}

interface Ready {
  port: number;
  loaded: Array<{ name: string; activation: unknown }>;
  refused: Refusal[];
  afterBoot: Array<{
    name: string;
    outcome: 'reached' | 'refused';
    code: string | null;
    error: string;
    message: string;
  }>;
  selfReach: { resolved?: string; error?: string; message?: string };
}

let dir: string;
let certs: ReturnType<typeof makeCertificates>;
let app: string;

beforeAll(() => {
  dir = makeTempDir('guard-reach');
  certs = makeCertificates(2);
  app = buildExtensionFixtures(dir).split;
});

afterAll(() => {
  removeTempDir(dir);
});

/** Boot one host that loads the guard fixtures, and keep the process for the teardown. */
function startHost(extensions: string[]): Promise<{ child: ChildProcess; ready: Ready }> {
  const config = {
    port: 0,
    app,
    extensions,
    rogues: [],
    contract: HOST_CONTRACT,
    cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
  };
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, EXTENSION_HOST_CONFIG: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`extension host did not start: ${tail.join(' | ')}`));
    }, 60_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: Ready & { message?: string } };
      if (typed.type === 'ready' && typed.data) {
        clearTimeout(timer);
        resolve({ child, ready: typed.data });
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`extension host failed: ${typed.data?.message}`));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`extension host exited with ${code}: ${tail.join(' | ')}`));
    });
  });
}

/** One host for the whole file: the three answers are about resolution, not about boot. */
let host: { child: ChildProcess; ready: Ready };

beforeAll(async () => {
  host = await startHost(GUARD_FIXTURES.map((fixture) => fixture.name));
}, 90_000);

afterAll(async () => {
  if (host.child.connected) host.child.send({ cmd: 'stop' });
  await new Promise<void>((resolve) => {
    host.child.once('exit', () => resolve());
    setTimeout(() => {
      host.child.kill('SIGKILL');
      resolve();
    }, 10_000);
  });
});

describe('S29 — both directions, from the one list the gate reads', () => {
  it('refuses every fixture it must refuse, and admits every fixture it must admit', () => {
    for (const fixture of GUARD_FIXTURES) {
      // The after-boot reach is admitted at boot by construction — that is what makes it a
      // window — and S45 asserts the refusal it produces when it runs.
      if (fixture.when === 'after-boot') continue;
      const refused = host.ready.refused.find((entry) => entry.name === fixture.name);
      const loaded = host.ready.loaded.find((entry) => entry.name === fixture.name);

      if (fixture.expect === 'refused') {
        expect(refused, `${fixture.name} was admitted`).toBeDefined();
        expect(refused?.code).toBe('E_EXTENSION_IMPORTS_CORE');
        expect(loaded, `${fixture.name} was also loaded`).toBeUndefined();
      } else {
        expect(loaded, `${fixture.name} was refused: ${refused?.message ?? ''}`).toBeDefined();
        expect(refused).toBeUndefined();
      }
    }
  });

  it('admits the extension whose only mention of the package is a value', () => {
    const activation = host.ready.loaded.find((entry) => entry.name === 'ext-data')?.activation;

    // A compatibility report, a version string, an error message that quotes the package:
    // all of them are values. The guard refuses the reach, not the name.
    expect(activation).toEqual({ peer: '@agentix-e/db-node', range: '^2.0.0', resolved: false });
  });
});

describe('S58–S59 — the ESM half, in both extension flavours', () => {
  it('S58: refuses a computed import() in an ES module extension', () => {
    // `module.registerHooks` sees `import()` as well as `require`, which is the fact the page
    // used to deny: this specifier is assembled at run time, so nothing static can refuse it,
    // and an ESM resolution never passes through `Module._resolveFilename`.
    const refused = host.ready.refused.find((entry) => entry.name === 'ext-import-computed-esm');

    expect(refused?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(refused?.via).toBe('reach');
    expect(refused?.message).toMatch(/import-computed-esm\/index\.js resolved '@agentix-e\/db-node\/core'/);
  });

  it('S59: refuses the same line in a CommonJS extension', () => {
    // The case issue #6 measured as admitted while the documentation said the CommonJS half
    // was enforced: the file is `.js` under a CommonJS manifest, and its reach is still ESM.
    const refused = host.ready.refused.find((entry) => entry.name === 'ext-import-computed-cjs');

    expect(refused?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(refused?.via).toBe('reach');
    expect(refused?.message).toMatch(/import-computed-cjs\/index\.js resolved '@agentix-e\/db-node\/core'/);
  });
});

describe('S30 — the refusal names the guard that fired', () => {
  it('says reach for a name assembled at run time, and names the module that resolved it', () => {
    const refused = host.ready.refused.find((entry) => entry.name === 'ext-assembled');

    expect(refused?.via).toBe('reach');
    expect(refused?.message).toMatch(/resolved '@agentix-e\/db-node\/core' at run time/);
    // The file, not the extension's name: the reach happened in a module a reader has to
    // open, and a message that only named the package would send them to the wrong one.
    expect(refused?.message).toMatch(/ext-assembled\/index\.js/);
  });

  it('says reach for a cell that is reached after the loader finished looking', () => {
    const refused = host.ready.refused.find((entry) => entry.name === 'ext-late');

    expect(refused?.via).toBe('reach');
    // Not `E_EXTENSION_ACTIVATE_FAILED`: the extension ran, and what it did was reach.
    expect(refused?.code).toBe('E_EXTENSION_IMPORTS_CORE');
  });
});

describe('S43–S45 — the same target, three spellings, and one of them after boot', () => {
  it('S43: refuses an absolute path to the package', () => {
    const refused = host.ready.refused.find((entry) => entry.name === 'ext-reach-absolute');

    expect(refused?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(refused?.via).toBe('reach');
    // The path, printed: the request *is* the path, so there is no second path to name.
    expect(refused?.message).toMatch(/@agentix-e[\\/]db-node[\\/]dist[\\/]core[\\/]index\.js/);
    expect(refused?.message).toMatch(/ext-reach-absolute/);
  });

  it('S44: refuses a `../` that resolves into the package, and names the file it reached', () => {
    const refused = host.ready.refused.find((entry) => entry.name === 'ext-reach-relative');

    expect(refused?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(refused?.via).toBe('reach');
    // Both halves: the spelling the author wrote, then the file it resolved to. A message
    // that printed only the request would send the reader to a path that does not exist.
    expect(refused?.message).toMatch(/resolved '\.\.\/\.\.\/@agentix-e\/db-node\/dist\/core\/index\.js'/);
    expect(refused?.message).toMatch(/the file it reached: .*@agentix-e[\\/]db-node[\\/]dist[\\/]core[\\/]index\.js/);
  });

  it('S45: refuses a reach taken from a closure after the host has started', () => {
    const answer = host.ready.afterBoot.find((entry) => entry.name === 'ext-reach-after-boot');
    const loaded = host.ready.loaded.find((entry) => entry.name === 'ext-reach-after-boot');

    // Admitted at boot, because nothing in it reaches at boot: the closure is the reach.
    expect(loaded, 'the after-boot fixture never activated').toBeDefined();
    expect(answer?.outcome).toBe('refused');
    expect(answer?.code).toBe('E_EXTENSION_REACH');
    expect(answer?.message).toMatch(/resolved '@agentix-e\/db-node\/core' at run time/);
  });
});

describe('S47 — the application that installed the guard is not refused by it', () => {
  it('resolves the package from the host, with every extension root registered', () => {
    // The guard is installed and knows six extension roots by the time this answers. A
    // resolution from this process is admitted because the question is *who is asking*:
    // the deployment's own code is outside every extension root.
    expect(host.ready.selfReach.error).toBeUndefined();
    expect(host.ready.selfReach.resolved).toBe('function');
  });
});
