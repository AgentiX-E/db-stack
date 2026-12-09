/**
 * IT-246 — the declaration the runtime never read, the scope nothing printed, and the key
 * one symbol for the whole process.
 *
 * Three gaps in issue #2, and they share one shape: the runtime knew less than the
 * documentation claimed, and what it did not know it answered with a silence.
 *
 * **G3.** `check-gates` read `novadb` from a package's manifest; `startExtensionHost` took
 * a declaration argument that defaulted to `{}`. A split install therefore booted green,
 * printing "1 split package(s) declare none" about a package that had declared four
 * exports and `singleton` — a false statement produced by a default.
 *
 * **G5.** A budget of 60 kept in the process store is 60 per member of a cluster, so a
 * three-member cluster grants 180, and every member's boot diagnosis is green while that
 * is true. Nothing in the boot path said what the store's scope was.
 *
 * **G7.** `SHARED_STORE_KEY` is one `Symbol.for` for the whole process, so two hosts in it
 * — a gateway serving two tenants — read each other's rows.
 *
 * @module @agentix-e/db-node/extension/__tests__/IT246-the-runtime-reads-the-declaration
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CopySubject, ICopyProbe } from '../../health/copy-evidence.js';
import { readCopyDeclarations } from '../../health/copy-evidence.js';
import type { CopyDiagnosis } from '../../health/diagnose-copies.js';
import { diagnoseCopies } from '../../health/diagnose-copies.js';
import { SharedDependencyCopiesError } from '../../health/diagnose-copies.js';
import { PROCESS_LOCAL_STORE, startExtensionHost } from '../host.js';
import { MirroredStore, SharedStore, sharedStore } from '../shared-store.js';
import { createExtensionContext, storeKeyFor } from '../ExtensionContext.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function copyAt(name: string, manifest: Record<string, unknown> | null): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'it246-'));
  directories.push(directory);
  const path = join(directory, name);
  await mkdir(path, { recursive: true });
  if (manifest !== null) await writeFile(join(path, 'package.json'), JSON.stringify(manifest), 'utf8');
  return path;
}

/** A probe that answers from a table, so a case can lay out any install it wants. */
class TableProbe implements ICopyProbe {
  constructor(private readonly table: Record<string, Record<string, string>>) {}

  async resolve(packageName: string, dir: string): Promise<{ path: string; version: string } | null> {
    const path = this.table[dir]?.[packageName];
    return path === undefined ? null : { path, version: '1.0.0' };
  }

  async declaredRange(): Promise<string> {
    return '^1.0.0';
  }
}

const host = { name: '@acme/host', version: '1.0.0' };

describe('G3 — the declaration comes from the copy that is installed', () => {
  it('merges what two copies declare, because the risk is the union', async () => {
    const one = await copyAt('one', { name: '@acme/kit', novadb: { singleton: true } });
    const two = await copyAt('two', { name: '@acme/kit', novadb: { moduleScopeState: ['put', 'get'] } });

    const declarations = await readCopyDeclarations([
      { packageName: '@acme/kit', version: '1.0.0', path: one, declaredBy: 'a', declaredRange: '^1' },
      { packageName: '@acme/kit', version: '2.0.0', path: two, declaredBy: 'b', declaredRange: '^2' },
    ]);

    expect(declarations.declarations['@acme/kit']).toEqual({
      singleton: true,
      moduleScopeState: ['get', 'put'],
    });
    expect(declarations.unknown).toEqual([]);
  });

  it('tells a manifest that declares nothing apart from one that cannot be read', async () => {
    const quiet = await copyAt('quiet', { name: '@acme/quiet' });
    const gone = join(quiet, '..', 'never-written');

    const declarations = await readCopyDeclarations([
      { packageName: '@acme/quiet', version: '1.0.0', path: quiet, declaredBy: 'a', declaredRange: '^1' },
      { packageName: '@acme/gone', version: '1.0.0', path: gone, declaredBy: 'a', declaredRange: '^1' },
    ]);

    expect(declarations.declarations).toEqual({});
    expect(declarations.unknown).toEqual(['@acme/gone']);
  });

  it('refuses a split install with no declaration argument, because the manifests declare state', async () => {
    const left = await copyAt('left', { name: '@acme/kit', novadb: { singleton: true } });
    const right = await copyAt('right', { name: '@acme/kit', novadb: { singleton: true } });
    const probe = new TableProbe({ '/srv/db': { '@acme/kit': left }, '/app/ext/a': { '@acme/kit': right } });
    const subjects: CopySubject[] = [
      { declaredBy: '@acme/host', dir: '/srv/db' },
      { declaredBy: 'writer', dir: '/app/ext/a' },
    ];

    const attempt = startExtensionHost({
      host,
      extensions: [],
      sharedPackages: ['@acme/kit'],
      subjects,
      probe,
      io: {
        readSource: async () => 'export const activate = () => 1;',
        importModule: async () => ({ activate: () => 1 }),
      },
    });

    await expect(attempt).rejects.toBeInstanceOf(SharedDependencyCopiesError);
    const failure = (await attempt.catch((error: unknown) => error)) as SharedDependencyCopiesError;
    expect(failure.message).toContain('process-unique identity');
  });

  it('boots green when the split copies declare nothing, and says so with a count it counted', async () => {
    const left = await copyAt('left', { name: '@acme/kit' });
    const right = await copyAt('right', { name: '@acme/kit' });
    const probe = new TableProbe({ '/srv/db': { '@acme/kit': left }, '/app/ext/a': { '@acme/kit': right } });

    const started = await startExtensionHost({
      host,
      extensions: [],
      sharedPackages: ['@acme/kit'],
      subjects: [
        { declaredBy: '@acme/host', dir: '/srv/db' },
        { declaredBy: 'writer', dir: '/app/ext/a' },
      ],
      probe,
      io: {
        readSource: async () => 'export const activate = () => 1;',
        importModule: async () => ({ activate: () => 1 }),
      },
    });

    expect(started.copies?.ok).toBe(true);
    expect(started.copies?.message).toContain('1 split package(s) declare none');
  });

  it('lets an explicit declaration override the manifest, not replace every package’s', async () => {
    // Both packages are split, so the outcome can only be explained by what each one
    // declares: `kit` is declared safe by hand and boots; `other` keeps its manifest's
    // `singleton` and is refused. A shared copy would have made the case pass for the
    // wrong reason.
    const kitLeft = await copyAt('kit-left', { name: '@acme/kit', novadb: { moduleScopeState: ['put'] } });
    const kitRight = await copyAt('kit-right', { name: '@acme/kit', novadb: { moduleScopeState: ['put'] } });
    const otherLeft = await copyAt('other-left', { name: '@acme/other', novadb: { singleton: true } });
    const otherRight = await copyAt('other-right', { name: '@acme/other', novadb: { singleton: true } });
    const probe = new TableProbe({
      '/srv/db': { '@acme/kit': kitLeft, '@acme/other': otherLeft },
      '/app/ext/a': { '@acme/kit': kitRight, '@acme/other': otherRight },
    });

    const attempt = startExtensionHost({
      host,
      extensions: [],
      sharedPackages: ['@acme/kit', '@acme/other'],
      subjects: [
        { declaredBy: '@acme/host', dir: '/srv/db' },
        { declaredBy: 'writer', dir: '/app/ext/a' },
      ],
      probe,
      // kit is declared safe by hand; other keeps its manifest's declaration.
      declarations: { '@acme/kit': {} },
      io: {
        readSource: async () => 'export const activate = () => 1;',
        importModule: async () => ({ activate: () => 1 }),
      },
    });

    await expect(attempt).rejects.toBeInstanceOf(SharedDependencyCopiesError);
    const failure = (await attempt.catch((error: unknown) => error)) as SharedDependencyCopiesError;
    expect(failure.message).toContain('@acme/other');
    expect(failure.message).not.toContain('@acme/kit');
  });

  it('treats a split it could not read as a refusal, in the diagnosis itself', () => {
    const diagnosis: CopyDiagnosis = diagnoseCopies(
      [
        { packageName: '@acme/kit', version: '1', path: '/a', declaredBy: 'a', declaredRange: '^1' },
        { packageName: '@acme/kit', version: '2', path: '/b', declaredBy: 'b', declaredRange: '^2' },
      ],
      {},
      { unknown: ['@acme/kit'] },
    );

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.duplicates[0]?.unreadable).toBe(true);
    expect(diagnosis.message).toContain('its manifest could not be read');
  });
});

describe('G5 — the store says what it is shared across', () => {
  it('reports process scope for the store two copies agree on', () => {
    expect(sharedStore().scope).toBe('process');
    expect(new SharedStore(Symbol('IT246.local')).scope).toBe('process');
  });

  it('reports shared scope for a store a host replicated', () => {
    const store = new MirroredStore(new SharedStore(Symbol('IT246.mirrored')), {
      load: async () => ({}),
      put: async () => undefined,
      remove: async () => undefined,
    });

    expect(store.scope).toBe('shared');
  });

  it('warns when a member of a cluster hands out a store that cannot leave the process', async () => {
    const io = { readSource: async () => '', importModule: async () => ({}) };

    const started = await startExtensionHost({
      host,
      extensions: [],
      memberOf: { kind: 'cluster', name: 'orders' },
      io,
    });

    expect(started.storeScope).toBe('process');
    expect(started.warnings).toHaveLength(1);
    expect(started.warnings[0]).toContain(PROCESS_LOCAL_STORE);
    expect(started.warnings[0]).toContain("cluster 'orders'");
    expect(started.warnings[0]).toContain('60 per member');
  });

  it('says nothing when the store it hands out already crosses the boundary', async () => {
    const store = new MirroredStore(new SharedStore(Symbol('IT246.crossed')), {
      load: async () => ({}),
      put: async () => undefined,
      remove: async () => undefined,
    });

    const started = await startExtensionHost({
      host,
      extensions: [],
      store,
      memberOf: { kind: 'federation', name: 'eu' },
      io: { readSource: async () => '', importModule: async () => ({}) },
    });

    expect(started.storeScope).toBe('shared');
    expect(started.warnings).toEqual([]);
  });

  it('says nothing when the host is not a member of anything', async () => {
    const started = await startExtensionHost({
      host,
      extensions: [],
      io: { readSource: async () => '', importModule: async () => ({}) },
    });

    expect(started.warnings).toEqual([]);
  });
});

describe('G7 — the default key belongs to the host, not to the process', () => {
  it('gives two hosts in one process two cells', () => {
    const tenantA = createExtensionContext({ host: { name: 'tenant-a', version: '1.0.0' } });
    const tenantB = createExtensionContext({ host: { name: 'tenant-b', version: '1.0.0' } });

    tenantA.store.set('row:1', { by: 'tenant-a' });

    expect(tenantB.store.get('row:1')).toBeUndefined();
  });

  it('gives two copies of one host the same cell, which is the point of the store', () => {
    const identity = { name: 'same-host', version: '3.1.0' };

    expect(storeKeyFor(identity)).toBe(storeKeyFor(identity));
    createExtensionContext({ host: identity }).store.set('row:2', 2);

    expect(createExtensionContext({ host: identity }).store.get('row:2')).toBe(2);
  });

  it('does not change the key with the version, so a hot upgrade keeps its rows', () => {
    expect(storeKeyFor({ name: 'a-host', version: '1.0.0' })).toBe(storeKeyFor({ name: 'a-host', version: '1.1.0' }));
  });
});
