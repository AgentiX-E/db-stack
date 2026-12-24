/**
 * IT-245 — the guard was one file deep, and the file it stopped at was the entry.
 *
 * `E_EXTENSION_IMPORTS_CORE` exists because an extension that reaches the core package
 * builds a second registry, a second store and a second set of pools, and nothing
 * reports the difference. The check read the entry's source, scanned its specifiers, and
 * refused — which is the right rule applied to the wrong unit. An extension with two
 * files defeated it completely:
 *
 * ```js
 * // index.js
 * const bridge = require('./bridge.js');
 * exports.activate = (context) => ({ providers: new bridge.ProviderRegistry() });
 *
 * // bridge.js
 * exports.ProviderRegistry = require('@agentix-e/db-node/core').ProviderRegistry;
 * ```
 *
 * and the measured outcome was `loaded, distinct=true` — the extension worked, and its
 * registrations landed in a table nobody reads. Multi-file is the normal shape of an
 * extension, so this was not an evasion; it was the default.
 *
 * The cases below are about the boundaries as much as the walk: a bare specifier is a
 * dependency's business, a path into `node_modules` is not followed, and a graph too
 * large to read is refused rather than half-approved.
 *
 * @module @agentix-e/db-node/extension/__tests__/IT245-guard-reads-the-graph
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import type { ExtensionContext } from '../ExtensionContext.js';
import { CORE_PACKAGE, ExtensionLoadError, createExtensionContext, loadExtension } from '../ExtensionContext.js';
import { releaseReachGuard } from '../reach-guard.js';

const context = (): ExtensionContext => createExtensionContext({ host: { name: 'it245-host', version: '1.0.0' } });

/** An extension whose files exist only in this map — a filesystem a test can reason about. */
function virtualIo(files: Readonly<Record<string, string>>, evaluated: string[] = []) {
  return {
    readSource: async (entry: string): Promise<string | null> => files[entry] ?? null,
    importModule: async (entry: string): Promise<unknown> => {
      evaluated.push(entry);
      return { activate: () => ({ entry }) };
    },
  };
}

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function realExtension(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'it245-'));
  directories.push(directory);
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(directory, name), text, 'utf8')));
  return directory;
}

const coreRequire = (specifier = `${CORE_PACKAGE}/core`): string => `module.exports = require('${specifier}');\n`;

describe('the guard follows the extension’s own modules', () => {
  it('refuses an import made one module below the entry, and names that module', async () => {
    const evaluated: string[] = [];
    const io = virtualIo(
      {
        '/ext/index.js': "const bridge = require('./bridge.js');\nexports.activate = () => ({});\n",
        '/ext/bridge.js': coreRequire(),
      },
      evaluated,
    );

    const failure = await loadExtension('/ext/index.js', context(), io).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ExtensionLoadError);
    expect((failure as ExtensionLoadError).code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect((failure as Error).message).toContain('/ext/bridge.js');
    // The refusal happens before evaluation, which is the whole point of checking first.
    expect(evaluated).toEqual([]);
  });

  it('follows the chain to its end rather than one hop', async () => {
    const io = virtualIo({
      '/ext/index.js': "require('./a.js');\nexports.activate = () => ({});\n",
      '/ext/a.js': "require('./nested/b.js');\n",
      '/ext/nested/b.js': coreRequire(`${CORE_PACKAGE}`),
    });

    const failure = (await loadExtension('/ext/index.js', context(), io).catch((error: unknown) => error)) as Error;

    expect((failure as ExtensionLoadError).code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(failure.message).toContain('/ext/nested/b.js');
  });

  it('resolves an extensionless specifier the way the runtime would', async () => {
    const io = virtualIo({
      '/ext/index.mjs': "import './helper';\nexport const activate = () => ({});\n",
      '/ext/helper.mjs': `import { ProviderRegistry } from '${CORE_PACKAGE}';\nexport const p = ProviderRegistry;\n`,
    });

    const failure = (await loadExtension('/ext/index.mjs', context(), io).catch((error: unknown) => error)) as Error;

    expect((failure as ExtensionLoadError).code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(failure.message).toContain('/ext/helper.mjs');
  });

  it('does not follow a bare specifier: a dependency’s imports are its own business', async () => {
    const evaluated: string[] = [];
    const io = virtualIo(
      {
        '/ext/index.js': "const kit = require('@acme/kit');\nexports.activate = () => kit;\n",
        '/ext/node_modules/@acme/kit/index.js': coreRequire(),
      },
      evaluated,
    );

    const loaded = await loadExtension('/ext/index.js', context(), io);

    expect(loaded.activation).toEqual({ entry: '/ext/index.js' });
    expect(evaluated).toEqual(['/ext/index.js']);
  });

  it('does not follow a relative path that climbs into an install', async () => {
    const io = virtualIo({
      '/ext/index.js': "require('./node_modules/@acme/kit/index.js');\nexports.activate = () => ({});\n",
      '/ext/node_modules/@acme/kit/index.js': coreRequire(),
    });

    await expect(loadExtension('/ext/index.js', context(), io)).resolves.toBeDefined();
  });

  it('skips a relative import whose file is not there, and lets the runtime report it', async () => {
    const io = virtualIo({
      '/ext/index.js': "require('./missing.js');\nexports.activate = () => ({});\n",
    });

    // The guard's job is the core package. A missing file is a load failure that Node
    // describes better than this scanner can, and inventing one here would be a second
    // answer to a question already answered.
    const loaded = await loadExtension('/ext/index.js', context(), io);

    expect(loaded.activation).toEqual({ entry: '/ext/index.js' });
  });
});

describe('a specifier wearing backticks', () => {
  it('refuses a template literal that names the core package', async () => {
    const io = virtualIo({
      '/ext/index.js': `exports.activate = async () => import(\`${CORE_PACKAGE}/core\`);\n`,
    });

    const failure = (await loadExtension('/ext/index.js', context(), io).catch((error: unknown) => error)) as Error;

    expect((failure as ExtensionLoadError).code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(failure.message).toContain(`${CORE_PACKAGE}/core`);
  });

  it('leaves a literal that interpolates alone, because a runtime specifier is out of scope', async () => {
    const evaluated: string[] = [];
    const io = virtualIo(
      { '/ext/index.js': 'const name = "./a.js";\nexports.activate = () => import(`${name}`);\n' },
      evaluated,
    );

    const loaded = await loadExtension('/ext/index.js', context(), io);

    expect(loaded.activation).toEqual({ entry: '/ext/index.js' });
    expect(evaluated).toEqual(['/ext/index.js']);
  });

  it('still refuses a plain string, so the template case is not the only shape', async () => {
    const io = virtualIo({
      '/ext/index.js': `const core = require("${CORE_PACKAGE}/core");\nexports.activate = () => core;\n`,
    });

    await expect(loadExtension('/ext/index.js', context(), io)).rejects.toMatchObject({
      code: 'E_EXTENSION_IMPORTS_CORE',
    });
  });
});

describe('a graph too large to read', () => {
  it('refuses rather than approving the part it read', async () => {
    // Wide rather than deep: 300 siblings, one hop from the entry, so the file bound is
    // what stops the walk rather than the depth bound.
    const files: Record<string, string> = {
      '/ext/index.js': Array.from({ length: 300 }, (_, index) => `require('./m${index}.js');`).join('\n'),
    };
    for (let index = 0; index < 300; index += 1) files[`/ext/m${index}.js`] = 'module.exports = 1;\n';

    const failure = (await loadExtension('/ext/index.js', context(), virtualIo(files)).catch(
      (error: unknown) => error,
    )) as Error;

    expect((failure as ExtensionLoadError).code).toBe('E_EXTENSION_GRAPH_TOO_LARGE');
    expect(failure.message).toContain('256');
  });

  it('refuses a graph that nests deeper than the bound', async () => {
    const files: Record<string, string> = {
      '/ext/index.js': "require('./d0.js');\nexports.activate = () => ({});\n",
    };
    for (let depth = 0; depth < 20; depth += 1) {
      files[`/ext/d${depth}.js`] = `require('./d${depth + 1}.js');\n`;
    }
    files['/ext/d20.js'] = 'module.exports = 1;\n';

    const failure = (await loadExtension('/ext/index.js', context(), virtualIo(files)).catch(
      (error: unknown) => error,
    )) as Error;

    expect((failure as ExtensionLoadError).code).toBe('E_EXTENSION_GRAPH_TOO_LARGE');
    expect(failure.message).toContain('16');
  });
});

describe('against real files', () => {
  it('loads a two-module extension whose graph is clean', async () => {
    const directory = await realExtension({
      'package.json': JSON.stringify({ name: '@acme/clean', version: '1.0.0', type: 'module' }),
      'index.js': "import { answer } from './helper.js';\nexport const activate = () => ({ answer });\n",
      'helper.js': 'export const answer = 42;\n',
    });

    const loaded = await loadExtension(join(directory, 'index.js'), context());

    expect(loaded.activation).toEqual({ answer: 42 });
  });

  it('refuses the same shape once a helper reaches the core package', async () => {
    const directory = await realExtension({
      'package.json': JSON.stringify({ name: '@acme/split', version: '1.0.0', type: 'module' }),
      'index.js': "import { answer } from './helper.js';\nexport const activate = () => ({ answer });\n",
      'helper.js': `import { createLogger } from '${CORE_PACKAGE}/observability';\nexport const answer = createLogger;\n`,
    });

    const failure = (await loadExtension(join(directory, 'index.js'), context()).catch(
      (error: unknown) => error,
    )) as Error;

    expect((failure as ExtensionLoadError).code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(failure.message).toContain('helper.js');
  });
});

afterAll(() => releaseReachGuard());
