/**
 * IT-268 — the guard reads the name, not the shape of the call.
 *
 * Issue #3 measured the hole exactly: an extension whose only mention of the core package
 * was `load('@agentix-e/db-node/core')` — a `createRequire` binding — started, built its
 * own `ProviderRegistry`, and reported `distinct: true`. The scanner had decided by the
 * two tokens before the literal (`require(`, `import(`), which is a fact about spelling
 * rather than about reach, and every rename of the callee walked through it.
 *
 * The rule these cases hold to is narrower than "no string may contain the name": a
 * literal that *equals* the package or one of its subpaths is a reach, wherever it
 * stands, because the module holding it can hand it to anything. A sentence that happens
 * to contain the name is prose, and refusing prose would make the guard an obstacle
 * rather than a boundary.
 *
 * The two sentences the refusal can produce are both asserted, because they are two
 * different repairs: an import is removed, and a bare string is usually a value that
 * should have come from the context.
 */

import { describe, expect, it, vi } from 'vitest';

import { createExtensionContext, findCoreImport, loadExtension, scanModule } from '../ExtensionContext.js';

const host = { name: 'db-node-host', version: '2.0.0' };
const CORE = '@agentix-e/db-node/core';

/** A source reader over an in-memory tree, so the walk can be asked without a filesystem. */
const readerOf =
  (files: Record<string, string>) =>
  async (file: string): Promise<string | null> =>
    files[file] ?? null;

describe('AC 3.1 — a literal equal to the package is a reach from wherever it stands', () => {
  it('reads the package out of a call whose name it has never seen', () => {
    const source = [
      "import { createRequire } from 'node:module';",
      'const load = createRequire(import.meta.url);',
      `const core = load('${CORE}');`,
    ].join('\n');

    // `load` is neither `require` nor `import`, so the old reading saw nothing at all:
    // the token before the literal was `(` and the token before that was `load`.
    expect(scanModule(source).coreMentions).toEqual([CORE]);
    expect(scanModule(source).specifiers).toEqual(['node:module']);
  });

  it('reads it out of an aliased require, which is the same call under a different name', () => {
    expect(scanModule(`const req = require;\nreq('${CORE}');`).coreMentions).toEqual([CORE]);
  });

  it('reads it out of require.resolve, where the literal is an argument to a method', () => {
    expect(scanModule(`const path = require.resolve('${CORE}');`).coreMentions).toEqual([CORE]);
  });

  it('reads the bare package name and every subpath of it', () => {
    const source = [
      `const a = '@agentix-e/db-node';`,
      `const b = '${CORE}';`,
      `const c = '@agentix-e/db-node/extension';`,
    ].join('\n');

    expect(scanModule(source).coreMentions).toEqual(['@agentix-e/db-node', CORE, '@agentix-e/db-node/extension']);
  });

  it('does not read a sentence that merely contains the name', () => {
    const source = [
      `logger.warn('extensions must not import @agentix-e/db-node');`,
      `const hint = "the ${CORE} package is not installed";`,
    ].join('\n');

    expect(scanModule(source).coreMentions).toEqual([]);
  });

  it('does not read a package whose name starts the same way', () => {
    expect(scanModule("import { helper } from '@agentix-e/db-node-compat';").coreMentions).toEqual([]);
  });

  it('does not read a mention inside a comment, which is a sentence nobody executes', () => {
    const source = [
      `// load('${CORE}') would be wrong here`,
      `/* load('${CORE}') too */`,
      "import { real } from '@acme/kit';",
    ].join('\n');

    expect(scanModule(source).coreMentions).toEqual([]);
  });

  it('reads a static template literal and leaves an interpolated one out of scope', () => {
    expect(scanModule(`const core = await import(\`${CORE}\`);`).coreMentions).toEqual([CORE]);
    // A specifier computed at runtime is out of scope for every scanner. The boundary is
    // stated rather than papered over: this one is refused only if the whole name is
    // written, which is why the guard also runs before evaluation.
    expect(scanModule('const core = await import(`@agentix-e/db-node/${sub}`);').coreMentions).toEqual([]);
  });

  it('answers both questions in one pass, and they are different questions', () => {
    const source = [
      "const bridge = require('./bridge.js');",
      `const spec = '${CORE}';`,
      "import { kit } from '@acme/kit';",
    ].join('\n');

    expect(scanModule(source)).toEqual({ specifiers: ['./bridge.js', '@acme/kit'], coreMentions: [CORE] });
  });
});

describe('AC 3.2 — the walk finds a mention as readily as an import', () => {
  it('reports a renamed call in the entry as a mention', async () => {
    const reach = await findCoreImport('/ext/index.js', readerOf({ '/ext/index.js': `load('${CORE}');` }));

    expect(reach).toEqual({ file: '/ext/index.js', specifier: CORE, via: 'mention' });
  });

  it('reports an import as a specifier, which is the other sentence and the other repair', async () => {
    const source = `import { ProviderRegistry } from '${CORE}';`;
    const reach = await findCoreImport('/ext/index.js', readerOf({ '/ext/index.js': source }));

    expect(reach).toEqual({ file: '/ext/index.js', specifier: CORE, via: 'specifier' });
  });

  it('names the bridge that holds the mention, not the entry that led to it', async () => {
    const files = {
      '/ext/index.js': "const bridge = require('./bridge.js');\nexports.activate = () => bridge;",
      '/ext/bridge.js': `const load = require('node:module').createRequire(__filename);\nexports.core = load('${CORE}');`,
    };

    expect(await findCoreImport('/ext/index.js', readerOf(files))).toEqual({
      file: '/ext/bridge.js',
      specifier: CORE,
      via: 'mention',
    });
  });

  it('answers the file that names the package before following its own imports', async () => {
    const files = {
      '/ext/index.js': [`import './bridge.js';`, `const spec = '${CORE}';`].join('\n'),
      '/ext/bridge.js': 'export const nothing = 1;',
    };

    expect(await findCoreImport('/ext/index.js', readerOf(files))).toEqual({
      file: '/ext/index.js',
      specifier: CORE,
      via: 'mention',
    });
  });
});

describe('AC 3.3 — the refusal is before evaluation, and says which case it is', () => {
  it('refuses a renamed call, names the file and the string, and never imports the module', async () => {
    const imported = vi.fn(async () => ({ activate: () => undefined }));
    const io = {
      readSource: async () =>
        [
          "import { createRequire } from 'node:module';",
          'const load = createRequire(import.meta.url);',
          `load('${CORE}');`,
        ].join('\n'),
      importModule: imported,
    };

    const attempt = loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
    await expect(attempt).rejects.toThrow(
      /E_EXTENSION_IMPORTS_CORE: \/app\/ext\/index\.js names '@agentix-e\/db-node\/core' as a bare string/,
    );
    // The refusal is the guard, not a failed import: `createRequire` would have loaded on
    // Node 22 in a real install, so a case that only asserted the code would pass for the
    // wrong reason on a machine where the package happens to be resolvable.
    expect(imported).not.toHaveBeenCalled();
  });

  it('still says "imports" for an actual import, so the author is told the right repair', async () => {
    const io = {
      readSource: async () => `import { ProviderRegistry } from '${CORE}';\n`,
      importModule: async () => ({ activate: () => undefined }),
    };

    await expect(loadExtension('/app/ext/index.js', createExtensionContext({ host }), io)).rejects.toThrow(
      /\/app\/ext\/index\.js imports '@agentix-e\/db-node\/core' — an extension takes its registries/,
    );
  });

  it('loads an extension whose only mention of the package is a sentence', async () => {
    const io = {
      readSource: async () => `logger.warn('extensions must not import @agentix-e/db-node');\n`,
      importModule: async () => ({ activate: () => 'activated' }),
    };

    const loaded = await loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    expect(loaded.activation).toBe('activated');
  });
});
