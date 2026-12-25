/**
 * IT-236 — the boot path, in the order a refusal has to happen.
 *
 * The three pieces existed and were separate: build a context, load extensions,
 * diagnose a split install. Nothing put them in one place, so the diagnosis was
 * available and never run, and the order it must run in was prose.
 *
 * The order is the assertion here: the layout is checked **before** any extension is
 * evaluated, because `activate` is where a second pool is opened. A host that
 * diagnoses after loading has already paid the cost it was trying to avoid.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { ContractId } from '@agentix-e/db-specs';

import { ProviderContractMismatchError, ProviderRegistry, token } from '../../core/provider.js';
import type { ExtensionHostContract } from '../host.js';
import { ExtensionLoadError, createExtensionContext } from '../ExtensionContext.js';
import { ExtensionRegistry } from '../ExtensionRegistry.js';
import { ownPackageRoot } from '../own-root.js';
import { releaseReachGuard } from '../reach-guard.js';
import { startExtensionHost } from '../host.js';
import type { ICopyProbe } from '../../health/copy-evidence.js';
import { SharedDependencyCopiesError } from '../../health/diagnose-copies.js';
import { SharedStore, sharedStore } from '../shared-store.js';

const host = { name: '@acme/host', version: '2.0.0' };

/** A probe that answers from a table, and records every directory it was asked about. */
class TableProbe implements ICopyProbe {
  readonly asked: string[] = [];

  constructor(private readonly table: Record<string, { path: string; version: string }>) {}

  async resolve(packageName: string, dir: string) {
    this.asked.push(`${packageName}@${dir}`);
    return this.table[dir] ?? null;
  }

  async declaredRange(): Promise<string> {
    return '^1.0.0';
  }
}

const splitTable = (dir: string) => ({
  [dir]: { path: `${dir}/node_modules/@acme/kit`, version: '1.0.0' },
  '/app/ext/a': { path: '/app/ext/a/node_modules/@acme/kit', version: '2.0.0' },
});

describe('startExtensionHost', () => {
  it('loads every extension, in order, with one context and the name the host chose', async () => {
    const seen: unknown[] = [];
    const loaded: string[] = [];
    const io = {
      readSource: async () => 'export function activate() {}',
      importModule: async (file: string) => {
        loaded.push(file);
        return {
          activate: (context: unknown) => {
            seen.push(context);
            return { slot: file };
          },
        };
      },
    };

    const started = await startExtensionHost({
      host,
      extensions: [
        { name: 'writer', entry: '/app/ext/a/index.mjs' },
        { name: 'reader', entry: '/app/ext/b/index.mjs' },
      ],
      io,
    });

    expect(started.started.map((extension) => extension.name)).toEqual(['writer', 'reader']);
    expect(started.started.map((extension) => extension.activation)).toEqual([
      { slot: '/app/ext/a/index.mjs' },
      { slot: '/app/ext/b/index.mjs' },
    ]);
    expect(loaded).toEqual(['/app/ext/a/index.mjs', '/app/ext/b/index.mjs']);
    expect(seen).toEqual([started.context, started.context]);
  });

  it('diagnoses the core package when no shared package is declared, and backs off on []', async () => {
    // IT-285: the default is the package every extension is refused at run time, because a
    // host holding two copies of it is the state the diagnosis exists to report. `[]` is the
    // way to say "do not look", and it is the only way to get `null` back.
    const probe = new TableProbe({});
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    const started = await startExtensionHost({ host, extensions: [], probe, io });
    expect(started.copies?.ok).toBe(true);
    // One question per *distinct* directory: where the package lives and where the host was
    // started are the same directory under `pnpm test`, and two under a runner that starts
    // somewhere else — Stryker's dry run does, and this assertion read `[…] to have a length of
    // 1 but got 2` there. The count is a property of the runner; the set is the contract.
    expect(probe.asked).toEqual(
      [...new Set([ownPackageRoot(), process.cwd()])].map((dir) => `@agentix-e/db-node@${dir}`),
    );

    const skipped = await startExtensionHost({
      host,
      extensions: [],
      probe: new TableProbe({}),
      io,
      sharedPackages: [],
    });
    expect(skipped.copies).toBeNull();
  });

  it('resolves from where the host lives, where it was started, and each extension', async () => {
    const probe = new TableProbe({});
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    await startExtensionHost({
      host,
      extensions: [{ name: 'writer', entry: '/app/ext/a/index.mjs' }],
      sharedPackages: ['@acme/kit'],
      probe,
      io,
    });

    // IT-292: the host's own package root is the first subject, because that is the directory
    // its copy of a shared package is in — and the one a host started from anywhere else still
    // has. `process.cwd()` is the second, and the two are deduplicated because one directory is
    // one question. Under `pnpm test` they coincide and one entry is asked once; a runner that
    // starts elsewhere makes them two, so the assertion is the ordered set rather than a count.
    // A real host started outside its install root is S69's case.
    const hostDirs = [...new Set([ownPackageRoot(), process.cwd()])];
    expect(probe.asked).toEqual([...hostDirs.map((dir) => `@acme/kit@${dir}`), '@acme/kit@/app/ext/a']);
  });

  it('uses the subjects it was given instead of the defaults', async () => {
    const probe = new TableProbe({});
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    await startExtensionHost({
      host,
      extensions: [],
      sharedPackages: ['@acme/kit'],
      subjects: [{ declaredBy: '@acme/host', dir: '/srv/db' }],
      probe,
      io,
    });

    expect(probe.asked).toEqual(['@acme/kit@/srv/db']);
  });

  it('refuses a split install before the first extension is evaluated', async () => {
    const imported: string[] = [];
    const probe = new TableProbe(splitTable('/srv/db'));
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async (file: string) => {
        imported.push(file);
        return { activate: () => 1 };
      },
    };

    const attempt = startExtensionHost({
      host,
      extensions: [{ name: 'writer', entry: '/app/ext/a/index.mjs' }],
      sharedPackages: ['@acme/kit'],
      subjects: [
        { declaredBy: '@acme/host', dir: '/srv/db' },
        { declaredBy: 'writer', dir: '/app/ext/a' },
      ],
      declarations: { '@acme/kit': { singleton: true } },
      probe,
      io,
    });

    await expect(attempt).rejects.toBeInstanceOf(SharedDependencyCopiesError);
    expect(imported).toEqual([]);
  });

  it('refuses a split it cannot vouch for, with no declaration argument at all', async () => {
    const probe = new TableProbe(splitTable('/srv/db'));
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    // The boot path used to take a declaration argument that defaulted to `{}`, so a
    // split install booted green with the message "1 split package(s) declare none" about
    // a package it had never looked at. These paths do not exist on disk, so the copies
    // declare nothing that can be read — which is a refusal, not a reassurance.
    const attempt = startExtensionHost({
      host,
      extensions: [],
      sharedPackages: ['@acme/kit'],
      subjects: [
        { declaredBy: '@acme/host', dir: '/srv/db' },
        { declaredBy: 'writer', dir: '/app/ext/a' },
      ],
      probe,
      io,
    });

    await expect(attempt).rejects.toBeInstanceOf(SharedDependencyCopiesError);
    const failure = (await attempt.catch((error: unknown) => error)) as SharedDependencyCopiesError;
    expect(failure.message).toContain('its manifest could not be read');
  });

  it('loads a real module from disk when no module I/O is injected', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'it236-'));
    afterAll(() => rmSync(workdir, { recursive: true, force: true }));
    const entry = join(workdir, 'ext.mjs');
    writeFileSync(entry, 'export function activate(context) { context.store.set("IT236.disk", 1); return "disk"; }');

    const started = await startExtensionHost({
      host,
      extensions: [{ name: 'disk', entry }],
      sharedPackages: ['@acme/absent'],
    });

    expect(started.started[0]?.activation).toBe('disk');
    expect(started.context.store.get('IT236.disk')).toBe(1);
    expect(started.copies?.duplicates).toEqual([]);
  });

  it('starts from a pinned layout and reports the clean diagnosis', async () => {
    const probe = new TableProbe({ '/srv/db': { path: '/srv/db/node_modules/@acme/kit', version: '2.0.0' } });
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    const started = await startExtensionHost({
      host,
      extensions: [],
      sharedPackages: ['@acme/kit'],
      subjects: [{ declaredBy: '@acme/host', dir: '/srv/db' }],
      declarations: { '@acme/kit': { singleton: true } },
      probe,
      io,
    });

    expect(started.copies?.ok).toBe(true);
    expect(started.copies?.duplicates).toEqual([]);
  });

  it('fails any split when the host asked for that, even with no declaration', async () => {
    const probe = new TableProbe(splitTable('/srv/db'));
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    const attempt = startExtensionHost({
      host,
      extensions: [],
      sharedPackages: ['@acme/kit'],
      subjects: [
        { declaredBy: '@acme/host', dir: '/srv/db' },
        { declaredBy: 'writer', dir: '/app/ext/a' },
      ],
      failOnAnySplit: true,
      probe,
      io,
    });

    await expect(attempt).rejects.toBeInstanceOf(SharedDependencyCopiesError);
  });

  it('hands the context the registries and the store it was given', async () => {
    const providers = new ProviderRegistry();
    const registry = new ExtensionRegistry();
    const store = new SharedStore(Symbol.for('IT236.store'));
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    const started = await startExtensionHost({ host, extensions: [], providers, registry, store, io });

    expect(started.context.providers).toBe(providers);
    expect(started.context.extensions).toBe(registry);
    expect(started.context.store).toBe(store);
    expect(started.context.host).toEqual({ name: '@acme/host', version: '2.0.0' });
  });

  it('hands out a process store under the host’s own key, which two copies of it agree on', async () => {
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    const started = await startExtensionHost({ host, extensions: [], io });
    started.context.store.set('IT236.shared', 7);

    expect(started.storeScope).toBe('process');
    // The same host identity reaches the same cell, which is what two copies of the
    // package agree on.
    expect(createExtensionContext({ host }).store.get('IT236.shared')).toBe(7);
    // A different host in the same process does not, which is the tenant boundary the
    // single `Symbol.for` could not draw.
    expect(
      createExtensionContext({ host: { name: 'other-host', version: '2.0.0' } }).store.get('IT236.shared'),
    ).toBeUndefined();
  });

  it('aborts the boot on the first extension that cannot be loaded, naming it', async () => {
    const io = {
      readSource: async (file: string) =>
        file.includes('broken') ? 'export const value = 1;' : 'export const activate = () => 1;',
      importModule: async (file: string) => (file.includes('broken') ? { value: 1 } : { activate: () => 1 }),
    };

    const attempt = startExtensionHost({
      host,
      extensions: [
        { name: 'broken', entry: '/app/ext/broken.mjs' },
        { name: 'fine', entry: '/app/ext/fine.mjs' },
      ],
      io,
    });

    await expect(attempt).rejects.toBeInstanceOf(ExtensionLoadError);
    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_NO_ACTIVATE', extension: '/app/ext/broken.mjs' });
  });

  describe('the contract the host serves', () => {
    const contract: ExtensionHostContract = {
      contractId: 'db-node.host' as ContractId,
      contractVersion: '2.0.0',
      compatibilityLevel: 'exact',
      contractEpoch: 7,
      priorityCeiling: 100,
    };

    /**
     * An extension whose manifest says what the case needs it to say.
     *
     * The loader reads the manifest from the resolved root and the source from the entry,
     * so both are answered from one table — a fake that served every path the same text
     * would make the manifest the source, and the contract check would be reading the
     * wrong bytes.
     */
    const ioFor = (manifest: unknown, activated: string[] = []) => {
      const files: Record<string, string> = {
        '/app/ext/a/package.json': JSON.stringify(manifest),
        '/app/ext/a/index.mjs': 'export function activate() {}',
      };
      return {
        readSource: async (file: string) => files[file] ?? null,
        importModule: async () => ({
          activate: () => {
            activated.push('/app/ext/a/index.mjs');
            return { started: true };
          },
        }),
      };
    };

    const declaring = (overrides: Record<string, string> = {}) => ({
      name: '@acme/ext',
      version: '1.0.0',
      novadb: {
        contract: {
          contractId: 'db-node.host',
          contractVersion: '2.0.0',
          compatibilityLevel: 'exact',
          ...overrides,
        },
      },
    });

    it('hands the offer to the context, so an extension can compare its own manifest', async () => {
      const started = await startExtensionHost({
        host,
        extensions: [{ name: 'ext', entry: '/app/ext/a/index.mjs' }],
        contract,
        io: ioFor(declaring()),
      });

      expect(started.context.contract).toEqual(contract);
    });

    it('loads an extension whose declaration is the contract it serves', async () => {
      const activated: string[] = [];
      const started = await startExtensionHost({
        host,
        extensions: [{ name: 'ext', entry: '/app/ext/a/index.mjs' }],
        contract,
        io: ioFor(declaring(), activated),
      });

      expect(activated).toEqual(['/app/ext/a/index.mjs']);
      expect(started.started[0]?.activation).toEqual({ started: true });
    });

    it('refuses another contract before the extension is evaluated', async () => {
      const activated: string[] = [];
      const attempt = startExtensionHost({
        host,
        extensions: [{ name: 'ext', entry: '/app/ext/a/index.mjs' }],
        contract,
        io: ioFor(declaring({ contractId: 'db-node.sidecar' }), activated),
      });

      await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_CONTRACT_MISMATCH' });
      // The claim is the order: a refusal that arrived after `activate` would have the
      // side effects the check exists to prevent.
      expect(activated).toEqual([]);
    });

    it('tells the registry before the first activation, so registrations carry its version', async () => {
      const providers = new ProviderRegistry();
      let stamped: { contractVersion: string; contractEpoch: number } | undefined;
      const io = {
        readSource: async (file: string) =>
          file.endsWith('package.json') ? JSON.stringify(declaring()) : 'export function activate() {}',
        importModule: async () => ({
          activate: () => {
            // The shape a host's `activate` has: register, then read back what the
            // registry says the row is. A binding that happened after the loop would
            // leave this at `0.0.0`/0 and the decision would refuse the set as foreign.
            const probe = token<{ id: string }>('it236.probe');
            providers.register(probe, { id: 'probe' });
            stamped = {
              contractVersion:
                providers.implementations().find((row) => row.token === 'it236.probe')?.contractVersion ?? '',
              contractEpoch: providers.hostContract?.contractEpoch ?? -1,
            };
            return {};
          },
        }),
      };

      await startExtensionHost({
        host,
        extensions: [{ name: 'ext', entry: '/app/ext/a/index.mjs' }],
        providers,
        contract,
        io,
      });

      expect(stamped).toMatchObject({ contractVersion: '2.0.0', contractEpoch: 7 });
    });

    it('refuses a registry that already serves another contract, rather than deciding on two', async () => {
      const providers = new ProviderRegistry({
        contract: { ...contract, contractId: 'db-node.other' as ContractId },
      });

      const attempt = startExtensionHost({ host, extensions: [], providers, contract, io: ioFor(declaring()) });

      await expect(attempt).rejects.toBeInstanceOf(ProviderContractMismatchError);
    });

    it('binds an offer that matches the registry’s, because one host states it twice', async () => {
      const providers = new ProviderRegistry({ contract });

      await startExtensionHost({ host, extensions: [], providers, contract, io: ioFor(declaring()) });

      expect(providers.hostContract).toEqual(contract);
    });

    it('checks nothing when the host states no contract, which is the version before this one', async () => {
      const started = await startExtensionHost({
        host,
        extensions: [{ name: 'ext', entry: '/app/ext/a/index.mjs' }],
        io: ioFor({ name: '@acme/ext', version: '1.0.0' }),
      });

      expect(started.context.contract).toBeUndefined();
      expect(started.context.providers.hostContract).toBeUndefined();
      expect(started.started).toHaveLength(1);
    });

    it('loads an extension that declares nothing when the host said it may', async () => {
      const started = await startExtensionHost({
        host,
        extensions: [{ name: 'ext', entry: '/app/ext/a/index.mjs' }],
        contract: { ...contract, allowUndeclared: true },
        io: ioFor({ name: '@acme/ext', version: '1.0.0' }),
      });

      expect(started.started).toHaveLength(1);
    });
  });

  describe('the split policy is the argument, not the shape of the install', () => {
    // Three calls, one layout: a package installed twice, both copies readable, and
    // neither declaring state. Only `failOnAnySplit` separates them — so a boot path
    // that dropped the flag, or compared it to the wrong literal, answers the same thing
    // three times and the operator's switch does nothing. The mutation gate reported both
    // edits to that comparison as survivors until these cases existed.
    //
    // The copies are real directories with real manifests, because "readable and declares
    // nothing" is exactly the state a synthetic probe cannot produce: an unreadable
    // manifest is a refusal on its own, and every earlier case in this file was about
    // that refusal.
    const work = mkdtempSync(join(tmpdir(), 'it236-policy-'));
    afterAll(() => rmSync(work, { recursive: true, force: true }));

    const copyAt = (dir: string, version: string): void => {
      const copy = join(dir, 'node_modules', '@acme', 'kit');
      mkdirSync(copy, { recursive: true });
      writeFileSync(join(copy, 'package.json'), JSON.stringify({ name: '@acme/kit', version, main: 'index.js' }));
      writeFileSync(join(copy, 'index.js'), 'export const marker = true;\n');
    };

    const hostDir = join(work, 'host');
    const extDir = join(work, 'host', 'ext', 'a');
    copyAt(hostDir, '1.0.0');
    copyAt(extDir, '2.0.0');
    writeFileSync(join(hostDir, 'package.json'), JSON.stringify({ name: '@acme/host', version: '1.0.0' }));
    mkdirSync(extDir, { recursive: true });

    const splitSubjects = [
      { declaredBy: '@acme/host', dir: hostDir },
      { declaredBy: 'writer', dir: extDir },
    ];

    const boot = (options: { failOnAnySplit?: boolean } = {}) =>
      startExtensionHost({
        host,
        extensions: [],
        sharedPackages: ['@acme/kit'],
        subjects: splitSubjects,
        ...options,
      });

    it('boots a split that declares nothing when the host did not ask for more', async () => {
      const started = await boot();

      expect(started.copies?.ok).toBe(true);
      expect(started.copies?.duplicates).toHaveLength(1);
    });

    it('refuses the same split when the host asked for any split to fail', async () => {
      await expect(boot({ failOnAnySplit: true })).rejects.toBeInstanceOf(SharedDependencyCopiesError);
    });

    it('reads the flag as `true`, not as `not false`', async () => {
      // `=== true` is the whole predicate, and the literal is what makes an unset option
      // and an explicit `false` one answer. `=== false` would invert the option: a host
      // that asked for strictness gets the permissive path and a host that said nothing
      // gets neither.
      await expect(boot({ failOnAnySplit: false })).resolves.toMatchObject({ storeScope: 'process' });
    });
  });

  it('leaves a registry that arrived with a contract alone when the host states none', async () => {
    // The boot path binds only when it has something to bind. Calling `bindContract` with
    // nothing would compare the registry's offer against `undefined` and refuse a boot in
    // which two parties never disagreed — a host that composes its registry elsewhere and
    // lets that module own the contract.
    const offer = {
      contractId: 'db-node.host' as ContractId,
      contractVersion: '2.0.0',
      compatibilityLevel: 'exact' as const,
      contractEpoch: 7,
      priorityCeiling: 100,
    };
    const providers = new ProviderRegistry({ contract: offer });

    const started = await startExtensionHost({ host, extensions: [], providers });

    expect(started.context.providers).toBe(providers);
    expect(providers.hostContract).toEqual(offer);
    expect(started.context.contract).toBeUndefined();
  });
});

// The real load in the disk case keeps a guard root for the process; leave the worker as found.
afterAll(() => releaseReachGuard());
