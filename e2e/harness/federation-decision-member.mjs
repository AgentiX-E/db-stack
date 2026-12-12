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
 * `/migrate` is the other half of the story: a site leaving the ring moves keys, and a move
 * that lost the value would be a fresh budget per configuration change. It runs the published
 * `migrateDecision` against two real sites, so what the suite measures is the product's
 * sequencing and refusal rather than a harness's idea of them.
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
 *   /grant?amount=60      one budget request through `context.store.decide`
 *   /budget?key=...       the ordered value, through `log.read` — the probe a caller uses
 *                         after a reply was lost, and never the cell `store.get` returns
 *   /route?key=...        the site that owns a key, as this member computes it
 *   /migrate?key=..&to=.. hand a key to another site, then report the value that survived
 *   /state                what this member holds, and whether its store can order
 */

import https from 'node:https';

import {
  RemoteDecisionLog,
  RingDecisionSites,
  RoutedDecisionLog,
  decodeDecisionSnapshot,
  migrateDecision,
} from '@agentix-e/db-federation';
import { FileStoreBackend, MirroredStore, sharedStore, startExtensionHost } from '@agentix-e/db-node/extension';

const RAW = process.env.DECISION_MEMBER_CONFIG;
if (!RAW) {
  process.stderr.write('[decision-member] DECISION_MEMBER_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/**
 * One request to one site, over mutual TLS, with the site's answer or its refusal.
 *
 * A non-200 is rejected as an error carrying the site's `code` and `message`, because that is
 * what `RoutedDecisionLog` needs to turn into a refusal naming the site. A transport that
 * returned the 409 body as if it were a reply would hand `RemoteDecisionLog` a document with
 * no `found` field and report a wire fault where there was an answer.
 */
function post(site, path, payload) {
  const endpoint = cfg.sites.find((candidate) => candidate.id === site);
  if (endpoint === undefined) {
    // A site the ring names and the config does not describe. Rejecting here keeps the
    // failure at the transport boundary, where `RoutedDecisionLog` turns it into a
    // refusal that names the site instead of a routing decision taken elsewhere.
    return Promise.reject(new Error(`no endpoint configured for site '${site}'`));
  }
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(payload);
    const call = https.request(
      {
        host: '127.0.0.1',
        port: endpoint.port,
        path,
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
          let parsed;
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            parsed = raw === '' ? {} : JSON.parse(raw);
          } catch (error) {
            reject(error);
            return;
          }
          if (response.statusCode !== 200) {
            const error = new Error(
              typeof parsed.message === 'string' ? parsed.message : `site '${site}' answered ${response.statusCode}`,
            );
            if (typeof parsed.code === 'string') error.code = parsed.code;
            error.site = site;
            reject(error);
            return;
          }
          resolve(parsed);
        });
      },
    );
    call.on('timeout', () => call.destroy(new Error(`site '${site}' did not answer within 5s`)));
    call.on('error', reject);
    call.end(text);
  });
}

/** The decision half: one question to one site. */
const transport = {
  call: (site, request) => post(site, '/decision', request),
};

/** The move half: the same link, the three steps the package sequences. */
const transfer = {
  quiesce: async (site, key) =>
    decodeDecisionSnapshot(await post(site, '/transfer', { op: 'quiesce', key }), `quiesce reply from '${site}'`),
  adopt: async (site, key, snapshot) => {
    await post(site, '/transfer', { op: 'adopt', key, ...snapshot });
  },
  resume: async (site, key) => {
    await post(site, '/transfer', { op: 'resume', key });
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
      if (url.pathname === '/budget') {
        // Through the routed log, not the local cell: after a lost reply the cell is whatever
        // this process last saw, and the truth is what the owner decided. A probe that read
        // the cell would report the caller's hope as the budget.
        const key = url.searchParams.get('key') ?? '';
        const value = await log.read(key);
        answer(res, 200, { member: cfg.member, key, value: value ?? null });
        return;
      }
      if (url.pathname === '/route') {
        const key = url.searchParams.get('key') ?? '';
        answer(res, 200, { member: cfg.member, key, site: sites.siteOf(key) });
        return;
      }
      if (url.pathname === '/migrate') {
        const key = url.searchParams.get('key') ?? '';
        const to = url.searchParams.get('to') ?? '';
        // `from` is what this member routes to now, and `to` is what the deployment intends:
        // the same two facts a real drain has, and the reason a move that named the same site
        // twice would be refused rather than quietly done.
        const from = sites.siteOf(key);
        const snapshot = await migrateDecision({ key, from, to, transfer });
        answer(res, 200, { member: cfg.member, key, from, to, snapshot });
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
      // order, which is the whole of S37. The site is read from the error the store hands
      // back and never from its `cause`: that indirection is what issue #5 recorded as G4,
      // and a harness that unwrapped it would report the old shape as working.
      const refusal = error;
      answer(res, 409, {
        member: cfg.member,
        code: typeof refusal?.code === 'string' ? refusal.code : 'E_UNEXPECTED',
        stage: typeof refusal?.stage === 'string' ? refusal.stage : null,
        site: refusal?.site ?? null,
        leaderId: refusal?.leaderId ?? null,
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
