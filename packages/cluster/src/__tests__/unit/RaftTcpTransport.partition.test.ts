/**
 * RaftTcpTransport — the partition seam at the send path.
 *
 * `PeerFilter` decides; the pool refuses the two ways a link is created. What is
 * left is the write path: a frame for a cut peer must never reach a socket, a
 * queue, or a compressor. These cases pin that, and the reconciliation that closes
 * sockets already open and re-arms dials already refused — the two halves that
 * `PeerFilter` alone cannot reach.
 *
 *   AC-PT1: a frame for a blocked peer is not written, buffered or compressed, and
 *           is counted separately from a delivery failure
 *   AC-PT2: lifting the block lets the next frame through
 *   AC-PT3: applyFilter closes a newly cut peer's socket exactly once
 *   AC-PT4: applyFilter re-arms the dial for a peer whose cut was lifted
 *   AC-PT5: getStatus publishes the blocked set and the filtered count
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

function validConfig(): any {
  return {
    node: { id: 1, host: '127.0.0.1', port: 9001 },
    peers: [
      { id: 2, host: '127.0.0.1', port: 9002 },
      { id: 3, host: '127.0.0.1', port: 9003 },
    ],
    tls: { cert: 'CERT', key: 'KEY', ca: 'CA' },
  };
}

function priv(t: RaftTcpTransport): any {
  return t as any;
}

function message(to: number, payload = 'x'): any {
  return {
    msgType: 1,
    from: '1',
    to: String(to),
    term: '1',
    entries: [{ index: '1', term: '1', entryType: 0, data: payload }],
  };
}

beforeEach(() => {
  mocks.poolInstances.length = 0;
  mocks.poolCtor.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function startedTransport(): Promise<RaftTcpTransport> {
  const transport = new RaftTcpTransport(validConfig());
  await transport.start();
  return transport;
}

describe('RaftTcpTransport partition seam', () => {
  it('drops a frame for a cut peer without writing, buffering or counting it as a delivery failure', async () => {
    const transport = await startedTransport();
    const conn = { write: vi.fn(async () => {}), close: vi.fn() };
    priv(transport).pool.tryGetConnection.mockReturnValue(conn);
    transport.filter.block(2, 'partition-1');

    await transport.send(1, [message(2), message(3)]);

    // Peer 2's frame never reached the socket; peer 3's did.
    expect(conn.write).toHaveBeenCalledTimes(1);
    expect(priv(transport).getStatus()).toMatchObject({
      filteredFrames: 1,
      droppedFrames: 0,
      blockedPeers: [2],
    });
    expect(priv(transport)._pendingMessages.get(2)).toBeUndefined();
  });

  it('lets the next frame through once the cut is lifted', async () => {
    const transport = await startedTransport();
    const conn = { write: vi.fn(async () => {}), close: vi.fn() };
    priv(transport).pool.tryGetConnection.mockReturnValue(conn);

    transport.filter.block(2, 'partition-1');
    await transport.send(1, [message(2)]);
    expect(conn.write).not.toHaveBeenCalled();

    transport.filter.unblock(2);
    await transport.send(1, [message(2)]);
    expect(conn.write).toHaveBeenCalledTimes(1);
  });

  it('closes a newly cut peer’s socket once, and not again on a repeat apply', async () => {
    const transport = await startedTransport();
    const pool = priv(transport).pool;
    transport.filter.block(2, 'partition-1');
    transport.filter.block(3, 'partition-1');

    const first = transport.applyFilter();
    const second = transport.applyFilter();

    expect(first.dropped).toEqual([2, 3]);
    expect(second.dropped).toEqual([]);
    expect(pool.dropPeer).toHaveBeenCalledTimes(2);
    expect(pool.dropPeer).toHaveBeenCalledWith(2);
  });

  it('re-arms the dial of a peer whose cut was lifted', async () => {
    const transport = await startedTransport();
    const pool = priv(transport).pool;
    transport.filter.block(2, 'partition-1');
    transport.applyFilter();
    pool.addNode.mockClear();

    transport.filter.unblock(2);
    const result = transport.applyFilter();

    expect(result.rearmed).toEqual([2]);
    // The dial is re-armed through the same path a membership change uses, so a
    // lifted partition cannot behave differently from a peer that joined.
    expect(pool.addNode).toHaveBeenCalledWith({ id: 2, host: '127.0.0.1', port: 9002 });
  });

  it('does not re-arm a peer it can no longer name', async () => {
    const transport = await startedTransport();
    transport.filter.block(2, 'partition-1');
    transport.applyFilter();
    transport.unregister(2);

    transport.filter.unblock(2);
    const result = transport.applyFilter();

    expect(result.rearmed).toEqual([]);
  });
});
