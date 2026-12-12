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
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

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
    // S13 — a write with a caller-chosen key and value, so two datacenters can write
    // one key and disagree. The return is the local cell, not the shared location: the
    // difference between those two is what a partition looks like from one side.
    claim: (key, value) => {
      context.store.set(key, value);
      return context.store.get(key);
    },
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

/**
 * The third shape: a static specifier wearing backticks.
 */
const TEMPLATE_INDEX = `'use strict';
exports.activate = async (context) => {
  const core = await import(\`@agentix-e/db-node/core\`);
  return { providers: new core.ProviderRegistry(context) };
};
`;

/**
 * S15 — the same reach, spelled with a callee the scanner has never seen.
 *
 * Issue #3 measured this one as loaded and `distinct: true`: the guard decided by the two
 * tokens before the literal, and `load(` is neither `require(` nor `import(`. The three
 * shapes below are the three realistic ways a CommonJS package reaches a module without
 * writing `require(` — `createRequire` for a package that is loaded from ESM, an alias
 * because the author wanted a shorter name, and `require.resolve` for a path that is
 * wanted as a value.
 *
 * All three run their reach at module scope rather than inside `activate`, which is the
 * point: the guard runs before evaluation and a real extension does not wait to be asked.
 */
const RENAMED_INDEX = `'use strict';
const { createRequire } = require('node:module');
const load = createRequire(__filename);
const core = load('@agentix-e/db-node/core');

exports.activate = () => ({ via: 'createRequire', distinct: new core.ProviderRegistry() });
`;

const ALIASED_INDEX = `'use strict';
const req = require;
const core = req('@agentix-e/db-node/core');

exports.activate = () => ({ via: 'aliased-require', distinct: new core.ProviderRegistry() });
`;

const RESOLVE_INDEX = `'use strict';
const spec = require.resolve('@agentix-e/db-node/core');
const core = require(spec);

exports.activate = () => ({ via: 'require-resolve', distinct: new core.ProviderRegistry() });
`;

/**
 * S29/S30 — the guard's two directions, at run time.
 *
 * `ext-assembled` is issue #4's repro, installed rather than pasted: the name is four
 * literals and a `join`, so no scanner reports a mention, and the reach happens the moment
 * the module is evaluated. `ext-late` moves the same reach inside `activate`, which is the
 * shape a load-time check misses. `ext-data` returns the package's name as a value and
 * must be admitted — a guard that refuses the name and not the reach is a grep with a
 * better message.
 *
 * Issue #5 added the three spellings of one target, because a predicate that reads the
 * *request* cannot be told from one that reads the *resolution* by a case that only ever
 * spells the name: `ext-reach-absolute` computes the path, `ext-reach-relative` walks to it
 * with a `..`, and `ext-reach-after-boot` takes the reach from a closure `activate` returned
 * — the window the old guard left open. `when: 'after-boot'` says the refusal arrives after
 * the host is up, which is a different channel and the point of the case.
 *
 * The list below is also what gate rules 14 and 17 read: every entry states whether the
 * guard must refuse it and which spelling it uses, so a suite that only ever tested refusals
 * — or only ever tested one spelling — fails the build instead of looking thorough.
 */
/**
 * One guard fixture, as the suites and gate rule 17 read it. The shape is declared once, in
 * `extension-fixtures.d.mts`, because a second copy of it here would be a second answer.
 *
 * `spelling` is how the same target is named — the package's name, an absolute path that
 * resolves to it, or a `..` that walks to it — and `when` says whether the refusal is expected
 * during the load or from a closure the loaded extension returned.
 */
export const GUARD_FIXTURES = [
  { name: 'ext-assembled', expect: 'refused', via: 'reach', spelling: 'name', when: 'boot' },
  { name: 'ext-late', expect: 'refused', via: 'reach', spelling: 'name', when: 'boot' },
  { name: 'ext-reach-absolute', expect: 'refused', via: 'reach', spelling: 'absolute', when: 'boot' },
  { name: 'ext-reach-relative', expect: 'refused', via: 'reach', spelling: 'relative', when: 'boot' },
  { name: 'ext-reach-after-boot', expect: 'refused', via: 'reach', spelling: 'name', when: 'after-boot' },
  // IT-285: the ESM half, in both extension flavours. `module.registerHooks` sees `import()`
  // as well as `require`, so the same computed specifier is refused whether the extension is
  // a `.mjs` or a `.cjs` file — the second one is what issue #6 measured as admitted while
  // the documentation said the CommonJS half was enforced.
  { name: 'ext-import-computed-esm', expect: 'refused', via: 'reach', spelling: 'name', when: 'boot' },
  { name: 'ext-import-computed-cjs', expect: 'refused', via: 'reach', spelling: 'name', when: 'boot' },
  { name: 'ext-data', expect: 'admitted', via: null, spelling: null, when: 'boot' },
];

const ASSEMBLED_INDEX = `'use strict';
const { createRequire } = require('node:module');

const load = createRequire(__filename);
const scope = ['@agentix-e', 'db-node'].join('/');
const core = load(scope + '/core');

exports.activate = (context) => ({
  // Reached only if nothing refused the resolution: a second registry, sharing nothing
  // with the host's, which is the state E_EXTENSION_IMPORTS_CORE exists to prevent.
  distinct: new core.ProviderRegistry() !== context.providers,
});
`;

const LATE_INDEX = `'use strict';
const { createRequire } = require('node:module');

exports.activate = () => {
  const load = createRequire(__filename);
  const scope = ['@agentix-e', 'db-node'].join('/');
  return { core: typeof load(scope + '/core').ProviderRegistry };
};
`;

const DATA_INDEX = `'use strict';
exports.activate = () => ({ peer: '@agentix-e/db-node', range: '^2.0.0', resolved: false });
`;

/**
 * The same target, named by an absolute path.
 *
 * Two levels up from this file is the app's `node_modules`, and the core package is
 * installed there — the second installation a deployment has when the host and its
 * extensions share one tree. Nothing in this source is a literal equal to the package's
 * name, so nothing static can refuse it; the resolution is the whole evidence.
 */
const REACH_ABSOLUTE_INDEX = `'use strict';
const { createRequire } = require('node:module');
const { join } = require('node:path');

const load = createRequire(__filename);
const target = join(__dirname, '..', '..', '@agentix-e', 'db-node', 'dist', 'core', 'index.js');
const core = load(target);

exports.activate = () => ({ reached: typeof core.ProviderRegistry });
`;

/** The same reach, walked to with a `..` instead of computed into an absolute path. */
const REACH_RELATIVE_INDEX = `'use strict';
const { createRequire } = require('node:module');

const load = createRequire(__filename);
const core = load('../../@agentix-e/db-node/dist/core/index.js');

exports.activate = () => ({ reached: typeof core.ProviderRegistry });
`;

/**
 * The reach the old guard could not see: a lazy `require` from a closure `activate`
 * returned, called after the host has started.
 *
 * A lazy `require` is idiomatic rather than adversarial — it is how a module avoids paying
 * for a dependency it may not need — and nothing about it says "I am building a second
 * registry". The activation is admitted; what it returns must be refused when it runs.
 */
const REACH_AFTER_BOOT_INDEX = `'use strict';
const { createRequire } = require('node:module');

exports.activate = () => ({
  reach: () => {
    const load = createRequire(__filename);
    return { reached: typeof load('@agentix-e/db-node/core').ProviderRegistry };
  },
});
`;

/**
 * The ESM half, computed at run time — the case issue #6 measured as admitted.
 *
 * Nothing here is a static import: the specifier is assembled, and `import()` is resolved by
 * the ESM loader rather than by `Module._resolveFilename`. Both facts are why the guard needed
 * a second installation of its own rule (`module.registerHooks`) rather than a better
 * predicate, and this fixture is the measurement that says the second one is there.
 */
const IMPORT_COMPUTED_ESM_INDEX = `export async function activate(context) {
  const scope = ['@agentix-e', 'db-node'].join('/');
  const core = await import(scope + '/core');
  // Reached only if nothing refused the resolution: a registry from a second copy.
  return { distinct: new core.ProviderRegistry() !== context.providers };
}
`;

/** The same reach written in a CommonJS extension: `.cjs`, `exports.activate`, `import()`. */
const IMPORT_COMPUTED_CJS_INDEX = `'use strict';

exports.activate = async (context) => {
  const scope = ['@agentix-e', 'db-node'].join('/');
  const core = await import(scope + '/core');
  return { distinct: new core.ProviderRegistry() !== context.providers };
};
`;

/**
 * S12 — an extension built against a contract this host does not serve.
 *
 * The module has no imports and a single export, because the claim is about the *order*
 * of the refusal: an alien extension is refused while it is still a `package.json`, so
 * the shipped module is never evaluated and nothing it would have opened exists. A file
 * that could fail on its own would make the test prove the wrong thing.
 */
const ALIEN_INDEX = `'use strict';
exports.activate = () => ({ alien: true });
`;

/**
 * The contract every fixture extension declares, and the one the host offers.
 *
 * One constant because the two have to agree: the fixture set exists to measure
 * dependency layouts and store scopes, not compatibility, so every extension in it is
 * built against the same host. `ext-alien` is the exception, and it names its contract
 * explicitly at the call site.
 */
export const HOST_CONTRACT = {
  contractId: 'db-node.host',
  contractVersion: '1.0.0',
  compatibilityLevel: 'exact',
  // The two fields the registry ranks by, present because the boot path binds this same
  // object: a partial offer would leave every registration stamped at epoch 0 and a
  // deployment comparing an epoch nobody declared.
  contractEpoch: 1,
  priorityCeiling: 100,
};

const CONTRACT = { contractId: 'db-node.host', contractVersion: '1.0.0', compatibilityLevel: 'exact' };

/** A declaration of some other contract, for the fixture whose whole job is disagreement. */
const otherContract = (contractId) => ({ contractId, contractVersion: '1.0.0', compatibilityLevel: 'exact' });

/**
 * S14 — one budget, granted once, whichever member asks first.
 *
 * The check is `get` then `set` on purpose: the grant is not a compare-and-set, it is a
 * "whoever sees the row absent takes it". That makes the store's scope the whole
 * mechanism — a process-scoped store is empty in every member, so every member grants,
 * and the deployment is three budgets of 60 while every boot line is green.
 */
const BUDGET_INDEX = `'use strict';
exports.activate = (context) => ({
  grant: (amount) => {
    const held = context.store.get('budget');
    if (held !== undefined) return { granted: false, held };
    context.store.set('budget', amount);
    return { granted: true, held: amount };
  },
  held: () => context.store.get('budget'),
});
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

/** Pack one package from a manifest and a set of files; return the tarball. */
function packageTarball(into, dir, manifest, files) {
  write(join(dir, 'package.json'), JSON.stringify(manifest));
  for (const [file, content] of Object.entries(files)) write(join(dir, file), content);
  pack(dir, into);
  const name = manifest.name.replace(/^@/, '').replace('/', '-');
  return join(into, `${name}-${manifest.version}.tgz`);
}

/** One installed app: a private manifest and a real `npm install` into its tree. */
function installApp(dir, dependencies, overrides) {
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
}

/**
 * The workspace's own `@agentix-e/db-node`, whose built output becomes the second copy.
 *
 * Two levels up from `e2e/harness`: the suites run from the workspace, and the copy has to
 * be the *built* package because the extension resolves `dist/core/index.js` in it. The
 * suites that use it run after `pnpm build` in CI, and the check below is loud rather than
 * silent: a fixture that quietly installed nothing would make every reach case pass for the
 * wrong reason.
 */
const CORE_PACKAGE_DIR = resolve(import.meta.dirname, '..', '..', 'packages', 'node');

/** The workspace's `@agentix-e/db-extension`, which `db-node` depends on. */
const EXTENSION_PACKAGE_DIR = resolve(CORE_PACKAGE_DIR, '..', 'extension');

/**
 * A second installation of a workspace package.
 *
 * `under` places it inside an extension's own tree — the shape `npm` produces when an
 * extension and its host declare disjoint ranges — instead of beside the app's, which is the
 * hoisted shape. The copy is the built package, because a diagnosis resolves the manifest and
 * the entry point and a copy without them is not an installation.
 */
function installCopy(app, sourceDir, options = {}) {
  const dist = join(sourceDir, 'dist');
  if (!existsSync(dist)) {
    throw new Error(
      `${dist} is missing: the fixtures resolve the built package, so this suite runs after 'pnpm build'`,
    );
  }
  const name = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8')).name;
  const root = options.under === undefined ? app : join(app, 'node_modules', '@acme', options.under);
  const target = join(root, 'node_modules', ...name.split('/'));
  mkdirSync(target, { recursive: true });
  cpSync(join(sourceDir, 'package.json'), join(target, 'package.json'));
  cpSync(dist, join(target, 'dist'), { recursive: true });
  return target;
}

/** A second installation of the core package, beside the extensions that must not reach it. */
export function installCoreCopy(app, options = {}) {
  return installCopy(app, CORE_PACKAGE_DIR, options);
}

/**
 * A second installation of `@agentix-e/db-extension` — the hoisted dependency a host runs and
 * an extension can end up with another copy of.
 *
 * Exported for the case that measures the host's own installation as a subject: `db-node`
 * depends on this package, so a host sees its copy from where it lives and from nowhere else
 * in a layout where the app's working directory holds the second one.
 */
export function installExtensionCopy(app, options = {}) {
  return installCopy(app, EXTENSION_PACKAGE_DIR, options);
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
        novadb: { contract: CONTRACT },
        dependencies: { '@acme/kit': `file:${kit[kitVersion]}` },
      }),
    );
    write(join(dir, 'index.js'), EXTENSION_INDEX);
    pack(dir, tar);
    return join(tar, `acme-${name}-1.0.0.tgz`);
  };

  const writer = extension('ext-writer', '2.0.0');
  const reader = extension('ext-reader', '1.0.0');
  const standalone = (name, files, contract = CONTRACT, extra = {}) => {
    const dir = join(root, name);
    write(
      join(dir, 'package.json'),
      JSON.stringify({
        name: `@acme/${name}`,
        version: '1.0.0',
        main: 'index.js',
        novadb: { contract },
        // The two ESM fixtures need their own entry point and, for `.mjs`, `type: module`.
        ...extra,
      }),
    );
    for (const [file, content] of Object.entries(files)) write(join(dir, file), content);
    pack(dir, tar);
    return join(tar, `acme-${name}-1.0.0.tgz`);
  };
  const rogue = standalone('ext-rogue', { 'index.js': ROGUE_INDEX });
  const deep = standalone('ext-deep', { 'index.js': DEEP_INDEX, 'bridge.js': DEEP_BRIDGE });
  const template = standalone('ext-template', { 'index.js': TEMPLATE_INDEX });
  const renamed = standalone('ext-renamed', { 'index.js': RENAMED_INDEX });
  const aliased = standalone('ext-aliased', { 'index.js': ALIASED_INDEX });
  const resolve = standalone('ext-resolve', { 'index.js': RESOLVE_INDEX });
  const alien = standalone('ext-alien', { 'index.js': ALIEN_INDEX }, otherContract('acme.sidecar'));
  const assembled = standalone('ext-assembled', { 'index.js': ASSEMBLED_INDEX });
  const late = standalone('ext-late', { 'index.js': LATE_INDEX });
  const data = standalone('ext-data', { 'index.js': DATA_INDEX });
  const reachAbsolute = standalone('ext-reach-absolute', { 'index.js': REACH_ABSOLUTE_INDEX });
  const reachRelative = standalone('ext-reach-relative', { 'index.js': REACH_RELATIVE_INDEX });
  const reachAfterBoot = standalone('ext-reach-after-boot', { 'index.js': REACH_AFTER_BOOT_INDEX });
  // Both entries are `index.js`, because the host harness names that file: the difference the
  // two cases measure is the *module system* Node picks for it, which is `type` in the
  // manifest and nothing else.
  const importEsm = standalone('ext-import-computed-esm', { 'index.js': IMPORT_COMPUTED_ESM_INDEX }, CONTRACT, {
    type: 'module',
  });
  const importCjs = standalone('ext-import-computed-cjs', { 'index.js': IMPORT_COMPUTED_CJS_INDEX });

  const hot = (name, version) => {
    const dir = join(root, name);
    write(
      join(dir, 'package.json'),
      JSON.stringify({ name: `@acme/${name}`, version, main: 'index.js', novadb: { contract: CONTRACT } }),
    );
    write(join(dir, 'index.js'), HOT_INDEX(version));
    pack(dir, tar);
    return join(tar, `acme-${name}-${version}.tgz`);
  };
  const hotOld = hot('ext-hot-old', '1.0.0');
  const hotNew = hot('ext-hot-new', '2.0.0');

  const split = installApp(join(root, 'app-split'), {
    '@acme/ext-writer': `file:${writer}`,
    '@acme/ext-reader': `file:${reader}`,
    '@acme/ext-rogue': `file:${rogue}`,
    '@acme/ext-deep': `file:${deep}`,
    '@acme/ext-template': `file:${template}`,
    '@acme/ext-renamed': `file:${renamed}`,
    '@acme/ext-aliased': `file:${aliased}`,
    '@acme/ext-resolve': `file:${resolve}`,
    '@acme/ext-alien': `file:${alien}`,
    '@acme/ext-assembled': `file:${assembled}`,
    '@acme/ext-late': `file:${late}`,
    '@acme/ext-data': `file:${data}`,
    '@acme/ext-reach-absolute': `file:${reachAbsolute}`,
    '@acme/ext-reach-relative': `file:${reachRelative}`,
    '@acme/ext-reach-after-boot': `file:${reachAfterBoot}`,
    '@acme/ext-import-computed-esm': `file:${importEsm}`,
    '@acme/ext-import-computed-cjs': `file:${importCjs}`,
  });

  const pinned = installApp(
    join(root, 'app-pinned'),
    { '@acme/ext-writer': `file:${writer}`, '@acme/ext-reader': `file:${reader}` },
    { '@acme/kit': `file:${kit['2.0.0']}` },
  );

  const hotApp = installApp(join(root, 'app-hot'), {
    '@acme/ext-hot-old': `file:${hotOld}`,
    '@acme/ext-hot-new': `file:${hotNew}`,
  });

  // After the install, and deliberately: the copy is not a dependency of the app, it is the
  // second installation a deployment has when its extensions and its host share one tree —
  // the shape issue #5's harness had to build to measure anything at all.
  installCoreCopy(split);

  return { split, pinned, hot: hotApp, tar, root };
}

/**
 * The fixtures the store suites need, and nothing else.
 *
 * S13 and S14 need exactly two extensions — one that writes a caller-chosen row and one
 * that grants a budget — plus the shared package `ext-writer` imports. Building the
 * split-layout tree for them would be three installs and six tarballs for one extension
 * each, and a fixture that takes longer than the claim it measures is a fixture that
 * gets skipped.
 */
export function buildStoreFixtures(root) {
  const tar = join(root, 'tar');
  mkdirSync(tar, { recursive: true });

  const kit = packageTarball(
    tar,
    join(root, 'kit-2.0.0'),
    {
      name: '@acme/kit',
      version: '2.0.0',
      main: 'index.js',
      novadb: { singleton: true, moduleScopeState: ['put', 'get', 'open'] },
    },
    { 'index.js': KIT_INDEX },
  );

  const writer = packageTarball(
    tar,
    join(root, 'ext-writer'),
    {
      name: '@acme/ext-writer',
      version: '1.0.0',
      main: 'index.js',
      novadb: { contract: CONTRACT },
      dependencies: { '@acme/kit': `file:${kit}` },
    },
    { 'index.js': EXTENSION_INDEX },
  );

  const budget = packageTarball(
    tar,
    join(root, 'ext-budget'),
    { name: '@acme/ext-budget', version: '1.0.0', main: 'index.js', novadb: { contract: CONTRACT } },
    { 'index.js': BUDGET_INDEX },
  );

  const app = installApp(join(root, 'app-store'), {
    '@acme/ext-writer': `file:${writer}`,
    '@acme/ext-budget': `file:${budget}`,
  });

  return { app, tar, root };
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
