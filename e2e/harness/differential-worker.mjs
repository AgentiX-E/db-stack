/**
 * Differential worker — an independent process that replays a corpus over a
 * real TLS 1.3 connection and reports its own state digest.
 *
 * Two of these are started with the same corpus but different process ids and
 * disjoint ports; neither shares memory with the other or with the parent. The
 * parent compares the digests. A third worker can be started with an injected
 * defect (mutate one value) to prove the comparison actually detects divergence
 * — a differential that always agrees is worth nothing.
 *
 * Wire format: newline-delimited JSON over TLS with mutual certificate check.
 *   parent  -> worker : { id, corpus: Operation[] }
 *   worker  -> parent : { id, digest, applied }
 *
 * IPC contract
 * ------------
 *   parent -> worker : { cmd: 'run', id, corpus, mutate? } | { cmd: 'stop' }
 *   worker -> parent : { type: 'ready', data: { port, protocol } }
 *                      { type: 'result', data: { id, digest, applied } }
 *                      { type: 'error', data: { message } }
 */

import tls from 'node:tls';
import { createHash } from 'node:crypto';

const RAW = process.env.DIFFERENTIAL_WORKER_CONFIG;
if (!RAW) {
  process.stderr.write('[differential-worker] DIFFERENTIAL_WORKER_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

function send(message) {
  process.send?.(message);
}

/** Replay the corpus exactly as the pure harness does, independently. */
function replay(corpus, mutate) {
  // A `Map` rather than an object: the keys come from the corpus, which is the
  // thing under test, and a key named `__proto__` on a plain object would reach
  // the prototype instead of the state. The digest is the same either way —
  // keys sorted, values length-prefixed — so independence is kept without
  // handing the corpus an interpreter-level write primitive.
  const state = new Map();
  for (const op of corpus) {
    if (op.kind === 'put') state.set(op.key, op.value);
    else if (op.kind === 'delete') state.delete(op.key);
  }
  if (mutate) {
    const first = state.keys().next();
    if (!first.done) state.set(first.value, `${state.get(first.value)}-mutant`);
  }
  const hash = createHash('sha256');
  for (const key of [...state.keys()].sort()) {
    const value = state.get(key);
    hash.update(`${key.length}:${key}${value.length}:${value}`);
  }
  return { digest: hash.digest('hex'), applied: corpus.length };
}

const server = tls.createServer(
  {
    cert: cfg.cert.cert,
    key: cfg.cert.key,
    ca: cfg.cert.ca,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
  },
  (socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim().length === 0) {
          newline = buffer.indexOf('\n');
          continue;
        }
        try {
          const request = JSON.parse(line);
          const { digest, applied } = replay(request.corpus, request.mutate === true);
          socket.write(`${JSON.stringify({ id: request.id, digest, applied })}\n`);
        } catch (err) {
          socket.write(`${JSON.stringify({ id: 'error', error: err.message })}\n`);
        }
        newline = buffer.indexOf('\n');
      }
    });
  },
);

server.listen(cfg.port, cfg.host ?? '127.0.0.1', () => {
  send({ type: 'ready', data: { port: cfg.port, protocol: 'TLSv1.3' } });
});

server.on('error', (err) => send({ type: 'error', data: { message: err.message } }));

process.on('message', (msg) => {
  // `close` without an exit is a process that never leaves: the IPC channel keeps
  // the loop alive, so the harness has to SIGKILL it five seconds later — and a
  // SIGKILLed child writes no V8 coverage dump, which is how this program stayed
  // invisible to `harness/coverage.ts` for as long as the report existed.
  if (msg && msg.cmd === 'stop') {
    server.close();
    setTimeout(() => process.exit(0), 50);
  }
});
