/**
 * E2E — the resource's own seam: frames it cannot read, clients it cannot trust.
 *
 * The fencing cases ask whether a stale primary can still write. This suite asks the
 * question one layer down: what does the resource do with a request that is not a
 * request — a frame that is not JSON, a token that is not a position, a certificate the
 * CA never signed, a file whose last line was torn off by a kill? Every one of those is
 * a way for a write to be *acknowledged* without being *refused*, and each is answered
 * here by the same object that answers the fencing cases: a real TLS 1.3 server with
 * mutual certificate verification, a real file on disk, and the published guard.
 *
 * Acceptance criteria covered:
 *   AC-F22-9   a frame the resource cannot parse is answered and never applied, and the
 *              connection it arrived on still serves the next request
 *   AC-F22-10  a token the guard cannot read is refused as malformed, not as stale, and
 *              nothing reaches the file
 *   AC-F22-11  a client the CA does not vouch for never reaches the application, and the
 *              store keeps serving the ones it does
 *   AC-F22-12  recovery trusts only records it can parse: a torn tail and an unreadable
 *              token are skipped, and the highest position survives them
 *
 * AC-F22-9..11 are the distinction between "refused" and "accepted by accident": a store
 * that answered `protocol-error` but wrote anyway would pass a case that only read the
 * reply, so every case here reads the file itself.
 */

import tls from 'node:tls';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type ChildNode, makeCertificates, makeTempDir, removeTempDir, spawnFencedStore } from '../harness/support';

/** Identity 1 is the writer, identity 2 is the store; `servername` names the store. */
const STORE_IDENTITY = 2;

interface StoreState {
  accepted: number;
  refused: number;
  protocol: string | null;
  highest: string | null;
  recovered: string | null;
  records: Array<{ token: string; key: string; value: string }>;
}

interface StoreReply {
  id: number | null;
  admitted: boolean;
  reason?: string;
  detail?: string;
  highest: string | null;
}

let certs: ReturnType<typeof makeCertificates>;
let baseDir: string;
let store: ChildNode;
let storePort = 0;
let dataFile = '';

/** The reply to the next line the store writes, parsed. */
function nextLine(socket: tls.TLSSocket, timeoutMs = 10_000): Promise<StoreReply> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const done = (error?: Error, reply?: StoreReply): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      if (error) reject(error);
      else resolve(reply as StoreReply);
    };
    const timer = setTimeout(() => done(new Error('the store wrote no reply line')), timeoutMs);
    const onData = (chunk: string): void => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      try {
        done(undefined, JSON.parse(line) as StoreReply);
      } catch (error) {
        done(error as Error);
      }
    };
    socket.setEncoding('utf8');
    socket.on('data', onData);
  });
}

/** A mutual-TLS 1.3 connection to the store, complete once the handshake verified it. */
async function connect(options: { rogue?: boolean } = {}): Promise<tls.TLSSocket> {
  const identity = options.rogue === true ? certs.rogue : certs.nodes[0]!;
  const socket = tls.connect({
    host: '127.0.0.1',
    port: storePort,
    servername: `raft-node-${STORE_IDENTITY}`,
    cert: identity.cert,
    key: identity.key,
    ca: certs.caPem,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
  });
  // The rogue case is a handshake that must fail, so its rejection is the caller's
  // result rather than an unhandled error on a socket nobody is reading.
  socket.on('error', () => {});
  await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
  return socket;
}

/** One NDJSON request, and the reply to it. */
async function send(socket: tls.TLSSocket, request: unknown): Promise<StoreReply> {
  const reply = nextLine(socket);
  socket.write(`${typeof request === 'string' ? request : JSON.stringify(request)}\n`);
  return reply;
}

async function state(): Promise<StoreState> {
  return store.request<StoreState>('state', {}, 'state');
}

/** What the resource's file actually holds — read from disk, not reported by anyone. */
function fileLines(): string[] {
  return readFileSync(dataFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

async function startStore(): Promise<void> {
  store = spawnFencedStore(
    { port: storePort, dataFile, cert: certs.nodes[STORE_IDENTITY - 1]!, requireToken: true },
    'fenced-store',
  );
  const ready = await store.waitForType('ready', 30_000);
  storePort = (ready.data as { port: number }).port;
}

beforeAll(async () => {
  certs = makeCertificates(STORE_IDENTITY + 1); // +1: the rogue identity
  baseDir = makeTempDir('fenced-store-protocol');
  dataFile = join(baseDir, 'store.jsonl');
  storePort = 0;
  await startStore();
}, 120_000);

afterAll(async () => {
  if (store && !store.exited) await store.terminate();
  removeTempDir(baseDir);
});

describe('The fenced store refuses what it cannot read', () => {
  it('AC-F22-9: answers an unparseable frame, applies nothing, and keeps the connection', async () => {
    const socket = await connect();
    try {
      // A frame that is not JSON at all. The `id` cannot be echoed — there was none to
      // read — so the reply names the failure instead of pretending to be about a request.
      const refused = await send(socket, '{ this is not json');
      expect(refused.id).toBeNull();
      expect(refused.admitted).toBe(false);
      expect(refused.reason).toBe('protocol-error');
      expect(refused.detail ?? '').toMatch(/JSON/i);

      // The same connection is still usable: a bad frame is not a broken stream, and a
      // client that retried on a fresh socket would hide the difference.
      const applied = await send(socket, { id: 1, token: '1/1', key: 'ledger/1', value: 'v1' });
      expect(applied.admitted).toBe(true);
      expect(applied.highest).toBe('1/1');

      // A blank line is framing, not a request: it is skipped without a reply, so the
      // next thing read here is the answer to the request that follows it.
      const afterBlank = send(socket, { id: 2, token: '1/1', key: 'ledger/2', value: 'v2' });
      socket.write('\n   \n');
      expect((await afterBlank).admitted).toBe(true);

      // An IPC message with no command is ignored rather than dispatched, and the store
      // is still there to say so.
      store.send({ notACommand: true });
      expect((await state()).accepted).toBe(2);
    } finally {
      socket.end();
    }

    expect(fileLines()).toHaveLength(2);
    expect(fileLines()[0]).toBe('{"token":"1/1","key":"ledger/1","value":"v1"}');
  }, 60_000);

  it('AC-F22-10: a token that is not a position is malformed, not stale, and is not written', async () => {
    const socket = await connect();
    try {
      const before = await state();

      const refused = await send(socket, { id: 3, token: 'not-a-position', key: 'ledger/1', value: 'v3' });
      expect(refused.admitted).toBe(false);
      // The distinction matters to an operator: `stale-token` says "a newer primary
      // exists", `malformed-token` says "this caller is speaking another protocol".
      expect(refused.reason).toBe('malformed-token');
      expect(refused.detail ?? '').toMatch(/not-a-position/);
      // No position is reported, because none was judged: the request never reached the
      // guard. A reply that named one would suggest a comparison that did not happen.
      expect(refused.highest).toBeUndefined();

      const after = await state();
      expect(after.refused).toBe(before.refused + 1);
      expect(after.accepted).toBe(before.accepted);
      // The guard's own memory is untouched by the refusal.
      expect(after.highest).toBe(before.highest);
      expect(after.highest).toBe('1/1');
    } finally {
      socket.end();
    }

    // The file is the ground truth: a refusal that still appended would be the failure
    // this whole case exists to rule out.
    expect(fileLines().map((line) => (JSON.parse(line) as { value: string }).value)).not.toContain('v3');
  }, 60_000);

  it('AC-F22-11: a client the CA never signed never reaches the application', async () => {
    const before = await state();

    const rogue = tls.connect({
      host: '127.0.0.1',
      port: storePort,
      servername: `raft-node-${STORE_IDENTITY}`,
      cert: certs.rogue.cert,
      key: certs.rogue.key,
      ca: certs.caPem,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
    });
    const settled = await new Promise<{ rejected: boolean; error?: string }>((resolve) => {
      rogue.on('error', (error: NodeJS.ErrnoException) => resolve({ rejected: true, error: error.code }));
      rogue.on('close', () => resolve({ rejected: true, error: 'closed-by-server' }));
      rogue.once('secureConnect', () => rogue.write('{"id":99,"token":"9/9","key":"ledger/9","value":"rogue"}\n'));
      setTimeout(() => resolve({ rejected: false }), 5_000).unref?.();
    });

    // The server side of the same fact: the resource reports the client it refused, over
    // IPC, which is the only way the operator learns an unauthorised peer tried.
    const reported = await store.waitForType('rejected-client', 10_000);
    expect((reported.data as { message: string }).message.length).toBeGreaterThan(0);
    expect(settled.rejected).toBe(true);

    const after = await state();
    expect(after.accepted).toBe(before.accepted);
    expect(after.refused).toBe(before.refused);
    expect(fileLines().map((line) => (JSON.parse(line) as { key: string }).key)).not.toContain('ledger/9');

    // A rejection at the transport is not a broken resource: the next authorised client
    // is served, and a retry of the highest position is admitted.
    const socket = await connect();
    try {
      expect((await send(socket, { id: 4, token: '1/1', key: 'ledger/2', value: 'v2' })).admitted).toBe(true);
      expect((await state()).protocol).toBe('TLSv1.3');
    } finally {
      socket.end();
    }
  }, 60_000);
});

describe('A client that vanishes mid-reply', () => {
  it('AC-F22-13: reports the socket failure and keeps serving the next client', async () => {
    const socket = await connect();
    // A burst in one TCP segment, then the client is gone before all the replies are
    // written: the next write lands on a socket whose peer no longer exists (`EPIPE`).
    const burst = Array.from({ length: 200 }, (_, index) =>
      JSON.stringify({ id: 100 + index, token: '5/1', key: `ledger/burst-${index}`, value: 'burst' }),
    ).join('\n');
    socket.write(`${burst}\n`);
    socket.destroy();

    const reported = await store.waitForType('error', 10_000);
    expect((reported.data as { message: string }).message).toMatch(/^socket: /);

    // The resource survived the error event: a fresh mTLS client is served.
    const next = await connect();
    try {
      const admitted = await send(next, { id: 1000, token: '6/1', key: 'ledger/after-error', value: 'ok' });
      expect(admitted.admitted).toBe(true);
      expect(admitted.highest).toBe('6/1');
      expect((await state()).protocol).toBe('TLSv1.3');
    } finally {
      next.end();
    }
  }, 60_000);
});

describe('The fenced store recovers the position, not the file', () => {
  it('AC-F22-12: a torn tail and an unreadable token are skipped, and the position survives', async () => {
    // What a kill mid-append leaves: a complete record, a record cut in half, and a
    // record whose token was never a position. None of the broken ones may lower the
    // guard — a store that started from the last *parseable* line would be right here
    // and wrong when the tear lands after the newest token.
    writeFileSync(
      dataFile,
      [
        '{"token":"3/7","key":"ledger/1","value":"v1"}',
        '{"token":"4/2","key":"ledger/2","value":"tor',
        '{"token":"not-a-token","key":"ledger/3","value":"v3"}',
        '',
      ].join('\n'),
    );

    await store.terminate();
    await startStore();

    const socket = await connect();
    try {
      // Below the recovered position: refused. This is the assertion that proves the
      // recovery read past the two unreadable lines to the complete one.
      const stale = await send(socket, { id: 5, token: '3/6', key: 'ledger/1', value: 'behind' });
      expect(stale.admitted).toBe(false);
      expect(stale.reason).toBe('stale-token');
      expect(stale.highest).toBe('3/7');

      // At the recovered position: admitted, because a retry from the current primary is
      // not a usurper.
      const retry = await send(socket, { id: 6, token: '3/7', key: 'ledger/1', value: 'current' });
      expect(retry.admitted).toBe(true);

      // Above it: admitted, and the file now records the newest position.
      const newer = await send(socket, { id: 7, token: '4/1', key: 'ledger/1', value: 'newer' });
      expect(newer.admitted).toBe(true);
      expect(newer.highest).toBe('4/1');
    } finally {
      socket.end();
    }

    const values = fileLines().flatMap((line) => {
      try {
        return [(JSON.parse(line) as { value: string }).value];
      } catch {
        return [];
      }
    });
    // `v1` and `v3` were already in the file this store started on — `v3`'s token is
    // unreadable, but the record itself is the file's, not one this store admitted. What
    // the run adds is exactly the two admissions: `behind` never reached the file.
    expect(values).toEqual(['v1', 'v3', 'current', 'newer']);
  }, 120_000);
});
