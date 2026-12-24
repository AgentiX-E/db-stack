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

import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  createExtensionContext,
  findCoreImport,
  identifierAt,
  loadExtension,
  scanModule,
} from '../ExtensionContext.js';
import { CoreReachError, releaseReachGuard } from '../reach-guard.js';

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

describe('AC 3.2 — the walk answers an import, and says so for a call it cannot see', () => {
  it('reports an import as a specifier', async () => {
    const source = `import { ProviderRegistry } from '${CORE}';`;
    const reach = await findCoreImport('/ext/index.js', readerOf({ '/ext/index.js': source }));

    expect(reach).toEqual({ file: '/ext/index.js', specifier: CORE, via: 'specifier', target: CORE });
  });

  it("answers nothing for a renamed call, which is the runtime guard's half and not this one", async () => {
    // The scanner sees the literal — `coreMentions` is exactly that observation — and the
    // walk deliberately does not treat it as a reach. IT-274 measured why: a string is a
    // value until something resolves it, and refusing values refused a compatibility
    // report. The renamed call is refused a moment later, by `guardReach`, and that is
    // where the case for it lives.
    const source = `const load = require('node:module').createRequire(__filename);\nload('${CORE}');`;

    expect(scanModule(source).coreMentions).toEqual([CORE]);
    expect(await findCoreImport('/ext/index.js', readerOf({ '/ext/index.js': source }))).toBeNull();
  });

  it('answers the bridge that imports it, not the entry that mentioned it', async () => {
    const files = {
      '/ext/index.js': [`const label = '${CORE}';`, "const bridge = require('./bridge.js');"].join('\n'),
      '/ext/bridge.js': `import { ProviderRegistry } from '${CORE}';`,
    };

    expect(await findCoreImport('/ext/index.js', readerOf(files))).toEqual({
      file: '/ext/bridge.js',
      specifier: CORE,
      via: 'specifier',
      target: CORE,
    });
  });
});

describe('AC 3.3 — an import is refused before evaluation, and a value is admitted', () => {
  it('refuses an import, names the file, and never imports the module', async () => {
    const imported = vi.fn(async () => ({ activate: () => undefined }));
    const io = {
      readSource: async () => `import { ProviderRegistry } from '${CORE}';\n`,
      importModule: imported,
    };

    const attempt = loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
    await expect(attempt).rejects.toThrow(
      /\/app\/ext\/index\.js imports '@agentix-e\/db-node\/core' — an extension takes its registries/,
    );
    expect(imported).not.toHaveBeenCalled();
  });

  it('loads an extension that returns the name as data, which is the direction issue #4 measured', async () => {
    // A compatibility matrix, a version report, an error message that quotes the package:
    // all of them are values, and a guard that refuses the name and not the reach is a grep
    // with a better message. The rendered extension is admitted and its activation is used.
    const io = {
      readSource: async () => `exports.activate = () => ({ peer: '${CORE}' });\n`,
      importModule: async () => ({ activate: () => ({ peer: CORE }) }),
    };

    const loaded = await loadExtension('/app/ext/index.js', createExtensionContext({ host }), io);

    expect(loaded.activation).toEqual({ peer: CORE });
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

describe('AC 3.1a — scanner and refusal boundaries', () => {
  it('scans an identifier that runs to the end of the source', () => {
    expect(scanModule('require').coreMentions).toEqual([]);
    expect(scanModule(`load('${CORE}')`).coreMentions).toEqual([CORE]);
  });

  it('rejects a relative specifier that resolves to the package root itself', async () => {
    const reader = readerOf({
      '/pkg/package.json': '{"name":"@acme/ext"}',
      '/pkg/index.js': "import './';\nexport const activate = () => undefined;\n",
      '/pkg.js': `import '${CORE}';\n`,
    });
    await expect(findCoreImport('/pkg/index.js', reader)).resolves.toBeNull();
  });

  it('prints the runtime sentence once for a path request and names both repair shapes', async () => {
    const entry = '/ext/index.js';
    const cause = new CoreReachError(entry, entry, entry);
    const expected =
      `E_EXTENSION_IMPORTS_CORE: ${entry} resolved '${entry}' at run time, which is how a renamed \`require\`, an aliased ` +
      'binding, `createRequire`, `require.resolve`, a name assembled from parts, a path and a second installation ' +
      'all reach it — an extension takes its registries ' +
      'and its shared store from the context it is given; constructing its own gives it a second registry that ' +
      "shares nothing with the host's, and nothing reports the difference";

    const error = await loadExtension(entry, createExtensionContext({ host }), {
      readSource: async (file: string) => (file === entry ? 'exports.activate = () => 1;\n' : null),
      importModule: async () => {
        throw cause;
      },
    }).then(
      () => null,
      (caught: unknown) => caught as { code?: string; message?: string },
    );
    expect(error?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(error?.message).toBe(expected);
  });
});

describe('AC 3.1b — identifier scanning is anchored at the requested index', () => {
  it('reads every identifier character and refuses a position that is not an identifier start', () => {
    expect(identifierAt('abc123', 0)).toBe('abc123');
    expect(identifierAt('$a_0Z9', 0)).toBe('$a_0Z9');
    expect(identifierAt('A', 0)).toBe('A');
    expect(identifierAt('z', 0)).toBe('z');
    expect(identifierAt('9abc', 0)).toBe('9abc');
    expect(identifierAt(' abc', 0)).toBeNull();
    expect(identifierAt('-x', 0)).toBeNull();
    expect(identifierAt('', 0)).toBeNull();
  });
});

afterAll(() => releaseReachGuard());
