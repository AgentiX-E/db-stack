/**
 * One datacenter's extension host — a real process with its own store and its own view.
 *
 * S13 asks a question that only two processes can answer: two datacenters write one key
 * without seeing each other, and the deployment has to end with **one** agreed value
 * plus a record of the write that lost. A single process cannot produce that shape,
 * because a single process has one cell and one clock.
 *
 * Two decisions are worth stating, because both are ways to make the test easier than
 * the claim:
 *
 *   1. **The volume is shared, and the link is a pull.** Each process opens the same
 *      directory — the model of a volume both datacenters replicate onto — and reads it
 *      only when `hydrate()` runs. `FileStoreBackend.watch` is deliberately not exposed:
 *      a live feed delivers the peer's write within the debounce window, which is
 *      realistic for a connected pair and useless for a test that has to observe the
 *      disagreement first. The claim under test is the stamp ordering and the conflict
 *      log, not the debounce timer.
 *   2. **The clock is fixed per datacenter.** `stampClock(dc, () => wall)` makes the
 *      total order deterministic across processes: `dc-a` at 1000 and `dc-b` at 2000
 *      always order the same way, so the winner is a property of the code rather than
 *      of which rename reached the directory last.
 *
 * The two rows this process keeps are different on purpose:
 *
 *   the **local cell** is what the extension reads until anti-entropy runs — a
 *   datacenter that has not heard from the other one;
 *   the **volume** is what the pair shares — whichever row was written there last.
 *
 * IPC contract
 * ------------
 *   parent -> dc : { cmd: 'stop' }
 *   dc -> parent : { type: 'ready', data: { port, dc, scope, warnings, keys } }
 *                  { type: 'error', data: { message } }
 *
 * HTTP (mutual TLS, TLS 1.3, client certificate required)
 * ------------------------------------------------------
 *   /claim?key=&value=   write one row through the extension, flush it, report the
 *                        local cell as of now (not the volume, and not the peer)
 *   /settle?key=         one anti-entropy round: hydrate, flush the repair, hydrate
 *   /state               what this datacenter holds, what it resolved, what it warned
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

const RAW = process.env.EXTENSION_DC_CONFIG;
if (!RAW) {
  process.stderr.write('[extension-datacenter] EXTENSION_DC_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/**
 * A backend that can be read and written but not followed.
 *
 * `watch` is optional on `IStoreBackend`, and a datacenter link that polls is a real
 * shape rather than a degraded one — replication between sites is usually a batch, not
 * a subscription. Omitting it is what keeps the partition window observable: with a
 * feed, the peer's write arrives before the test can ask either side what it believed.
 */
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

const backend = await FileStoreBackend.open({ directory: cfg.volume });
const store = new MirroredStore(sharedStore(), new PullOnly(backend), {
  clock: stampClock(cfg.dc, () => cfg.wall),
  writer: cfg.dc,
});
// The boot read is the datacenter's first sync: whatever the pair agreed on before this
// process existed is already in the volume.
await store.hydrate();

const entry = join(cfg.app, 'node_modules', '@acme', cfg.extension, 'index.js');
let host;
try {
  host = await startExtensionHost({
    host: { name: cfg.dc, version: '1.0.0' },
    extensions: [{ name: cfg.extension, entry }],
    store,
    // Same boot path as a cluster member: when the parent asked the host to state its
    // contract, the extension is judged from its manifest before `activate` runs.
    ...(cfg.contract ? { contract: cfg.contract } : {}),
    memberOf: { kind: 'federation', name: cfg.federation ?? 'orders' },
  });
} catch (error) {
  send({ type: 'error', data: { message: error instanceof Error ? error.message : String(error) } });
  process.exit(1);
}

const activation = host.started[0]?.activation;

/**
 * A conflict as JSON can carry it.
 *
 * A stamp's `wall` is a `bigint`, and `JSON.stringify` refuses one — the first version of
 * this handler threw `Do not know how to serialize a BigInt` and the suite read the empty
 * reply as "no conflicts", which is the worst possible failure mode for an assertion
 * about a conflict log. The wall is sent as a decimal string, which is also what the
 * envelope on disk holds.
 */
const stampOnWire = (stamp) =>
  stamp === undefined ? null : { wall: stamp.wall.toString(), logical: stamp.logical, by: stamp.by };

const conflictOnWire = (conflict) => ({
  key: conflict.key,
  resolution: conflict.resolution,
  local: { value: conflict.local.value, stamp: stampOnWire(conflict.local.stamp) },
  remote: { value: conflict.remote.value, stamp: stampOnWire(conflict.remote.stamp) },
});

const answer = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/**
 * One row as the store believes it, on the wire.
 *
 * `stamp` is `null` for a row that predates stamps: the store adopted it because there was
 * nothing to compare, and a transport that invented a stamp for it would be claiming an
 * order nobody performed.
 */
const rowOnWire = (row) => ({
  key: row.key,
  value: row.deleted ? null : row.value,
  stamp: stampOnWire(row.stamp),
  deleted: row.deleted,
});

/**
 * A row as this process receives it: the wire's `null` stamp is the store's `undefined`.
 *
 * `null` is not a stamp and must not become one. The store reads `undefined` as "written
 * before stamps existed", adopts it into an empty cell, and never forwards it; a transport
 * that turned `null` into `0n` would claim every such row was written at the epoch, which
 * loses to a tombstone from 1970 and to nothing else.
 */
const rowFromWire = (row) => ({
  key: row.key,
  value: row.deleted ? undefined : row.value,
  deleted: row.deleted,
  stamp: row.stamp === null ? undefined : rowStamp(BigInt(row.stamp.wall), row.stamp.logical, row.stamp.by),
});

/** Fetch a peer datacenter's belief over mutual TLS. */
const beliefOf = (port) =>
  new Promise((resolve, reject) => {
    const request = https.get(
      {
        host: '127.0.0.1',
        port,
        path: '/belief',
        ca: cfg.cert.ca,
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
  });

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
    const key = url.searchParams.get('key') ?? 'row:pool';

    switch (url.pathname) {
      case '/claim': {
        const value = url.searchParams.get('value') ?? cfg.dc;
        const local = activation.claim(key, value);
        // Flushed so the peer's next read finds it; the local cell is untouched, which
        // is the point — a row on the volume is not a row this datacenter has applied.
        await store.flush();
        answer(res, 200, {
          dc: cfg.dc,
          local,
          conflicts: store.conflicts.length,
          failures: store.failures.length,
        });
        return;
      }
      case '/settle': {
        // Two rounds, and the second flush is not decoration: the last read can queue a
        // repair write for a row this process still owns, and a settle that leaves a write
        // owed to the volume is a settle the peer will read before the repair exists.
        await store.hydrate();
        await store.flush();
        await store.hydrate();
        await store.flush();
        answer(res, 200, {
          dc: cfg.dc,
          value: store.get(key),
          conflicts: store.conflicts.map(conflictOnWire),
          dropped: store.conflictsDropped,
          failures: store.failures.map((failure) => ({ operation: failure.operation, key: failure.key })),
          pending: store.pendingWrites,
        });
        return;
      }
      case '/state':
        answer(res, 200, {
          dc: cfg.dc,
          writer: store.writer,
          scope: store.scope,
          warnings: host.warnings,
          keys: store.keys(),
          rows: Object.fromEntries(store.keys().map((name) => [name, store.get(name)])),
          conflicts: store.conflicts.map(conflictOnWire),
          dropped: store.conflictsDropped,
          failures: store.failures.length,
        });
        return;
      case '/belief':
        // What a transport should send: one row per key, with the stamp that decided it.
        // The alternative — reading the location — is `/location`, and the difference is the
        // point of S17.
        answer(res, 200, { dc: cfg.dc, rows: store.snapshot().map(rowOnWire) });
        return;
      case '/location': {
        // The records on the shared volume, as they stand: a row is written here before the
        // receiving store has decided about it, which is why a loser can be in this list
        // while no store believes it.
        const rows = await backend.load();
        answer(res, 200, {
          dc: cfg.dc,
          rows: Object.entries(rows).map(([key, raw]) => ({
            key,
            wall: typeof raw?.wall === 'string' ? raw.wall : null,
            logical: typeof raw?.logical === 'number' ? raw.logical : null,
            by: typeof raw?.by === 'string' ? raw.by : null,
            value: raw?.deleted === true ? null : (raw?.value ?? null),
            deleted: raw?.deleted === true,
          })),
        });
        return;
      }
      case '/forget': {
        const key = url.searchParams.get('key') ?? 'row:pool';
        const removed = store.delete(key);
        await store.flush();
        answer(res, 200, {
          dc: cfg.dc,
          removed,
          keys: store.keys(),
          failures: store.failures.length,
        });
        return;
      }
      case '/prune': {
        const wall = Number(url.searchParams.get('wall') ?? cfg.wall ?? 1_000);
        const pruned = await store.prune(rowStamp(BigInt(wall), 0, cfg.dc));
        answer(res, 200, { dc: cfg.dc, pruned, keys: store.keys() });
        return;
      }
      case '/poison': {
        const key = url.searchParams.get('key') ?? 'row:poison';
        store.set(key, 1n);
        await store.flush();
        answer(res, 200, { dc: cfg.dc, keys: store.keys(), failures: store.failures.length });
        return;
      }
      case '/replay': {
        // A writer that was behind, re-putting the row it still holds. It goes through a
        // real store with an earlier clock, so the record on the volume is well formed and
        // old — the shape a lagging datacenter produces, and the one a location-based
        // transport would pick up and re-send.
        const key = url.searchParams.get('key') ?? 'row:pool';
        const value = url.searchParams.get('value') ?? cfg.dc;
        const wall = Number(url.searchParams.get('wall') ?? '1000');
        const lagging = new MirroredStore(sharedStore(Symbol.for(`EXTENSION_DC_REPLAY.${cfg.dc}`)), backend, {
          clock: stampClock(cfg.dc, () => wall),
          writer: cfg.dc,
        });
        lagging.set(key, value);
        await lagging.flush();
        lagging.close();
        answer(res, 200, { dc: cfg.dc, key, value, wall });
        return;
      }
      case '/adopt': {
        // One anti-entropy round, and the answer says whether one was enough.
        //
        // Two sources are read, because a site has two: the peer's belief, which only the
        // peer can answer, and this site's own location, which can hold a row the site has
        // already superseded — `S17a` leaves exactly one there. `adopt` decides the peer's
        // rows by the same procedure `hydrate` uses and forwards the winners under the
        // sender's stamp; `hydrate` then finds the loser on the volume and repairs it.
        const from = Number(url.searchParams.get('from'));
        let peer;
        try {
          peer = await beliefOf(from);
        } catch (error) {
          // The refusal names the failure in fixed words rather than echoing the thrown
          // message: a response body carrying exception text is a disclosure surface.
          const refusal =
            error instanceof SyntaxError ? 'the peer did not answer with JSON' : 'the peer could not be reached';
          answer(res, 502, { dc: cfg.dc, error: refusal });
          return;
        }
        const conflictsBefore = store.conflicts.length;
        const adopted = store.adopt(peer.rows.map(rowFromWire));
        // Counted separately, because the two numbers answer two different questions:
        // a conflict during `adopt` says the peer sent a row this site already superseded
        // — the cost of pushing a belief that is behind. A conflict during `hydrate` says
        // the *volume* holds a row this site already superseded — the cost a site pays for
        // its own history, and the row read repair removes.
        const peerConflicts = store.conflicts.length - conflictsBefore;
        await store.hydrate();
        const repairConflicts = store.conflicts.length - conflictsBefore - peerConflicts;
        await store.flush();
        answer(res, 200, {
          dc: cfg.dc,
          from: peer.dc,
          adopted,
          skipped: peer.rows.length - adopted,
          belief: store.snapshot().map(rowOnWire),
          conflicts: store.conflicts.length,
          newConflicts: store.conflicts.length - conflictsBefore,
          peerConflicts,
          repairConflicts,
          pending: store.pendingWrites,
        });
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
      dc: cfg.dc,
      scope: store.scope,
      warnings: host.warnings,
      keys: store.keys(),
    },
  });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  }
});
