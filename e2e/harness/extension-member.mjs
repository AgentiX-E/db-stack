/**
 * One member of a cluster — a real process, a membership declaration, and a store whose
 * scope is the question.
 *
 * S14 is about a number that looks the same in every process and means something
 * different: a budget of 60 kept in a process-scoped store is 60 **per member**, so a
 * three-member deployment grants 180 and every member's boot diagnosis is green while
 * that is true. The only way to see the difference is three processes:
 *
 *   with a backend      one member grants, the other two read the row it wrote, and the
 *                       deployment's budget is 60 once — because the store the host
 *                       handed out is `shared`;
 *   without a backend   each member grants its own 60, the boot line says so
 *                       (`W_SHARED_STORE_PROCESS_LOCAL`), and the total is 180.
 *
 * The second case asserts a defect rather than a wish. It is the measurement the warning
 * exists to make possible: the numbers are what a deployment would really have, and the
 * claim is only that nothing is silent about it.
 *
 * The shared location is a directory every member opens — the model of the replicated
 * store, which the issue's boundaries put in the harness rather than in the product.
 * The link is a pull, not a feed: a member reads the directory at boot and when asked,
 * so "member two started after member one granted" is a fact rather than a race.
 *
 * IPC contract
 * ------------
 *   parent -> member : { cmd: 'stop' }
 *   member -> parent : { type: 'ready', data: { port, member, scope, warnings } }
 *                      { type: 'error', data: { message } }
 *
 * HTTP (mutual TLS, TLS 1.3, client certificate required)
 * ------------------------------------------------------
 *   /grant?amount=60   ask the extension for the budget, flush the write, report whether
 *                      this member was the one that granted it
 *   /state             what this member holds, what scope it was handed, what it warned
 */

import https from 'node:https';
import { join } from 'node:path';

import {
  FileStoreBackend,
  MirroredStore,
  rowStamp,
  sharedStore,
  stampClock,
  startExtensionHost,
} from '@agentix-e/db-node/extension';

const RAW = process.env.EXTENSION_MEMBER_CONFIG;
if (!RAW) {
  process.stderr.write('[extension-member] EXTENSION_MEMBER_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/** A backend that is read and written, never followed — see the module comment. */
class PullOnly {
  #backend;

  constructor(backend) {
    this.#backend = backend;
  }

  load() {
    return this.#backend.load();
  }

  put(key, value) {
    return this.#backend.put(key, value);
  }

  remove(key) {
    return this.#backend.remove(key);
  }
}

let store;
if (typeof cfg.directory === 'string') {
  const backend = await FileStoreBackend.open({ directory: cfg.directory });
  store = new MirroredStore(sharedStore(), new PullOnly(backend), {
    clock: stampClock(cfg.member, () => cfg.wall ?? 1_000),
    writer: cfg.member,
  });
  // Before the extension activates: a member that boots late has to see the grant that
  // already happened, and the only place it can come from is the shared location.
  await store.hydrate();
}

const entry = join(cfg.app, 'node_modules', '@acme', cfg.extension, 'index.js');
let host;
try {
  host = await startExtensionHost({
    host: { name: cfg.member, version: '1.0.0' },
    extensions: [{ name: cfg.extension, entry }],
    ...(store === undefined ? {} : { store }),
    // The boot path states the contract when the parent asked it to: the extension is
    // then judged against it from its manifest, in a process that installed it with npm,
    // before `activate` runs. Omitting it is the pre-IT-249 host, which checks nothing.
    ...(cfg.contract ? { contract: cfg.contract } : {}),
    memberOf: { kind: 'cluster', name: cfg.cluster ?? 'orders' },
    // S16: a deployment that will not authorise a budget per member asks the boot path to
    // refuse instead of warn. Omitted, the host keeps the pre-IT-269 default.
    ...(cfg.storePolicy ? { storePolicy: cfg.storePolicy } : {}),
  });
} catch (error) {
  send({
    type: 'error',
    data: {
      message: error instanceof Error ? error.message : String(error),
      // The code, not only the sentence: an assertion about a refusal that matches on
      // prose is an assertion about wording.
      code: typeof error?.code === 'string' ? error.code : 'E_UNEXPECTED',
    },
  });
  process.exit(1);
}

const activation = host.started[0]?.activation;

const answer = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const rows = () => {
  const held = host.context.store;
  return Object.fromEntries(held.keys().map((name) => [name, held.get(name)]));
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

    switch (url.pathname) {
      case '/grant': {
        const amount = Number(url.searchParams.get('amount') ?? '60');
        // The decision is made against the shared row, not against this member's replica.
        // A budget check on a snapshot is the reason a deployment ends up with three
        // budgets: the local cell is a replica by design, and only the shared location
        // says whether anybody has granted already. With a process store there is nothing
        // to read and this is a no-op — which is the second case.
        if (store !== undefined) await store.hydrate();
        const decision = activation.grant(amount);
        if (store !== undefined) await store.flush();
        answer(res, 200, {
          member: cfg.member,
          ...decision,
          // Read back through the same store the extension used, after the write has
          // been flushed — a grant that is only local is exactly what the second case
          // measures.
          held: host.context.store.get('budget'),
          scope: host.storeScope,
          warnings: host.warnings,
        });
        return;
      }
      case '/state':
        answer(res, 200, {
          member: cfg.member,
          scope: host.storeScope,
          // What the boot path was told, read back from the context every extension was
          // handed — the same object, not a second statement of it.
          contract: host.context.contract?.contractId ?? null,
          warnings: host.warnings,
          held: host.context.store.get('budget'),
          keys: host.context.store.keys(),
          rows: rows(),
          failures: store === undefined ? 0 : store.failures.length,
        });
        return;
      case '/forget': {
        const key = url.searchParams.get('key') ?? 'budget';
        const removed = host.context.store.delete(key);
        if (store !== undefined) await store.flush();
        answer(res, 200, {
          member: cfg.member,
          removed,
          held: host.context.store.get('budget') ?? null,
          keys: host.context.store.keys(),
          failures: store === undefined ? 0 : store.failures.length,
        });
        return;
      }
      case '/prune': {
        const wall = Number(url.searchParams.get('wall') ?? cfg.wall ?? 1_000);
        const pruned = store === undefined ? 0 : await store.prune(rowStamp(BigInt(wall), 0, cfg.member));
        answer(res, 200, { member: cfg.member, pruned, keys: host.context.store.keys() });
        return;
      }
      default:
        answer(res, 404, { error: 'not found' });
    }
  },
);

server.on('error', (error) => {
  send({ type: 'error', data: { message: error.message } });
  setTimeout(() => process.exit(1), 20);
});

server.listen(cfg.port ?? 0, cfg.host ?? '127.0.0.1', () => {
  send({
    type: 'ready',
    data: {
      port: server.address().port,
      member: cfg.member,
      scope: host.storeScope,
      warnings: host.warnings,
    },
  });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') {
    server.close(() => {
      store?.close();
      process.exit(0);
    });
  }
});
