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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { ProviderRegistry } from '../../core/provider.js';
import { ExtensionLoadError, createExtensionContext } from '../ExtensionContext.js';
import { ExtensionRegistry } from '../ExtensionRegistry.js';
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

  it('skips the diagnosis entirely when no shared package is declared', async () => {
    const probe = new TableProbe({});
    const io = {
      readSource: async () => 'export const activate = () => 1;',
      importModule: async () => ({ activate: () => 1 }),
    };

    const started = await startExtensionHost({ host, extensions: [], probe, io });

    expect(started.copies).toBeNull();
    expect(probe.asked).toEqual([]);
  });

  it('resolves from the host directory and from each extension, by default', async () => {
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

    expect(probe.asked).toEqual([`@acme/kit@${process.cwd()}`, '@acme/kit@/app/ext/a']);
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
});
