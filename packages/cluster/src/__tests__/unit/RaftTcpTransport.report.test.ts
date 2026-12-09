/**
 * RaftTcpTransport — the report a reconciliation returns, and the two guards around
 * the pool.
 *
 * The partition seam suite asserts what `applyFilter()` does to sockets. What it did
 * not assert is what it *reports*, and the report is the public half: a caller reads
 * `{ dropped, rearmed }` to tell a no-op call from a cut. Three of the mutants in
 * that method survived for exactly that reason — the effects were pinned and the
 * answer was not.
 *
 *   AC-RP1: a repeat apply reports nothing moved, and drops no socket twice
 *   AC-RP2: waitForConnections dials every peer, and a refusal is not an exception
 *   AC-RP3: waitForConnections with no peers touches no socket
 *   AC-RP4: the pool reads the filter live rather than a copy of it
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const poolInstances: any[] = [];
  const poolCtor = vi.fn((_opts: any) => {
    const inst = {
      tryGetConnection: vi.fn(() => null),
      getConnection: vi.fn(async () => ({ write: vi.fn(async () => {}) })),
      onIncoming: vi.fn(async () => null),
      addNode: vi.fn(),
      removeNode: vi.fn(),
      dropPeer: vi.fn(),
      setPeerBlocked: vi.fn(),
      stop: vi.fn(async () => {}),
      getCircuitBreakerMetrics: vi.fn(() => []),
      connectedPeers: [],
      onConnectionCreated: null as null | ((peerId: number, conn: any) => void),
    };
    poolInstances.push(inst);
    return inst;
  });

  const tlsState = {
    createServer: vi.fn(() => {
      const server: any = {
        on: vi.fn(),
        once: vi.fn((_ev: string, cb: () => void) => cb()),
        listen: vi.fn((_port: number, _host: string, cb: () => void) => cb()),
        address: vi.fn(() => ({ port: 9001 })),
        close: vi.fn((cb?: () => void) => cb?.()),
      };
      return server;
    }),
  };

  return { poolCtor, poolInstances, tlsState };
});

vi.mock('node:tls', () => ({
  default: { createServer: mocks.tlsState.createServer },
}));

vi.mock('../../consensus/transport/ConnectionPool', () => ({
  ConnectionPool: mocks.poolCtor,
}));

import { RaftTcpTransport } from '../../consensus/transport/RaftTcpTransport';

function validConfig(peers?: Array<{ id: number; host: string; port: number }>): any {
  return {
    node: { id: 1, host: '127.0.0.1', port: 9001 },
    peers: peers ?? [
      { id: 2, host: '127.0.0.1', port: 9002 },
      { id: 3, host: '127.0.0.1', port: 9003 },
    ],
    tls: { cert: 'CERT', key: 'KEY', ca: 'CA' },
  };
}

function priv(t: RaftTcpTransport): any {
  return t as any;
}

beforeEach(() => {
  mocks.poolInstances.length = 0;
  mocks.poolCtor.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RaftTcpTransport — what a reconciliation reports', () => {
  it('AC-RP1: a repeat apply reports nothing moved, and drops no socket twice', async () => {
    const transport = new RaftTcpTransport(validConfig());
    await transport.start();
    const pool = priv(transport).pool;

    transport.filter.block(2, 'partition-1');
    expect(transport.applyFilter()).toEqual({ dropped: [2], rearmed: [] });
    expect(transport.applyFilter()).toEqual({ dropped: [], rearmed: [] });
    expect(pool.dropPeer).toHaveBeenCalledTimes(1);
  });

  it('AC-RP1b: a peer that is still cut is not re-armed', async () => {
    // The two loops read the same set in opposite directions, and a predicate that
    // is right in one is not right in the other: this one asks whether the peer is
    // in the new blocked set, and answering `no` re-registers every cut peer while
    // the cut is still in force.
    const transport = new RaftTcpTransport(validConfig());
    await transport.start();
    const pool = priv(transport).pool;

    transport.filter.block(2, 'partition-1');
    transport.applyFilter();
    expect(pool.addNode).not.toHaveBeenCalled();
    expect(transport.applyFilter().rearmed).toEqual([]);
    expect(pool.addNode).not.toHaveBeenCalled();
  });

  it('AC-RP2: waitForConnections dials every peer, and a refusal is not an exception', async () => {
    const transport = new RaftTcpTransport(validConfig());
    await transport.start();
    const pool = priv(transport).pool;
    // `start()` dials every peer itself, so the calls it made are not this case's.
    expect(pool.getConnection.mock.calls.map((call: any[]) => call[0])).toEqual([2, 3]);
    pool.getConnection.mockClear();
    pool.getConnection.mockImplementation(async (peerId: number) => {
      if (peerId === 2) throw new Error('ECONNREFUSED');
      return { write: vi.fn(async () => {}) };
    });

    await expect(transport.waitForConnections()).resolves.toBeUndefined();

    expect(pool.getConnection.mock.calls.map((call: any[]) => call[0])).toEqual([2, 3]);
  });

  it('AC-RP3: waitForConnections with no peers touches no socket', async () => {
    const transport = new RaftTcpTransport(validConfig([]));
    await transport.start();
    const pool = priv(transport).pool;

    await transport.waitForConnections();

    expect(pool.getConnection).not.toHaveBeenCalled();
  });

  it('AC-RP4: the pool reads the filter live rather than a copy of it', async () => {
    // `setPeerBlocked` takes a predicate, not a set: the pool asks on every dial and
    // every handshake, which is what makes a partition injected between two ticks
    // take effect on the next one. A predicate that answers a constant is a copy of
    // the filter taken once, and the socket is created anyway.
    const transport = new RaftTcpTransport(validConfig());
    await transport.start();
    const pool = priv(transport).pool;

    const predicate = pool.setPeerBlocked.mock.calls[0]?.[0];
    expect(typeof predicate).toBe('function');

    expect(predicate(2)).toBe(false);
    transport.filter.block(2, 'partition-1');
    expect(predicate(2)).toBe(true);
    transport.filter.unblock(2);
    expect(predicate(2)).toBe(false);
  });
});
