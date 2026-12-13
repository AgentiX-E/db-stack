/**
 * Extension host — a real process that hands its context to real extensions.
 *
 * The three claims this process exists to make are only true or false across a
 * process boundary: an extension is handed the host's registries rather than
 * building its own; two copies of a shared package agree through the store the host
 * owns and not through their module scopes; and a split layout is named at boot
 * instead of surfacing as a wrong number later.
 *
 * The extensions are installed from `file:` tarballs into a temp app directory by
 * `extension-fixtures.mjs`; this process loads them from there with the loader under
 * test, serves what it found over mutual TLS, and reports its startup diagnosis.
 *
 * IPC contract
 * ------------
 *   parent -> host : { cmd: 'stop' }
 *   host -> parent : { type: 'ready', data: { port, loaded, refused, afterBoot, selfReach, diagnosis, duplicate } }
 *                    { type: 'error', data: { message } }
 */

import https from 'node:https';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { token } from '@agentix-e/db-node/core';
import {
  ExtensionLoadError,
  ExtensionRegistry,
  FileStoreBackend,
  MirroredStore,
  createExtensionContext,
  loadExtension,
  sharedStore,
} from '@agentix-e/db-node/extension';
import { assertInstalledCopies, diagnoseCopies, diagnoseInstalledCopies } from '@agentix-e/db-node/health';

const RAW = process.env.EXTENSION_HOST_CONFIG;
if (!RAW) {
  process.stderr.write('[extension-host] EXTENSION_HOST_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

const send = (message) => process.send?.(message);

/**
 * S3b — a store that crosses the process boundary, supplied by the host.
 *
 * The backend is the one the package ships: a directory, one file per key, written
 * through a temporary file and an atomic rename. Two hosts pointed at the same path
 * agree on the row because they read the same bytes, not because they share a module.
 * The write is flushed before the reply so the second host, started afterwards, has
 * something to hydrate.
 */
const backend = cfg.store?.kind === 'file' ? await FileStoreBackend.open({ directory: cfg.store.path }) : null;
const mirrored = backend === null ? null : new MirroredStore(sharedStore(), backend);
if (mirrored) await mirrored.hydrate();

const context = createExtensionContext({
  host: { name: 'e2e-host', version: '1.0.0' },
  ...(mirrored ? { store: mirrored } : {}),
  // The offer, when the parent asked the host to state one. Every extension in the
  // fixture set declares it except `ext-alien`, which is the case S12 measures: an
  // extension is refused because of what its manifest says, in a process that installed
  // it with `npm`, before the module is evaluated.
  ...(cfg.contract ? { contract: cfg.contract } : {}),
});
const loaded = [];
const refused = [];

for (const name of cfg.extensions ?? []) {
  const entry = join(cfg.app, 'node_modules', '@acme', name, 'index.js');
  try {
    const extension = await loadExtension(entry, context);
    loaded.push({ name, activation: extension.activation });
  } catch (error) {
    refused.push({
      name,
      code: error instanceof ExtensionLoadError ? error.code : 'E_UNEXPECTED',
      // Which guard fired, structurally: S30 asserts this, and an assertion about it
      // written against the sentence would be an assertion about wording.
      via: error instanceof ExtensionLoadError ? (error.reach?.via ?? null) : null,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

for (const name of cfg.rogues ?? []) {
  const entry = join(cfg.app, 'node_modules', '@acme', name, 'index.js');
  try {
    await loadExtension(entry, context);
    refused.push({ name, code: 'E_LOADED', via: null, message: 'the rogue extension was loaded' });
  } catch (error) {
    refused.push({
      name,
      code: error instanceof ExtensionLoadError ? error.code : 'E_UNEXPECTED',
      via: error instanceof ExtensionLoadError ? (error.reach?.via ?? null) : null,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

const byName = (name) => loaded.find((entry) => entry.name === name)?.activation;

/** An activation as it can cross the IPC boundary: values, not functions or cycles. */
const plain = (value) => {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return null;
  }
};

// S6 — the duplicate the second copy would produce is refused, and the refusal is
// reported to the caller that lost rather than only visible to `get()`'s winner.
const probe = token('e2e.copies.probe');
let duplicate;
try {
  if (loaded[0]) context.providers.registerUnique(probe, { id: loaded[0].name }, { name: loaded[0].name });
  if (loaded[1]) context.providers.registerUnique(probe, { id: loaded[1].name }, { name: loaded[1].name });
  duplicate = { refused: false };
} catch (error) {
  duplicate = { refused: true, code: error.code, message: error.message };
}
const summary = context.providers.getSummary();

/**
 * S45 — the reach the loader cannot see, taken after the loader has finished.
 *
 * The activation is admitted at boot and hands back a closure; the reach is taken here, with
 * the host already serving. A guard installed for the duration of one load answers
 * `reached` here, which is the window issue #5 measured.
 */
const afterBoot = [];
for (const entry of loaded) {
  const reach = entry.activation?.reach;
  if (typeof reach !== 'function') continue;
  try {
    afterBoot.push({ name: entry.name, outcome: 'reached', value: plain(reach()) });
  } catch (error) {
    afterBoot.push({
      name: entry.name,
      outcome: 'refused',
      // The refusal is the guard's own class rather than a load error: there is no loader
      // left to translate it, which is why the class carries a code of its own.
      code: typeof error?.code === 'string' ? error.code : null,
      error: error?.name ?? 'Error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * S47 — the deployment's own application, while the guard is installed.
 *
 * This process is the application: it lives outside every extension root, it already
 * imported the package at boot, and it resolves it again here. A guard that refused this
 * would refuse the code that installed it.
 */
const appRequire = createRequire(import.meta.url);
let selfReach;
try {
  selfReach = { resolved: typeof appRequire('@agentix-e/db-node/core').token };
} catch (error) {
  selfReach = { error: error?.name ?? 'Error', message: error instanceof Error ? error.message : String(error) };
}

// S8 — the layout the installer produced, read from the process that lives in it.
// `declarationSource: 'manifest'` is the natural boot call: nothing is supplied, so the
// only thing that can refuse the split is the `novadb` block the copies publish. The
// probe is the shipped one, resolving through Node from each directory.
const subjects = [
  { declaredBy: 'acme-host', dir: cfg.app },
  ...(cfg.extensions ?? []).map((name) => ({
    declaredBy: `@acme/${name}`,
    dir: join(cfg.app, 'node_modules', '@acme', name),
  })),
];
const diagnosis =
  cfg.declarationSource === 'manifest'
    ? await diagnoseInstalledCopies({
        subjects,
        packages: ['@acme/kit'],
        ...(cfg.declarations ? { declarations: cfg.declarations } : {}),
      })
    : diagnoseCopies(cfg.evidence ?? [], cfg.declarations ?? {});

/**
 * S73/S74 — the boot call, as a boot makes it.
 *
 * `diagnoseInstalledCopies` reports and `assertInstalledCopies` refuses; `startExtensionHost`
 * calls the second, so a suite that only measured the first would be measuring the half that
 * cannot stop a process. The refusal is recorded rather than thrown so this host can answer
 * for both facts in one message.
 */
let copiesRefusal = null;
if (cfg.assertCopies === true) {
  try {
    await assertInstalledCopies({
      subjects,
      packages: ['@acme/kit'],
      ...(cfg.declarations ? { declarations: cfg.declarations } : {}),
    });
    copiesRefusal = { refused: false };
  } catch (error) {
    // The thrower is `assertSingleCopies`, which throws its own class: read the fields the
    // way the duplicate block above reads them, so the refusal is reported by the shape it
    // has rather than by a guard that no run reaches.
    copiesRefusal = { refused: true, code: error.code, message: error.message };
  }
}

const answer = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = https.createServer(
  {
    key: cfg.cert.key,
    cert: cfg.cert.cert,
    ca: cfg.cert.ca,
    minVersion: 'TLSv1.3',
    requestCert: true,
    rejectUnauthorized: true,
  },
  async (req, res) => {
    const url = new URL(req.url ?? '/', `https://${req.headers.host}`);
    const index = Number(url.searchParams.get('i') ?? '0');
    const writer = byName(cfg.extensions?.[0]);
    const reader = byName(cfg.extensions?.[1]);

    switch (url.pathname) {
      case '/state':
        answer(res, 200, {
          entries: context.store.size,
          keys: context.store.keys(),
          writers: context.store.writers,
          scope: context.store.scope,
          rows: Object.fromEntries(context.store.keys().map((key) => [key, context.store.get(key)])),
        });
        return;
      case '/tenants': {
        // S12 — two hosts in one process, which is the shape a gateway has when it
        // serves two tenants. Each context derives its own store key from the identity
        // it was given; a row written by one is absent from the other.
        const tenantA = createExtensionContext({ host: { name: 'tenant-a', version: '1.0.0' } });
        const tenantB = createExtensionContext({ host: { name: 'tenant-b', version: '1.0.0' } });
        tenantA.store.set('row:tenant', { by: 'tenant-a' });
        answer(res, 200, {
          aScope: tenantA.store.scope,
          bScope: tenantB.store.scope,
          aRead: tenantA.store.get('row:tenant'),
          bRead: tenantB.store.get('row:tenant') ?? null,
          // The same host twice is the same cell, which is the point of the store.
          sameHost: (() => {
            const first = createExtensionContext({ host: { name: 'tenant-a', version: '1.0.0' } });
            const second = createExtensionContext({ host: { name: 'tenant-a', version: '2.0.0' } });
            first.store.set('row:upgrade', 'kept');
            return second.store.get('row:upgrade');
          })(),
        });
        return;
      }
      case '/write': {
        // Flushed before the reply: the next host has to be able to hydrate from
        // what this one claims to have written.
        const entries = writer.write(index);
        if (mirrored) await mirrored.flush();
        answer(res, 200, { version: writer.version, entries });
        return;
      }
      case '/read':
        answer(res, 200, { version: reader.version, row: reader.read(index) });
        return;
      case '/module-write':
        answer(res, 200, { version: writer.version, entries: writer.writeModule(index) });
        return;
      case '/module-read':
        answer(res, 200, { version: reader.version, row: reader.readModule(index) });
        return;
      case '/identity': {
        // S4 — one copy's error, judged by the other copy.
        const fault = writer.fault();
        answer(res, 200, {
          faultFrom: writer.version,
          judgedBy: reader.version,
          ...reader.accepts(fault),
        });
        return;
      }
      case '/duplicate':
        answer(res, 200, { ...duplicate, summary });
        return;
      case '/handover': {
        // S7 — one slot, two live releases. The old one is activated first, the new
        // one is registered over it while a reference is still held, the retire is
        // refused for that reason, and it succeeds once the reference drains.
        if (!cfg.hot) {
          answer(res, 404, { error: 'not configured for a handover' });
          return;
        }
        let live = true;
        const registry = new ExtensionRegistry({ version: () => '1.0.0' }, { inUse: () => live });
        const entryOf = (name) => join(cfg.app, 'node_modules', '@acme', name, 'index.js');

        const first = registry.register(cfg.hot.slot, cfg.hot.old.version);
        const oldModule = await loadExtension(entryOf(cfg.hot.old.name), context);
        const second = registry.register(cfg.hot.slot, cfg.hot.new.version);
        const newModule = await loadExtension(entryOf(cfg.hot.new.name), context);
        const blocked = registry.retire(cfg.hot.slot);
        live = false;
        const retired = registry.retire(cfg.hot.slot);

        answer(res, 200, {
          first,
          second,
          blocked,
          retired,
          list: registry.list(),
          resolved: registry.resolve(cfg.hot.slot),
          writers: context.store.writers,
          oldPing: oldModule.activation?.ping?.(),
          newPing: newModule.activation?.ping?.(),
        });
        return;
      }
      case '/pools':
        answer(res, 200, { writer: writer.open(), reader: reader.open() });
        return;
      default:
        answer(res, 404, { error: 'not found' });
    }
  },
);

server.on('error', (error) => send({ type: 'error', data: { message: error.message } }));

server.listen(cfg.port ?? 0, cfg.host ?? '127.0.0.1', () => {
  send({
    type: 'ready',
    data: {
      port: server.address().port,
      // `activation` is included as what survives a wire, because S29 asserts what an
      // admitted extension *returned* — a suite that only asserted the name would pass
      // for an extension that activated into nothing.
      loaded: loaded.map((entry) => ({
        name: entry.name,
        version: entry.activation?.version,
        activation: plain(entry.activation),
      })),
      refused,
      afterBoot,
      selfReach,
      duplicate,
      diagnosis,
      copiesRefusal,
      storeEntries: context.store.size,
    },
  });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') {
    server.close(() => process.exit(0));
  }
});
