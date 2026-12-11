/**
 * One member of a budget, whose store takes its decisions through a log across a wire.
 *
 * The shape under test is `MirroredStore` with an `IDecisionLog`: the row is this
 * process's own (its own directory, its own file backend), and the *decision* is ordered
 * by a process it reaches over mutual TLS. That split is the product: rows replicate, and
 * a decision does not replicate by replicating rows — three members that each compute 60
 * from their own cell and each write 60 converge on one row and authorise 180.
 *
 * The extension is installed by the suite rather than by npm: the claim here is about the
 * decision path, not about an installer, and a fixture that spends four seconds packing a
 * tarball for one `activate` is a fixture that gets skipped. It is a real module, loaded by
 * `startExtensionHost`, in a real process.
 *
 * IPC contract
 * ------------
 *   parent -> member : { cmd: 'stop' }
 *   member -> parent : { type: 'ready', data: { port, member, scope, ordered } }
 *                      { type: 'error', data: { message, code } }
 *
 * HTTP (mutual TLS, TLS 1.3, client certificate required)
 * ------------------------------------------------------
 *   /grant?amount=60   one budget request through `context.store.decide`
 *   /state             what this member holds, and whether its store can order
 */

import https from 'node:https';

import { FileStoreBackend, MirroredStore, sharedStore, startExtensionHost } from '@agentix-e/db-node/extension';

const RAW = process.env.BUDGET_MEMBER_CONFIG;
if (!RAW) {
  process.stderr.write('[budget-member] BUDGET_MEMBER_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/** One request to the log, parsed. The transport is the only thing this file owns. */
const ask = (path, payload) =>
  new Promise((resolve, reject) => {
    const text = JSON.stringify(payload ?? {});
    const request = https.request(
      {
        host: '127.0.0.1',
        port: cfg.log.port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
        ca: cfg.log.ca,
        cert: cfg.cert.cert,
        key: cfg.cert.key,
        minVersion: 'TLSv1.3',
        servername: 'localhost',
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('error', reject);
    request.end(text);
  });

/**
 * The port, over the wire.
 *
 * `compareAndSet` returns the outcome the log ordered, including the value that won when
 * this caller lost — which is what makes the store's retry converge instead of repeating
 * the same wrong proposal.
 */
const log = {
  read: async (key) => {
    const answer = await ask('/read', { key });
    return answer.value === null ? undefined : answer.value;
  },
  compareAndSet: (key, expect, next) => ask('/cas', { key, expect: expect ?? null, next }),
};

/** This member's own rows: its own directory, its own backend, nothing shared. */
const backend = cfg.sharedDirectory
  ? await FileStoreBackend.open({ directory: cfg.sharedDirectory })
  : await FileStoreBackend.open({ directory: cfg.directory });

const store = new MirroredStore(sharedStore(), backend, {
  writer: cfg.member,
  // The deployment's patience, stated rather than defaulted: a burst of three grants is
  // expected to contend, and each caller has to see the value that beat it.
  decisionAttempts: 8,
  ...(cfg.decisionLog === false ? {} : { log }),
});

await store.hydrate();

const entry = cfg.extension;

let host;
try {
  host = await startExtensionHost({
    host: { name: cfg.member, version: '1.0.0' },
    extensions: [{ name: 'budget', entry }],
    store,
    ...(cfg.memberOf ? { memberOf: cfg.memberOf } : {}),
    ...(cfg.storePolicy ? { storePolicy: cfg.storePolicy } : {}),
  });
} catch (error) {
  send({
    type: 'error',
    data: {
      message: error instanceof Error ? error.message : String(error),
      code: typeof error?.code === 'string' ? error.code : 'E_UNEXPECTED',
    },
  });
  process.exit(1);
}

const activation = host.started[0]?.activation;

const answer = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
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
    try {
      if (url.pathname === '/grant') {
        const amount = Number(url.searchParams.get('amount') ?? '60');
        if (activation?.grant === undefined) {
          answer(res, 500, { error: 'the extension returned no grant' });
          return;
        }
        const decision = await activation.grant(amount);
        answer(res, 200, { member: cfg.member, ...decision });
        return;
      }
      if (url.pathname === '/state') {
        answer(res, 200, {
          member: cfg.member,
          scope: host.storeScope,
          ordered: store.decide !== undefined,
          keys: store.keys(),
        });
        return;
      }
      answer(res, 404, { error: 'not found' });
    } catch (error) {
      // `E_NOT_ORDERED` is an answer, not a crash: a caller that reaches a member whose log
      // cannot order is told which capability is missing, which is the whole of S27.
      answer(res, 409, {
        member: cfg.member,
        code: typeof error?.code === 'string' ? error.code : 'E_UNEXPECTED',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
);

server.on('error', (error) => send({ type: 'error', data: { message: error.message } }));

server.listen(cfg.port ?? 0, cfg.host ?? '127.0.0.1', () => {
  send({
    type: 'ready',
    data: {
      port: server.address().port,
      member: cfg.member,
      scope: host.storeScope,
      ordered: store.decide !== undefined,
    },
  });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') server.close(() => process.exit(0));
});
