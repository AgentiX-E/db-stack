/**
 * One datacenter's decision site: an ordered log, behind mutual TLS, with a journal.
 *
 * This process stands in for "the cluster that owns a key" — the gateway a site puts in
 * front of its `RaftDecisionLog`. The ordering authority itself is not what these cases
 * measure; `cluster-decision-log.test.ts` measures it against three real Raft members. What
 * is measured here is the *routing*: a member in one datacenter must have its decision
 * ordered by the site that owns the key, over a link that is real TLS in a real process.
 *
 * The log is deliberately small and deliberately synchronous between the read and the write:
 *
 *   - **One atomic step.** No `await` between `rows.get` and `rows.set`, so two requests
 *     cannot interleave inside the comparison. That is the guarantee `IDecisionLog` demands
 *     of every implementation, and one process's event loop provides it for free.
 *   - **A journal.** A decision is in the journal before the reply leaves, so a site that is
 *     killed and started again answers with the budget it had rather than a fresh one. S38 is
 *     the case that would fail without it, and it is the case an operator actually faces.
 *   - **Presence is stated.** `expectPresent` and `valuePresent` travel as booleans because
 *     JSON cannot distinguish "no value" from "the field was omitted" — the distinction the
 *     first decision on a key depends on.
 *
 * IPC contract
 * ------------
 *   parent -> child : { cmd: 'stop' }
 *   child -> parent : { type: 'ready', data: { port, site } }
 *                     { type: 'error', data: { message, site } }
 *
 * HTTP (mutual TLS, TLS 1.3, client certificate required)
 * ------------------------------------------------------
 *   POST /decision  { op: 'read', key }                          -> { found, value? }
 *                   { op: 'cas', key, expectPresent, expect?, next }
 *                                                                -> { applied, valuePresent, value?, attempts }
 *   GET  /state                                                  -> { site, rows, comparisons }
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import https from 'node:https';

const RAW = process.env.DECISION_SITE_CONFIG;
if (!RAW) {
  process.stderr.write('[decision-site] DECISION_SITE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/** Key -> the JSON text of the value the site decided. Text, because a journal is text. */
const rows = new Map();
/** Comparisons this process has answered, so a suite can assert contention rather than infer it. */
let compared = 0;
/** Comparisons this process has answered, so a suite can assert contention rather than infer it. */

if (cfg.journal !== undefined && existsSync(cfg.journal)) {
  for (const line of readFileSync(cfg.journal, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const record = JSON.parse(line);
    rows.set(record.key, JSON.stringify(record.next));
  }
}

/**
 * A structural spelling of a value, with object keys in a fixed order.
 *
 * A comparison that depended on key order would refuse a proposal that is equal to what the
 * log holds, for no reason but the order two processes serialised it. That is a retry with
 * extra steps in the best case and an exhausted attempt budget in the worst.
 */
const stable = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const entries = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`);
  return `{${entries.join(',')}}`;
};

const journal = (key, next) => {
  if (cfg.journal === undefined) return;
  mkdirSync(dirname(cfg.journal), { recursive: true });
  appendFileSync(cfg.journal, `${JSON.stringify({ key, next })}\n`);
};

/**
 * The one atomic step, and the whole product claim of this process.
 *
 * `expectPresent: false` means "the log holds nothing for this key". Comparing it against
 * `null` would refuse the first decision on a key — the one a budget makes — which is the
 * defect with a smaller blast radius and the same shape.
 */
function compareAndSet(request) {
  compared += 1;
  const held = rows.has(request.key);
  const matches = request.expectPresent
    ? held && stable(JSON.parse(rows.get(request.key))) === stable(request.expect)
    : !held;
  if (!matches) {
    return held
      ? { applied: false, valuePresent: true, value: JSON.parse(rows.get(request.key)), attempts: 1 }
      : { applied: false, valuePresent: false, attempts: 1 };
  }
  const next = request.next;
  rows.set(request.key, JSON.stringify(next));
  journal(request.key, next);
  return { applied: true, valuePresent: true, value: next, attempts: 1 };
}

const body = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text === '' ? {} : JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });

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
      if (url.pathname === '/decision' && req.method === 'POST') {
        const request = await body(req);
        if (request.op === 'read') {
          const held = rows.has(request.key);
          answer(res, 200, held ? { found: true, value: JSON.parse(rows.get(request.key)) } : { found: false });
          return;
        }
        if (request.op === 'cas') {
          answer(res, 200, compareAndSet(request));
          return;
        }
        answer(res, 400, { error: `unknown decision op '${String(request.op)}'` });
        return;
      }
      if (url.pathname === '/state') {
        answer(res, 200, {
          site: cfg.site,
          rows: Object.fromEntries([...rows].map(([key, raw]) => [key, JSON.parse(raw)])),
          comparisons: compared,
        });
        return;
      }
      answer(res, 404, { error: 'not found' });
    } catch (error) {
      answer(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  },
);

server.on('error', (error) => send({ type: 'error', data: { message: error.message, site: cfg.site } }));

server.listen(cfg.port ?? 0, cfg.host ?? '127.0.0.1', () => {
  send({ type: 'ready', data: { port: server.address().port, site: cfg.site } });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') server.close(() => process.exit(0));
});
