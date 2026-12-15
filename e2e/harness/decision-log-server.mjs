/**
 * One ordered log, over mutual TLS, for the budget suites.
 *
 * `IDecisionLog` is a port, and the suites that measure it need an implementation that is
 * **not in the caller's process** — that is the whole point of the port. The cluster and
 * federation adapters live in their own packages; this process is the smallest thing that
 * can still say "this decision, and not that one" across a wire, so the store's `decide`
 * is exercised the way a deployment would exercise it: read here, compare there, retry.
 *
 * The ordering is Node's event loop: a request handler runs to completion without an
 * `await` between the read and the write, so two requests cannot interleave inside the
 * comparison. That is a real guarantee for one process, and it is exactly the guarantee
 * the port demands of any implementation — atomicity with respect to every other caller.
 *
 * IPC contract
 * ------------
 *   parent -> child : { cmd: 'stop' }
 *   child -> parent : { type: 'ready', data: { port } }
 *                     { type: 'error', data: { message } }
 *
 * HTTP (mutual TLS, TLS 1.3, client certificate required)
 * ------------------------------------------------------
 *   POST /read   { key }                       -> { value }
 *   POST /cas    { key, expect, next }         -> { applied, value, attempts }
 *   POST /barrier { count }                    -> { armed }
 *   GET  /state                                -> { rows: { key: value }, comparisons }
 */

import https from 'node:https';

const RAW = process.env.DECISION_LOG_CONFIG;
if (!RAW) {
  process.stderr.write('[decision-log] DECISION_LOG_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/** The ordered state. Values are JSON text, because a log that matters is not in memory. */
const rows = new Map();
/** Every comparison, so a suite can assert contention rather than infer it. */
const comparisons = [];
/**
 * A read gate a suite can arm so contention is a fact rather than a race: while armed,
 * `/read` answers wait until `count` of them have arrived, each carrying the value it
 * saw when it arrived. Nothing has written yet because every caller is still waiting for
 * its read, so all of them compare against the same value and the retries are certain.
 */
let readGate = { count: 0, waiting: [] };

const read = (key) => (rows.has(key) ? JSON.parse(rows.get(key)) : undefined);

/** One spelling for "no value", whichever side of the wire it came from. */
const canonical = (value) => (value === undefined ? 'null' : JSON.stringify(value));

/**
 * The one atomic step.
 *
 * Deliberately synchronous from `rows.get` to `rows.set`: an `await` anywhere between them
 * would let a second request compare against a value the first has already replaced, which
 * is the defect the port exists to prevent.
 */
function compareAndSet(key, expect, next) {
  const held = read(key);
  comparisons.push({ key, expect: held === undefined ? null : held, next });
  // A missing key is `undefined` here and `null` on the wire, and `JSON.stringify` of the
  // two is not the same string: comparing them raw refused the *first* decision on a key,
  // which is the one a budget makes.
  if (canonical(held) !== canonical(expect)) {
    return { applied: false, value: held === undefined ? null : held, attempts: 1 };
  }
  rows.set(key, JSON.stringify(next));
  return { applied: true, value: next, attempts: 1 };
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
      if (url.pathname === '/read' && req.method === 'POST') {
        const { key } = await body(req);
        const value = read(key);
        const payload = { value: value === undefined ? null : value };
        if (readGate.count > 0) {
          readGate.waiting.push({ res, payload });
          if (readGate.waiting.length === readGate.count) {
            const flushed = readGate.waiting;
            readGate = { count: 0, waiting: [] };
            for (const entry of flushed) answer(entry.res, 200, entry.payload);
          }
          return;
        }
        answer(res, 200, payload);
        return;
      }
      if (url.pathname === '/barrier' && req.method === 'POST') {
        const { count } = await body(req);
        readGate = { count, waiting: [] };
        answer(res, 200, { armed: count });
        return;
      }
      if (url.pathname === '/cas' && req.method === 'POST') {
        const { key, expect, next } = await body(req);
        answer(res, 200, compareAndSet(key, expect, next));
        return;
      }
      if (url.pathname === '/state') {
        answer(res, 200, {
          rows: Object.fromEntries([...rows].map(([key, raw]) => [key, JSON.parse(raw)])),
          comparisons: comparisons.length,
        });
        return;
      }
      answer(res, 404, { error: 'not found' });
    } catch (error) {
      answer(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  },
);

server.on('error', (error) => send({ type: 'error', data: { message: error.message } }));

server.listen(cfg.port ?? 0, cfg.host ?? '127.0.0.1', () => {
  send({ type: 'ready', data: { port: server.address().port } });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') server.close(() => process.exit(0));
});
