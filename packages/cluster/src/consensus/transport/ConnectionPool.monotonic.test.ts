/**
 * ConnectionPool — monotonic idle-timeout regression.
 *
 * `_checkHealth` decides to close an idle TLS socket with
 * `now - Math.max(lastRx, lastTx) > IDLE_TIMEOUT`, while the stamps came from
 * `Date.now()`. A wall-clock step backwards makes that duration negative, so a
 * dead peer keeps its socket and no reconnect is ever armed. The decision and
 * its stamps must live in one clamped clock domain.
 *
 * The source below is injected through `ConnectionPoolConfig.clock`; no host
 * clock or timer is moved. The injected source starts one minute ahead of the
 * host clock so that a raw `Date.now()` decision read would see a negative age
 * — the exact defect being guarded against.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type tls from 'node:tls';

import { ConnectionPool, type ConnectionPoolConfig } from './ConnectionPool';
import { createMonotonicClock, type MonotonicClock } from '../helpers/MonotonicClock';

const PEER_ID = 2;
/** Mirrors `IDLE_TIMEOUT` in ConnectionPool.ts. */
const IDLE_TIMEOUT_MS = 30_000;
/** Mirrors `DNS_CACHE_TTL_MS` in ConnectionPool.ts. */
const DNS_CACHE_TTL_MS = 300_000;
const T0 = Date.now() + 60_000;

// The `node:dns` ESM namespace is non-configurable, so replace the module
// instead of spying on one export. The spy count below is the real assertion:
// a fresh lookup must happen once the cached entry has expired.
const dnsLookupMock = vi.fn();
vi.mock('node:dns', () => ({
  default: {
    promises: {
      lookup: (...args: unknown[]) => dnsLookupMock(...args),
    },
  },
  promises: {
    lookup: (...args: unknown[]) => dnsLookupMock(...args),
  },
}));

/** A real EventEmitter with just the TLSSocket surface the pool touches. */
function stubSocket(): tls.TLSSocket {
  const socket = new EventEmitter() as any;
  socket.getPeerCertificate = () => ({
    subject: { CN: `raft-node-${PEER_ID}` },
    subjectaltname: `DNS:raft-node-${PEER_ID}`,
    valid_from: '2020-01-01T00:00:00Z',
    valid_to: '2030-01-01T00:00:00Z',
    ext_key_usage: ['serverAuth'],
  });
  socket.write = (_data: Buffer, cb?: (err?: Error | null) => void) => {
    if (cb) setImmediate(() => cb(null));
    return true;
  };
  socket.end = () => {};
  socket.destroy = () => {};
  return socket;
}

function makeConfig(clock?: MonotonicClock): ConnectionPoolConfig {
  return {
    nodeId: 1,
    peers: [{ id: PEER_ID, host: 'raft-node-2.local', port: 5002 }],
    tls: { cert: Buffer.from('cert'), key: Buffer.from('key'), ca: Buffer.from('ca') },
    clock,
  };
}

async function connectedPool(clock?: MonotonicClock) {
  const pool = new ConnectionPool(makeConfig(clock));
  const socket = stubSocket();
  const conn = await pool.onIncoming(PEER_ID, socket);
  if (!conn) throw new Error('stub socket failed peer certificate validation');
  return { pool, socket, conn };
}

describe('ConnectionPool — idle timeout under a backwards clock', () => {
  let t: number;
  let clock: MonotonicClock;
  let pool: ConnectionPool | null = null;

  beforeEach(() => {
    t = T0;
    clock = createMonotonicClock(() => t);
  });

  afterEach(async () => {
    if (pool) await pool.stop();
    pool = null;
  });

  it('closes an idle connection after the source steps backwards', async () => {
    const started = await connectedPool(clock);
    pool = started.pool;
    const { socket, conn } = started;
    const idleSpy = vi.fn();
    conn.on('idle-timeout', idleSpy);

    // Real activity stamps both marks in the clamped domain.
    socket.emit('data', Buffer.from('rx'));
    await conn.write(Buffer.from('tx'));

    // Observe a time past the threshold through the clamped source so the
    // watermark remembers the crossing before the host clock steps back.
    t = T0 + IDLE_TIMEOUT_MS + 1_000;
    expect(clock.now()).toBe(t);

    // Backward wall-clock step, below the original anchor.
    t = T0 - 10_000;
    expect(clock.now()).toBe(T0 + IDLE_TIMEOUT_MS + 1_000);

    // The real health decision must still see the pinned age.
    (conn as any)._checkHealth();
    expect(idleSpy).toHaveBeenCalledTimes(1);
    expect(conn.connected).toBe(false);
    expect(conn.destroyed).toBe(true);

    // Both marks were stamped by the injected clock, not the host clock.
    expect(conn.lastRx).toBe(T0);
    expect(conn.lastTx).toBe(T0);
  });

  it('guard: closes on idle without any backward step', async () => {
    const started = await connectedPool();
    pool = started.pool;
    const { conn } = started;
    const idleSpy = vi.fn();
    conn.on('idle-timeout', idleSpy);

    // Forty seconds of ordinary idle time; the clock never steps backwards.
    const stale = Date.now() - 40_000;
    conn.lastRx = stale;
    conn.lastTx = stale;
    (conn as any)._checkHealth();

    expect(idleSpy).toHaveBeenCalledTimes(1);
    expect(conn.connected).toBe(false);
  });
});

describe('ConnectionPool — DNS cache TTL under a backwards clock', () => {
  const HOST = 'raft-node-2.local';
  let t: number;
  let clock: MonotonicClock;
  let pool: ConnectionPool | null = null;

  beforeEach(() => {
    dnsLookupMock.mockReset();
    dnsLookupMock.mockImplementation(async () => ({ address: '10.0.0.2' }));
    t = T0;
    clock = createMonotonicClock(() => t);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (pool) await pool.stop();
    pool = null;
  });

  it('re-resolves an expired entry after the raw clock steps backwards', async () => {
    pool = new ConnectionPool(makeConfig(clock));

    // First resolution populates the cache through the injected clock domain.
    expect(await (pool as any)._resolveHost(HOST)).toBe('10.0.0.2');
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);

    // The clamped source crosses the TTL; the wall clock then steps far back.
    t += DNS_CACHE_TTL_MS + 1;
    expect(clock.now()).toBe(t);
    vi.spyOn(Date, 'now').mockReturnValue(T0 - 600_000);

    // The TTL decision must follow the clamped source, not the raw clock:
    // the cached address is stale, so a second lookup is mandatory.
    expect(await (pool as any)._resolveHost(HOST)).toBe('10.0.0.2');
    expect(dnsLookupMock).toHaveBeenCalledTimes(2);
  });
});
