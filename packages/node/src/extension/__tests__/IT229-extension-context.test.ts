/**
 * IT-229 — what an extension is handed, and what it may not build for itself.
 *
 * The premise of issue #1 is that a second copy of a package shares nothing and
 * says nothing. There are exactly two ways out: process-unique state must come
 * from an object the host owns, or the extension must not be loadable. These
 * cases ask for both, and for the scanner that is the boundary between them.
 *
 * The scanner is the part that has to be asked carefully: a guard that fires on
 * the word `@agentix-e/db-node` inside a comment would reject correct code, and a
 * guard that misses `import('@agentix-e/db-node')` would admit the one import an
 * extension author writes when they think they are being clever.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { ProviderRegistry } from '../../core/provider.js';
import { ExtensionRegistry } from '../ExtensionRegistry.js';
import {
  CORE_PACKAGE,
  ExtensionLoadError,
  createExtensionContext,
  loadExtension,
  scanModule,
} from '../ExtensionContext.js';
import { SHARED_STORE_KEY, SharedStore, sharedStore } from '../shared-store.js';
import { releaseReachGuard } from '../reach-guard.js';

const host = { name: 'db-node-host', version: '2.0.0' };

/** A store under a key of this test's own, so cases cannot see each other's rows. */
const privateKey = (): symbol => Symbol.for(`IT229.${Math.random().toString(36).slice(2)}`);

/** The literals in import position — what the graph walk follows. */
const specifiersOf = (source: string): readonly string[] => scanModule(source).specifiers;

describe('the store two copies agree on', () => {
  it('shows a row written through one store to the next one built from the same key', () => {
    // A key of this case's own: the claim is about two stores built from one key, and
    // asserting an absolute size on the process-wide store would make this case depend
    // on which other file ran first in the worker.
    const key = privateKey();
    const first = sharedStore(key);
    first.set('row:1', { id: 1 });

    // A second copy of the file knows only the key. That is the whole mechanism:
    // `Symbol.for` is a process-global registry, so both copies compute the same
    // symbol and therefore reach the same cell on `globalThis`.
    const second = sharedStore(key);

    expect(second.get('row:1')).toEqual({ id: 1 });
    expect(second.size).toBe(1);
  });

  it('keeps the cell on globalThis, where a copy that never ran this module can find it', () => {
    const store = sharedStore();
    store.set('row:2', 2);

    const holder = globalThis as unknown as Record<symbol, { entries: Map<string, unknown> } | undefined>;
    expect(holder[SHARED_STORE_KEY]?.entries.get('row:2')).toBe(2);
  });

  it('records each writer once, in stable order, and names its keys in stable order', () => {
    const store = sharedStore(privateKey());
    store.set('b', 1);
    store.set('a', 2);

    store.markWriter('2.0.0').markWriter('1.0.0').markWriter('2.0.0');

    expect(store.keys()).toEqual(['a', 'b']);
    expect(store.writers).toEqual(['1.0.0', '2.0.0']);
    expect(store.size).toBe(2);
  });

  it('answers for a key it does not hold instead of throwing', () => {
    const store = sharedStore(privateKey());

    expect(store.get('missing')).toBeUndefined();
    expect(store.delete('missing')).toBe(false);
    expect(store.has('missing')).toBe(false);
  });

  it('clears both the rows and the writers, so a restarted host reports nobody', () => {
    const store = sharedStore(privateKey());
    store.set('a', 1);
    store.markWriter('1.0.0');

    store.clear();

    expect(store.size).toBe(0);
    expect(store.writers).toEqual([]);
  });

  it('shares nothing with a store built under another key', () => {
    const mine = sharedStore(privateKey());
    const other = sharedStore(privateKey());
    mine.set('row:3', 3);

    expect(other.get('row:3')).toBeUndefined();
    expect(other.size).toBe(0);
  });

  it('is the same cell for a directly constructed store as for the factory', () => {
    const key = privateKey();
    const built = new SharedStore(key);
    built.set('row:4', 4);

    expect(sharedStore(key).get('row:4')).toBe(4);
  });
});

describe('the context the host hands out', () => {
  it('owns one provider registry, one extension registry and the process store', () => {
    const context = createExtensionContext({ host });

    expect(context.providers).toBeInstanceOf(ProviderRegistry);
    expect(context.extensions).toBeInstanceOf(ExtensionRegistry);
    expect(context.store).toBeInstanceOf(SharedStore);
    expect(context.host).toEqual({ name: 'db-node-host', version: '2.0.0' });
  });

  it('keeps the registries the host constructed rather than replacing them', () => {
    const providers = new ProviderRegistry();
    const extensions = new ExtensionRegistry();

    const context = createExtensionContext({ host, providers, extensions });

    expect(context.providers).toBe(providers);
    expect(context.extensions).toBe(extensions);
  });

  it('hands every context the same store and its own registries', () => {
    const one = createExtensionContext({ host });
    const two = createExtensionContext({ host });

    one.store.set('row:5', 5);

    expect(two.store.get('row:5')).toBe(5);
    expect(one.providers).not.toBe(two.providers);
  });
});

describe('what an extension may not do', () => {
  it('reads every shape in which a module can be named', () => {
    const source = [
      "import { a } from 'pkg-static';",
      "import 'pkg-side-effect';",
      "import * as ns from 'pkg-namespace';",
      "export { b } from 'pkg-reexport';",
      "export * from 'pkg-star';",
      "const c = await import('pkg-dynamic');",
      "const d = require('pkg-require');",
    ].join('\n');

    expect(specifiersOf(source)).toEqual([
      'pkg-static',
      'pkg-side-effect',
      'pkg-namespace',
      'pkg-reexport',
      'pkg-star',
      'pkg-dynamic',
      'pkg-require',
    ]);
  });

  it('does not read a specifier out of a comment or an ordinary string', () => {
    const source = [
      "// import { a } from 'in-a-line-comment';",
      "/* import { b } from 'in-a-block-comment'; */",
      'const text = \'import { c } from "not-an-import"\';',
      "const explanation = `require('also-not-an-import')`;",
      "import { real } from 'the-only-one';",
    ].join('\n');

    expect(specifiersOf(source)).toEqual(['the-only-one']);
  });

  it('ends a line comment at the end of the text, where there is no newline to find', () => {
    // A file whose last line is a comment has no `\n` after it. The scan must
    // stop at the end of the text rather than searching past it.
    expect(specifiersOf("import { a } from 'kept-a';\n// tail comment, no newline")).toEqual(['kept-a']);
    expect(specifiersOf("// import { a } from 'never-seen'")).toEqual([]);
  });

  it('ends an unterminated block comment at the end of the text', () => {
    // A truncated or malformed file is exactly the input a guard must not loop on.
    expect(specifiersOf("import { a } from 'kept-b';\n/* unterminated")).toEqual(['kept-b']);
    expect(specifiersOf("/* import { a } from 'never-seen'")).toEqual([]);
  });

  it('reads an escaped quote as part of the specifier rather than as its end', () => {
    // `'pkg-\'quoted'` is one string. A scanner that ends at the backslash-quote
    // sees two specifiers, and the second one is nonsense.
    expect(specifiersOf(String.raw`import { x } from 'pkg-\'quoted';`)).toEqual(["pkg-'quoted"]);
  });

  it('survives a text that ends in the middle of an escape', () => {
    // The last character is a backslash with nothing after it: `source[cursor + 1]`
    // is undefined. The scan must stop with what it has read — an unterminated
    // string cannot hide a core import, so reading it is enough — and must not
    // run past the end of the text.
    expect(specifiersOf("import { x } from 'truncated" + '\\')).toEqual(['truncated']);
  });

  it('refuses an extension that imports the core package, and never imports it', async () => {
    const imported: string[] = [];
    const io = {
      readSource: async () => "import { ProviderRegistry } from '@agentix-e/db-node/core';\n",
      importModule: async (file: string) => {
        imported.push(file);
        return { activate: () => undefined };
      },
    };

    const attempt = loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    await expect(attempt).rejects.toBeInstanceOf(ExtensionLoadError);
    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
    await expect(attempt).rejects.toThrow(
      /E_EXTENSION_IMPORTS_CORE: \/app\/ext\/index\.js imports '@agentix-e\/db-node\/core'/,
    );
    expect(imported).toEqual([]);
  });

  it('refuses the bare package name too, not only its subpaths', async () => {
    const io = {
      readSource: async () => "import { token } from '@agentix-e/db-node';\n",
      importModule: async () => ({ activate: () => undefined }),
    };

    await expect(loadExtension('/app/ext/index.js', createExtensionContext({ host }), io)).rejects.toMatchObject({
      code: 'E_EXTENSION_IMPORTS_CORE',
    });
  });

  it('admits a different package whose name merely starts the same way', async () => {
    const io = {
      readSource: async () => "import { helper } from '@agentix-e/db-node-compat';\n",
      importModule: async () => ({ activate: () => 'activated' }),
    };

    const loaded = await loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    expect(loaded.activation).toBe('activated');
  });

  it('names the file it could not read instead of reporting a missing activate', async () => {
    const io = {
      readSource: async () => null,
      importModule: async () => ({ activate: () => undefined }),
    };

    await expect(loadExtension('/app/ext/gone.js', createExtensionContext({ host }), io)).rejects.toMatchObject({
      code: 'E_EXTENSION_UNREADABLE',
    });
    await expect(loadExtension('/app/ext/gone.js', createExtensionContext({ host }), io)).rejects.toThrow(
      /\/app\/ext\/gone\.js/,
    );
  });

  it('refuses a module that exports no activate', async () => {
    const io = {
      readSource: async () => 'export const value = 1;\n',
      importModule: async () => ({ value: 1 }),
    };

    await expect(loadExtension('/app/ext/index.js', createExtensionContext({ host }), io)).rejects.toMatchObject({
      code: 'E_EXTENSION_NO_ACTIVATE',
    });
  });

  it('calls activate with the exact context object and returns what it produced', async () => {
    const context = createExtensionContext({ host });
    const seen: unknown[] = [];
    const io = {
      readSource: async () => 'export function activate() {}\n',
      importModule: async () => ({
        activate: (given: unknown) => {
          seen.push(given);
          return { slot: 'ext.one' };
        },
      }),
    };

    const loaded = await loadExtension('/app/ext/index.js', context, io);

    expect(seen).toEqual([context]);
    expect(loaded.activation).toEqual({ slot: 'ext.one' });
  });

  it('keeps the cause of a failing activate instead of reporting a bare failure', async () => {
    const cause = new Error('port 5432 is already taken');
    const io = {
      readSource: async () => 'export function activate() {}\n',
      importModule: async () => ({
        activate: () => {
          throw cause;
        },
      }),
    };

    const attempt = loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    await expect(attempt).rejects.toMatchObject({
      code: 'E_EXTENSION_ACTIVATE_FAILED',
      cause,
    });
    await expect(attempt).rejects.toThrow(/port 5432 is already taken/);
  });

  it('reports a thrown value that is not an Error by its own text', async () => {
    // Extensions are third-party modules. A rejected promise carrying a string is
    // legal JavaScript, and an operator still needs to read what it said.
    const io = {
      readSource: async () => 'export function activate() {}\n',
      importModule: async () => ({
        activate: () => {
          // eslint-disable-next-line no-throw-literal -- the branch under test receives a value that is not an Error
          throw 'engine refused the handshake';
        },
      }),
    };

    const attempt = loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_ACTIVATE_FAILED' });
    await expect(attempt).rejects.toThrow(/engine refused the handshake/);
  });

  it('says which package the guard is about, in one place', () => {
    expect(CORE_PACKAGE).toBe('@agentix-e/db-node');
  });
});

describe('the loader as a host uses it, with a filesystem and a real import', () => {
  /**
   * The default ports are the ones no unit test drives: `readFile` and a dynamic
   * `import`. They are also the ones every host uses, so leaving them to the E2E
   * suite would make the in-package cases measure a loader that only exists in tests.
   */
  const workdir = mkdtempSync(join(tmpdir(), 'it229-'));
  afterAll(() => rmSync(workdir, { recursive: true, force: true }));

  it('loads a module from disk and hands it the context', async () => {
    const entry = join(workdir, 'good.mjs');
    writeFileSync(
      entry,
      [
        'export const marker = 7;',
        'export function activate(context) {',
        "  context.store.set('real:row', { from: 'disk' });",
        '  return { activated: true };',
        '}',
      ].join('\n'),
    );
    const context = createExtensionContext({ host });

    const loaded = await loadExtension(entry, context);

    expect(loaded.activation).toEqual({ activated: true });
    expect(context.store.get('real:row')).toEqual({ from: 'disk' });
  });

  it('refuses a path that is not there, rather than letting the import report it', async () => {
    const entry = join(workdir, 'absent.mjs');

    await expect(loadExtension(entry, createExtensionContext({ host }))).rejects.toMatchObject({
      code: 'E_EXTENSION_UNREADABLE',
    });
  });

  it('lets a module that throws on evaluation fail as itself, not as a load refusal', async () => {
    const entry = join(workdir, 'throws.mjs');
    writeFileSync(entry, "throw new Error('evaluated and unhappy');\n");

    await expect(loadExtension(entry, createExtensionContext({ host }))).rejects.toThrow('evaluated and unhappy');
  });
});

afterAll(() => releaseReachGuard());
