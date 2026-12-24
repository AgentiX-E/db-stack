/**
 * IT-247 — the guard that read one file in every install that mattered.
 *
 * `findCoreImport` was written to follow an extension's relative imports, and it did —
 * except that one of its boundaries was "skip any path containing `node_modules`". An
 * installed extension lives *inside* `node_modules`, so every relative import it made
 * was skipped: the walk read the entry and stopped. The unit cases passed because their
 * fixtures lived in a temporary directory, which is a layout no deployment has.
 *
 * Measured on a real `npm pack` and a real install, an extension whose entry requires
 * `./bridge.js` and whose bridge requires the core package **loaded** and then failed
 * with `MODULE_NOT_FOUND` — the guard had reported nothing to refuse, and the error
 * named a missing dependency instead of the crossing it was supposed to catch.
 *
 * The boundary is now the extension's own **package**: the nearest ancestor with a
 * manifest. A nested install under it, and a `../` that leaves it, are still not
 * followed; the extension itself being installed is no longer a reason to stop.
 *
 * @module @agentix-e/db-node/extension/__tests__/IT247-the-guard-follows-an-installed-extension
 */

import { afterAll, describe, expect, it } from 'vitest';

import type { ExtensionContext } from '../ExtensionContext.js';
import { ExtensionLoadError, createExtensionContext, loadExtension } from '../ExtensionContext.js';
import { releaseReachGuard } from '../reach-guard.js';

const context = (): ExtensionContext => createExtensionContext({ host: { name: 'it247-host', version: '1.0.0' } });

/** A filesystem a case can state, with the evaluated modules recorded. */
function virtualIo(files: Readonly<Record<string, string>>, evaluated: string[] = []) {
  return {
    readSource: async (entry: string): Promise<string | null> => files[entry] ?? null,
    importModule: async (entry: string): Promise<unknown> => {
      evaluated.push(entry);
      return { activate: () => ({ entry }) };
    },
  };
}

const coreRequire = (): string => "const core = require('@agentix-e/db-node/core');\nexports.core = core;\n";
const manifest = (): string => JSON.stringify({ name: '@acme/ext', version: '1.0.0', main: 'index.js' });

describe('IT-247 — an extension that is installed is still an extension', () => {
  it('follows a sibling import inside an installed extension, and refuses the crossing', async () => {
    const evaluated: string[] = [];
    const io = virtualIo(
      {
        '/app/node_modules/@acme/ext/package.json': manifest(),
        '/app/node_modules/@acme/ext/index.js':
          "const bridge = require('./bridge.js');\nexports.activate = () => bridge;\n",
        '/app/node_modules/@acme/ext/bridge.js': coreRequire(),
      },
      evaluated,
    );

    const attempt = loadExtension('/app/node_modules/@acme/ext/index.js', context(), io);

    await expect(attempt).rejects.toBeInstanceOf(ExtensionLoadError);
    const failure = (await attempt.catch((error: unknown) => error)) as ExtensionLoadError;
    expect(failure.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(failure.message).toContain('/app/node_modules/@acme/ext/bridge.js');
    // Nothing was evaluated: the refusal happens before the first side effect.
    expect(evaluated).toEqual([]);
  });

  it('reaches a built entry’s sibling above dist, because that is the same package', async () => {
    const io = virtualIo({
      '/app/node_modules/@acme/ext/package.json': manifest(),
      '/app/node_modules/@acme/ext/dist/index.js': "require('../lib/rows.js');\nexports.activate = () => ({});\n",
      '/app/node_modules/@acme/ext/lib/rows.js': coreRequire(),
    });

    const attempt = loadExtension('/app/node_modules/@acme/ext/dist/index.js', context(), io);

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
  });

  it('still refuses to follow a nested install under the extension', async () => {
    const io = virtualIo({
      '/app/node_modules/@acme/ext/package.json': manifest(),
      '/app/node_modules/@acme/ext/index.js':
        "require('./node_modules/@acme/kit/index.js');\nexports.activate = () => ({});\n",
      '/app/node_modules/@acme/ext/node_modules/@acme/kit/index.js': coreRequire(),
    });

    await expect(loadExtension('/app/node_modules/@acme/ext/index.js', context(), io)).resolves.toBeDefined();
  });

  it('does not follow a path that climbs out of the package', async () => {
    const io = virtualIo({
      '/app/node_modules/@acme/ext/package.json': manifest(),
      '/app/node_modules/@acme/ext/index.js': "require('../../other/index.js');\nexports.activate = () => ({});\n",
      '/app/node_modules/other/index.js': coreRequire(),
    });

    await expect(loadExtension('/app/node_modules/@acme/ext/index.js', context(), io)).resolves.toBeDefined();
  });

  it('does not follow a parent specifier whose relative answer is exactly the parent directory', async () => {
    const io = virtualIo({
      '/app/node_modules/@acme/ext/package.json': manifest(),
      '/app/node_modules/@acme/ext/index.js': "require('..');\nexports.activate = () => ({});\n",
      '/app/node_modules/@acme.js': coreRequire(),
    });

    await expect(loadExtension('/app/node_modules/@acme/ext/index.js', context(), io)).resolves.toBeDefined();
  });

  it('keeps the package root when the entry sits two levels down and no manifest is readable', async () => {
    // No `package.json` anywhere: the root falls back to the entry's own directory, so a
    // sibling is followed and a `../` is not.
    const io = virtualIo({
      '/ext/dist/index.js': "require('./rows.js');\nexports.activate = () => ({});\n",
      '/ext/dist/rows.js': coreRequire(),
    });

    const attempt = loadExtension('/ext/dist/index.js', context(), io);

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
  });
});

afterAll(() => releaseReachGuard());
