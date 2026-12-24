/**
 * IT-257 — the load path judged by what the scanner reads and what a refusal says.
 *
 * `ExtensionContext.ts` joined the mutation target this iteration and sixty-seven of its
 * edits survived. Two thirds of them were in one function: `scanModuleSpecifiers`, the
 * hand-written scanner that decides whether an extension imports the core package. It
 * skips comments, reads a string only when the token before it names one, and treats a
 * template literal as static when it does not interpolate. Every one of those rules had
 * a test that exercised the happy path and none had a test that put the rule under
 * pressure — a module specifier spelled inside a block comment, an interpolating
 * template, a quote inside a string.
 *
 * The rest were the two bounds the walk enforces, the three shapes a manifest can be
 * wrong in, and the sentences those refusals carry. They are asserted here as text,
 * because the text is the product: an operator reads the sentence, not the code.
 *
 * Survivors that are **equivalent** are recorded in the iteration report rather than
 * blessed here: `prev`'s initial value is only ever compared against `from`/`import`, a
 * `novadb` block that is not an object reads the same field either way, and the string
 * token pushed after a literal cannot change which token is compared next.
 */

import { afterAll, describe, expect, it } from 'vitest';

import type { ContractId } from '@agentix-e/db-specs';

import type { ExtensionContext, IExtensionIo } from '../ExtensionContext.js';
import { releaseReachGuard } from '../reach-guard.js';
import {
  ExtensionLoadError,
  createExtensionContext,
  extensionRoot,
  findCoreImport,
  loadExtension,
  scanModule,
} from '../ExtensionContext.js';

const host = { name: '@acme/host', version: '2.0.0' };

const offer = {
  contractId: 'db-node.host' as ContractId,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact' as const,
};

/** A context that states the given contract, for the refusals that need one. */
function contextWith(contract: Partial<typeof offer> & Record<string, unknown> = {}): ExtensionContext {
  return createExtensionContext({ host, contract: { ...offer, ...contract } });
}

/** An I/O table: files by path, and a module namespace to import at every entry. */
function ioFor(files: Record<string, string>, module: unknown = { activate: () => ({ ok: true }) }): IExtensionIo {
  return {
    readSource: async (file: string) => files[file] ?? null,
    importModule: async () => module,
  };
}

/** The literals in import position — what the graph walk follows. */
const specifiersOf = (source: string): readonly string[] => scanModule(source).specifiers;

describe('the scanner reads a specifier only where one can be written', () => {
  const cases: ReadonlyArray<{ what: string; source: string; found: readonly string[] }> = [
    { what: 'a side-effect import', source: "import '@acme/kit';", found: ['@acme/kit'] },
    { what: 'a default import', source: "import kit from '@acme/kit';", found: ['@acme/kit'] },
    { what: 'a named import across lines', source: "import {\n  a,\n  b,\n} from '@acme/kit';", found: ['@acme/kit'] },
    { what: 'a dynamic import', source: "await import('@acme/kit');", found: ['@acme/kit'] },
    {
      what: 'a require with a space before the call',
      source: "const kit = require ('@acme/kit');",
      found: ['@acme/kit'],
    },
    { what: 'a static template literal', source: 'import(`@acme/kit`);', found: ['@acme/kit'] },
    {
      what: 'an interpolating template literal, which no scanner can resolve',
      source: 'import(`@acme/${name}`);',
      found: [],
    },
    { what: 'a specifier spelled inside a line comment', source: "// import '@acme/kit';\nconst a = 1;", found: [] },
    {
      what: 'a specifier spelled inside a block comment',
      source: "/* import '@acme/kit'; */\nconst a = 1;",
      found: [],
    },
    {
      what: 'a block comment that is never closed',
      source: "const a = 1; /* import '@acme/kit';",
      found: [],
    },
    {
      what: 'a string that merely contains an import statement',
      source: 'const note = "import \'@acme/kit\';";',
      found: [],
    },
    { what: 'two specifiers, in source order', source: "import 'a';\nimport 'b';", found: ['a', 'b'] },
    {
      what: 'a comment between the keyword and the literal',
      source: "import /* here */ '@acme/kit';",
      found: ['@acme/kit'],
    },
  ];

  for (const { what, source, found } of cases) {
    it(`reads ${what}`, () => {
      expect(specifiersOf(source)).toEqual(found);
    });
  }
});

describe('the graph walk is bounded, and says which bound it hit', () => {
  it('skips a module it cannot read instead of refusing the extension', async () => {
    // An extension whose own file went missing fails at evaluation with Node's message,
    // which is better than anything invented here. The walk's job is the core import.
    const files: Record<string, string> = {
      '/ext/index.js': "import './missing.js';\nexport const activate = () => 1;",
    };

    expect(await findCoreImport('/ext/index.js', async (file) => files[file] ?? null)).toBeNull();
  });

  it('walks a cycle without looping, and answers that there is no core import', async () => {
    // Two modules that import each other is a legal graph and a common shape in a
    // generated extension. The walk has to remember what it has seen: without that, a
    // cycle is a queue that never empties, and the guard that exists to refuse an
    // extension would be the thing that hangs the host.
    const files: Record<string, string> = {
      '/ext/index.js': "import './a.js';",
      '/ext/a.js': "import './b.js';",
      '/ext/b.js': "import './a.js';",
    };

    expect(await findCoreImport('/ext/index.js', async (file) => files[file] ?? null)).toBeNull();
  });

  it('refuses a graph that nests deeper than the bound, naming the file it stopped at', async () => {
    const files: Record<string, string> = {};
    for (let level = 0; level <= 17; level += 1) {
      files[`/ext/m${String(level)}.js`] = `import './m${String(level + 1)}.js';`;
    }

    const attempt = findCoreImport('/ext/m0.js', async (file) => files[file] ?? null);

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_GRAPH_TOO_LARGE' });
    await expect(attempt).rejects.toThrow(/nests relative imports more than 16 levels deep \(at .*m16\.js\)/);
  });

  it('does not follow a specifier that leaves the package', async () => {
    const files: Record<string, string> = {
      '/ext/index.js': "import '../outside.js';",
      '/outside.js': "import '@agentix-e/db-node/core';",
    };

    expect(await findCoreImport('/ext/index.js', async (file) => files[file] ?? null)).toBeNull();
  });

  it('does not follow a bare specifier, whose own imports are its business', async () => {
    const files: Record<string, string> = {
      '/ext/index.js': "import '@acme/kit';",
      '/ext/node_modules/@acme/kit/index.js': "import '@agentix-e/db-node/core';",
    };

    expect(await findCoreImport('/ext/index.js', async (file) => files[file] ?? null)).toBeNull();
  });

  it('finds the core import one bridge deeper, and names the bridge and the specifier', async () => {
    const files: Record<string, string> = {
      '/ext/index.js': "import './bridge.js';\nexport const activate = () => 1;",
      '/ext/bridge.js': "import { ProviderRegistry } from '@agentix-e/db-node/core';",
    };

    expect(await findCoreImport('/ext/index.js', async (file) => files[file] ?? null)).toEqual({
      file: '/ext/bridge.js',
      specifier: '@agentix-e/db-node/core',
      via: 'specifier',
      target: '@agentix-e/db-node/core',
    });
  });
});

describe('the package root is the nearest ancestor with a manifest, within a bound', () => {
  it('answers the directory that holds the manifest', async () => {
    const files: Record<string, string> = { '/ext/package.json': '{}' };

    expect(await extensionRoot('/ext/dist/index.js', async (file) => files[file] ?? null)).toBe('/ext');
  });

  it('gives up at the bound and answers the entry directory, rather than walking to the filesystem root', async () => {
    // Nine levels without a manifest: the walk stops at eight and reports the directory the
    // entry is in. Continuing would answer `/` for any path that has no manifest anywhere,
    // and the walk would then treat the whole filesystem as one package.
    let dir = '/ext';
    for (let level = 0; level < 9; level += 1) dir = `${dir}/d${String(level)}`;

    expect(await extensionRoot(`${dir}/index.js`, async () => null)).toBe(dir);
  });
});

describe('a refusal from the load path names what is wrong with the manifest', () => {
  const entry = '/app/ext/a/index.mjs';

  it('refuses a manifest that is not JSON, and keeps the parser error as the cause', async () => {
    const io = ioFor({ [entry]: 'export const activate = () => 1;', '/app/ext/a/package.json': '{ "name": ' });

    const attempt = loadExtension(entry, contextWith(), io);

    await expect(attempt).rejects.toThrow(
      /is not valid JSON \(.*\), so the contract .* cannot be read; the host offers db-node\.host@2\.0\.0 \(exact\)/,
    );
    const error = (await attempt.catch((reason: unknown) => reason)) as ExtensionLoadError;
    expect(error.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(error.name).toBe('ExtensionLoadError');
  });

  it('refuses a manifest that is not an object at all', async () => {
    const io = ioFor({ [entry]: 'export const activate = () => 1;', '/app/ext/a/package.json': '5' });

    await expect(loadExtension(entry, contextWith(), io)).rejects.toThrow(
      '/app/ext/a/package.json is not a JSON object',
    );
  });

  it('refuses a `novadb.contract` that is not an object', async () => {
    const io = ioFor({
      [entry]: 'export const activate = () => 1;',
      '/app/ext/a/package.json': JSON.stringify({ name: '@acme/a', version: '1.0.0', novadb: { contract: 5 } }),
    });

    await expect(loadExtension(entry, contextWith(), io)).rejects.toThrow(
      '/app/ext/a/package.json declares a stack.contract that is not an object',
    );
  });

  it('lists the levels it accepts when the declared level is not one of them', async () => {
    const io = ioFor({
      [entry]: 'export const activate = () => 1;',
      '/app/ext/a/package.json': JSON.stringify({
        name: '@acme/a',
        version: '1.0.0',
        novadb: { contract: { contractId: 'db-node.host', contractVersion: '2.0.0', compatibilityLevel: 'sometimes' } },
      }),
    });

    await expect(loadExtension(entry, contextWith(), io)).rejects.toThrow(
      'declares a stack.contract whose compatibilityLevel is not one of exact, backward, forward, none',
    );
  });

  it('says there is no manifest to read, and what the host offers, rather than guessing', async () => {
    const io = ioFor({ [entry]: 'export const activate = () => 1;' });

    await expect(loadExtension(entry, contextWith(), io)).rejects.toThrow(
      'no readable manifest at /app/ext/a/package.json, so the contract /app/ext/a/index.mjs implements ' +
        'cannot be read; the host offers db-node.host@2.0.0 (exact) and refuses an extension it cannot check',
    );
  });

  it('refuses a module with no activate, naming the entry rather than the module', async () => {
    const io = ioFor({ [entry]: 'export const start = () => 1;' }, { start: () => 1 });

    await expect(loadExtension(entry, createExtensionContext({ host }), io)).rejects.toThrow(
      '/app/ext/a/index.mjs exports no activate(context) function, so the host has nothing to hand its ' + 'context to',
    );
  });

  it('refuses a module that is null, which is a namespace Node can hand back', async () => {
    const io = ioFor({ [entry]: 'export const activate = () => 1;' }, null);

    await expect(loadExtension(entry, createExtensionContext({ host }), io)).rejects.toMatchObject({
      code: 'E_EXTENSION_NO_ACTIVATE',
    });
  });

  it('reads the entry once, even though the walk and the contract check both ask for it', async () => {
    const reads = new Map<string, number>();
    const io: IExtensionIo = {
      readSource: async (file: string) => {
        reads.set(file, (reads.get(file) ?? 0) + 1);
        return file === entry ? 'export const activate = () => 1;' : null;
      },
      importModule: async () => ({ activate: () => ({ ok: true }) }),
    };

    await expect(loadExtension(entry, createExtensionContext({ host }), io)).resolves.toMatchObject({
      activation: { ok: true },
    });
    expect(reads.get(entry)).toBe(1);
  });
});

afterAll(() => releaseReachGuard());
