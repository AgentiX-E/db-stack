/**
 * One member of a federated budget: rows are its own, decisions are the owner's.
 *
 * The composition is the product claim of issue #4's federation half, and it is three
 * published pieces and one deployment choice:
 *
 *   `RingDecisionSites`      which site owns each key — a pure function of the key and the
 *                            site list, identical in every datacenter
 *   `RemoteDecisionLog`      one site's log over a transport this process supplies
 *   `RoutedDecisionLog`      reads and comparisons sent where the key is owned, and a
 *                            refusal that names the site when that place cannot be reached
 *   `MirroredStore` + `log`  the store that computes against the ordered value
 *
 * Two members built from the same site list ask the same site; neither can authorise a
 * budget of its own. That is what makes S36 "60" rather than "120 across two datacenters,
 * each of which thought it had sixty".
 *
 * The transport is this file's only piece of plumbing — HTTPS with mutual TLS — because the
 * package deliberately does not own framing or certificates. Every rule above it (presence,
 * refusal, the answer a lost comparison carries) is the package's.
 *
 * IPC contract
 * ------------
 *   parent -> member : { cmd: 'stop' }
 *   member -> parent : { type: 'ready', data: { port, member, ordered, sites } }
 *                      { type: 'error', data: { message, code } }
 *
 * HTTP (mutual TLS, TLS 1.3, client certificate required)
 * ------------------------------------------------------
 *   /grant?amount=60   one budget request through `context.store.decide`
 *   /route?key=...     the site that owns a key, as this member computes it
 *   /state             what this member holds, and whether its store can order
 */

import https from 'node:https';

import { RemoteDecisionLog, RingDecisionSites, RoutedDecisionLog } from '@agentix-e/db-federation';
import { FileStoreBackend, MirroredStore, sharedStore, startExtensionHost } from '@agentix-e/db-node/extension';

const RAW = process.env.DECISION_MEMBER_CONFIG;
if (!RAW) {
  process.stderr.write('[decision-member] DECISION_MEMBER_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/** One decision request to one site, over mutual TLS. */
const transport = {
  call: (site, request) => {
    const endpoint = cfg.sites.find((candidate) => candidate.id === site);
    if (endpoint === undefined) {
      // A site the ring names and the config does not describe. Rejecting here keeps the
      // failure at the transport boundary, where `RoutedDecisionLog` turns it into a
      // refusal that names the site instead of a routing decision taken elsewhere.
      return Promise.reject(new Error(`no endpoint configured for site '${site}'`));
    }
    return new Promise((resolve, reject) => {
      const text = JSON.stringify(request);
      const call = https.request(
        {
          host: '127.0.0.1',
          port: endpoint.port,
          path: '/decision',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
          ca: cfg.cert.ca,
          cert: cfg.cert.cert,
          key: cfg.cert.key,
          minVersion: 'TLSv1.3',
          servername: 'localhost',
          // A site that is down must fail the decision promptly: an unanswered request is a
          // request handler waiting on a socket, which is the incident getting worse.
          timeout: 5_000,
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
      call.on('timeout', () => call.destroy(new Error(`site '${site}' did not answer within 5s`)));
      call.on('error', reject);
      call.end(text);
    });
  },
};

/** The same ring in every datacenter: same site list, same owners. */
const sites = new RingDecisionSites({
  sites: cfg.sites.map((site) => site.id),
  links: Object.fromEntries(cfg.sites.map((site) => [site.id, new RemoteDecisionLog(transport, site.id)])),
});
const log = new RoutedDecisionLog(sites);

/** This member's own rows: its own directory, its own backend, nothing shared. */
const backend = await FileStoreBackend.open({ directory: cfg.directory });

const store = new MirroredStore(sharedStore(), backend, {
  writer: cfg.member,
  // Three grants are expected to contend and each caller has to see the value that beat it,
  // which is the retry policy this deployment chooses on the same log.
  decisionAttempts: 8,
  log,
});

await store.hydrate();

let host;
try {
  host = await startExtensionHost({
    host: { name: cfg.member, version: '1.0.0' },
    extensions: [{ name: 'budget', entry: cfg.extension }],
    store,
    ...(cfg.memberOf ? { memberOf: cfg.memberOf } : {}),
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
      if (url.pathname === '/route') {
        const key = url.searchParams.get('key') ?? '';
        answer(res, 200, { member: cfg.member, key, site: sites.siteOf(key) });
        return;
      }
      if (url.pathname === '/state') {
        answer(res, 200, {
          member: cfg.member,
          scope: host.storeScope,
          ordered: store.decide !== undefined,
          sites: sites.sites,
          keys: store.keys(),
        });
        return;
      }
      answer(res, 404, { error: 'not found' });
    } catch (error) {
      // `E_NOT_ORDERED` is an answer, not a crash: the caller is told which site could not
      // order, which is the whole of S37. The store wraps the router's refusal, so the site
      // is one level down the cause chain.
      answer(res, 409, {
        member: cfg.member,
        code: typeof error?.code === 'string' ? error.code : 'E_UNEXPECTED',
        site: error?.site ?? error?.cause?.site ?? null,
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
      ordered: store.decide !== undefined,
      sites: sites.sites,
    },
  });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') server.close(() => process.exit(0));
});
