/**
 * Fixtures for the shared-dependency suite: two releases of one package, two
 * extensions that pin different ones, and the apps that install them.
 *
 * Everything here is a real npm operation — `npm pack` of real tarballs, `npm
 * install` into real `node_modules` — because the claim under test is about what an
 * installer does with two disjoint ranges, and no in-memory layout can stand in for
 * that. `npm_config_offline=1` is deliberate: the fixtures use `file:` tarballs only,
 * so a test that needs a registry fails loudly instead of passing on a warm cache.
 *
 * @module e2e/harness/extension-fixtures
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** One release of the shared package. Module-scope state is the point of the file. */
const KIT_INDEX = `'use strict';
const rows = new Map();
const pool = { id: require('./package.json').version, opened: 0 };
const BRAND = Symbol.for('@acme/kit/error');

class KitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KitError';
    Object.defineProperty(this, BRAND, { value: true });
  }
}

module.exports = {
  VERSION: require('./package.json').version,
  BRAND,
  KitError,
  isKitError: (value) => Boolean(value) && value[BRAND] === true,
  put: (key, value) => {
    rows.set(key, value);
    return rows.size;
  },
  get: (key) => rows.get(key),
  open: () => {
    pool.opened += 1;
    return pool;
  },
};
`;

/**
 * One extension. Its two write paths are the whole comparison:
 *
 *   `write` goes through the store the host handed it — one object for every copy;
 *   `writeModule` goes through the module scope of whichever copy it got — one per copy.
 */
const EXTENSION_INDEX = `'use strict';
const kit = require('@acme/kit');

exports.activate = (context) => {
  context.store.markWriter(kit.VERSION);
  return {
    version: kit.VERSION,
    write: (i) => {
      context.store.set('row:' + i, { i, by: kit.VERSION });
      return context.store.size;
    },
    read: (i) => context.store.get('row:' + i),
    writeModule: (i) => kit.put('row:' + i, { i, by: kit.VERSION }),
    readModule: (i) => kit.get('row:' + i),
    open: () => kit.open(),
    fault: () => new kit.KitError('a fault from copy ' + kit.VERSION),
    accepts: (error) => ({
      instanceof: error instanceof kit.KitError,
      branded: kit.isKitError(error),
    }),
  };
};
`;

/**
 * One release of a hot-reloadable slot. Two of these are installed into one app, and
 * the host activates both — the old one stays live until its references drain, which
 * is what the two-version lease is for.
 */
const HOT_INDEX = (version) => `'use strict';
exports.activate = (context) => {
  context.store.markWriter('${version}');
  return { version: '${version}', ping: () => '${version}' };
};
`;

/** An extension that tries to build its own registry. It must never be evaluated. */
const ROGUE_INDEX = `'use strict';
const { ProviderRegistry } = require('@agentix-e/db-node/core');

exports.activate = (context) => ({
  // Reached only if the loader evaluated this file; the suite asserts it is not.
  providers: new ProviderRegistry(context),
});
`;

/**
 * The same attempt, split across two files — the normal shape of an extension, and the
 * shape a one-file scanner cannot see. The core package is deliberately not installed
 * in the app, so a loader that evaluated this would fail with `MODULE_NOT_FOUND` and
 * the suite can tell a refusal from an accident.
 */
const DEEP_INDEX = `'use strict';
const bridge = require('./bridge.js');

exports.activate = (context) => ({ providers: new bridge.ProviderRegistry(context) });
`;

const DEEP_BRIDGE = `'use strict';
const core = require('@agentix-e/db-node/core');

exports.ProviderRegistry = core.ProviderRegistry;
`;

/** The third shape: a static specifier wearing backticks. */
const TEMPLATE_INDEX = `'use strict';
exports.activate = async (context) => {
  const core = await import(\`@agentix-e/db-node/core\`);
  return { providers: new core.ProviderRegistry(context) };
};
`;

function write(file, content) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_config_offline: '1',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_progress: 'false',
      npm_config_update_notifier: 'false',
    },
  });
}

function pack(dir, into) {
  run('npm', ['pack', '--silent', '--pack-destination', into], dir);
}

/**
 * Build the fixture tree.
 *
 * Returns the two installed apps. `split` is the legal tree with two copies; `pinned`
 * is the same two extensions with npm collapsing them onto one copy, which is the
 * deployer's remedy and the report the framework has to produce about it.
 */
export function buildExtensionFixtures(root) {
  const tar = join(root, 'tar');
  mkdirSync(tar, { recursive: true });
  const kit = {};
  for (const version of ['1.0.0', '2.0.0']) {
    const dir = join(root, `kit-${version}`);
    // The `novadb` block is what a package publishes about itself, and it is what the
    // boot path has to read: a split install of this package is not a split of a
    // package that declares nothing.
    write(
      join(dir, 'package.json'),
      JSON.stringify({
        name: '@acme/kit',
        version,
        main: 'index.js',
        novadb: { singleton: true, moduleScopeState: ['put', 'get', 'open'] },
      }),
    );
    write(join(dir, 'index.js'), KIT_INDEX);
    pack(dir, tar);
    kit[version] = join(tar, `acme-kit-${version}.tgz`);
  }

  const extension = (name, kitVersion) => {
    const dir = join(root, name);
    write(
      join(dir, 'package.json'),
      JSON.stringify({
        name: `@acme/${name}`,
        version: '1.0.0',
        main: 'index.js',
        dependencies: { '@acme/kit': `file:${kit[kitVersion]}` },
      }),
    );
    write(join(dir, 'index.js'), EXTENSION_INDEX);
    pack(dir, tar);
    return join(tar, `acme-${name}-1.0.0.tgz`);
  };

  const writer = extension('ext-writer', '2.0.0');
  const reader = extension('ext-reader', '1.0.0');
  const standalone = (name, files) => {
    const dir = join(root, name);
    write(join(dir, 'package.json'), JSON.stringify({ name: `@acme/${name}`, version: '1.0.0', main: 'index.js' }));
    for (const [file, content] of Object.entries(files)) write(join(dir, file), content);
    pack(dir, tar);
    return join(tar, `acme-${name}-1.0.0.tgz`);
  };
  const rogue = standalone('ext-rogue', { 'index.js': ROGUE_INDEX });
  const deep = standalone('ext-deep', { 'index.js': DEEP_INDEX, 'bridge.js': DEEP_BRIDGE });
  const template = standalone('ext-template', { 'index.js': TEMPLATE_INDEX });

  const hot = (name, version) => {
    const dir = join(root, name);
    write(join(dir, 'package.json'), JSON.stringify({ name: `@acme/${name}`, version, main: 'index.js' }));
    write(join(dir, 'index.js'), HOT_INDEX(version));
    pack(dir, tar);
    return join(tar, `acme-${name}-${version}.tgz`);
  };
  const hotOld = hot('ext-hot-old', '1.0.0');
  const hotNew = hot('ext-hot-new', '2.0.0');

  const install = (dir, dependencies, overrides) => {
    write(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'acme-host',
        private: true,
        version: '1.0.0',
        dependencies,
        ...(overrides ? { overrides } : {}),
      }),
    );
    run('npm', ['install', '--no-audit', '--no-fund'], dir);
    return dir;
  };

  const split = install(join(root, 'app-split'), {
    '@acme/ext-writer': `file:${writer}`,
    '@acme/ext-reader': `file:${reader}`,
    '@acme/ext-rogue': `file:${rogue}`,
    '@acme/ext-deep': `file:${deep}`,
    '@acme/ext-template': `file:${template}`,
  });

  const pinned = install(
    join(root, 'app-pinned'),
    { '@acme/ext-writer': `file:${writer}`, '@acme/ext-reader': `file:${reader}` },
    { '@acme/kit': `file:${kit['2.0.0']}` },
  );

  const hotApp = install(join(root, 'app-hot'), {
    '@acme/ext-hot-old': `file:${hotOld}`,
    '@acme/ext-hot-new': `file:${hotNew}`,
  });

  return { split, pinned, hot: hotApp, tar, root };
}

/**
 * Every resolved copy of a package inside an installed app.
 *
 * The walk is what the host would do at boot: a `node_modules` directory that holds
 * `@acme/kit` is one resolved copy, wherever in the tree it sits.
 */
export function copiesOf(appDir, packageName = '@acme/kit') {
  const found = [];
  const visit = (dir) => {
    const candidate = join(dir, 'node_modules', packageName);
    if (existsSync(join(candidate, 'package.json'))) {
      const manifest = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
      found.push({ packageName, version: manifest.version, path: candidate });
    }
    const modules = join(dir, 'node_modules');
    if (!existsSync(modules)) return;
    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) {
        for (const scoped of readdirSync(join(modules, entry.name), { withFileTypes: true })) {
          if (scoped.isDirectory()) visit(join(modules, entry.name, scoped.name));
        }
        continue;
      }
      visit(join(modules, entry.name));
    }
  };
  visit(appDir);
  return found;
}

/** The dependency evidence to hand `diagnoseCopies`: who declared which range. */
export function declarationsOf(appDir) {
  const evidence = [];
  const modules = join(appDir, 'node_modules', '@acme');
  if (!existsSync(modules)) return evidence;
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(modules, entry.name);
    const manifestPath = join(dir, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const range = manifest.dependencies?.['@acme/kit'];
    if (typeof range !== 'string') continue;

    // What this declarant actually gets, resolved the way its own `require` would:
    // the interesting row is the extension that declares ^1.0.0 and runs 2.0.0.
    const resolved = createRequire(join(dir, 'index.js')).resolve('@acme/kit/package.json');
    const installed = JSON.parse(readFileSync(resolved, 'utf8'));
    evidence.push({
      packageName: '@acme/kit',
      version: installed.version,
      path: dirname(resolved),
      declaredBy: manifest.name,
      declaredRange: range.replace(/^file:.*acme-kit-(\d+\.\d+\.\d+)\.tgz$/, '^$1'),
    });
  }
  return evidence;
}
