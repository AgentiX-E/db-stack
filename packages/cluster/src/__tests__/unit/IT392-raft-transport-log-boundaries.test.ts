/**
 * IT-392 — the transport's log boundaries and the waits that carry no log.
 *
 * Every survivor left in `RaftTcpTransport.ts` after IT-331 was a string or a
 * guard whose only observable effect was whether a line was written. Those are
 * still contract: the operator-facing sentence, the peer id and reason it names,
 * and the branch that stays silent when nothing moved. This suite captures the
 * pino logger and the console warnings and pins each one, plus the two waits
 * that must settle without a pool or with a refused dial.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const poolInstances: any[] = [];
  const poolCtor = vi.fn((_opts: any) => {
    const inst: any = {
      tryGetConnection: vi.fn(() => null),
      getConnection: vi.fn(async () => ({ write: vi.fn(async () => {}), close: vi.fn() })),
      onIncoming: vi.fn(async () => null),
      addNode: vi.fn(),
      removeNode: vi.fn(),
      dropPeer: vi.fn(),
      setPeerBlocked: vi.fn(),
      stop: vi.fn(async () => {}),
      getCircuitBreakerMetrics: vi.fn(() => []),
      connectedPeers: [],
      onConnectionCreated: null,
    };
    poolInstances.push(inst);
    return inst;
  });
  const createServer = vi.fn((_opts: any) => {
    const server: any = {
      on: vi.fn(),
      once: vi.fn((_event: string, cb: () => void) => cb()),
      listen: vi.fn((_port: number, _host: string, cb: () => void) => cb()),
      address: vi.fn(() => ({ port: 9001 })),
      close: vi.fn((cb?: () => void) => cb?.()),
    };
    return server;
  });
  const logs: { level: string; args: unknown[] }[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) => {
      logs.push({ level, args });
    };
  return { poolInstances, poolCtor, createServer, logs, record };
});

vi.mock('node:tls', () => ({
  default: { createServer: mocks.createServer },
}));

vi.mock('../../consensus/transport/ConnectionPool', () => ({
  ConnectionPool: mocks.poolCtor,
}));

vi.mock('pino', () => ({
  default: () => ({
    info: mocks.record('info'),
    warn: mocks.record('warn'),
    error: mocks.record('error'),
    debug: mocks.record('debug'),
    trace: mocks.record('trace'),
    fatal: mocks.record('fatal'),
  }),
}));

import { RaftTcpTransport } from '../../consensus/transport/RaftTcpTransport';

function validConfig(): any {
  return {
    node: { id: 1, host: '127.0.0.1', port: 9001 },
    peers: [
      { id: 2, host: '127.0.0.1', port: 9002 },
      { id: 3, host: '127.0.0.1', port: 9003 },
    ],
    tls: {
      cert: '-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----',
      key: '-----BEGIN KEY-----\nMOCK\n-----END KEY-----',
      ca: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----',
    },
  };
}

function priv(t: RaftTcpTransport): any {
  return t as any;
}

function freshPool(): any {
  return mocks.poolInstances[mocks.poolInstances.length - 1];
}

function tick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function socketFor(cn: string) {
  return {
    authorized: true,
    destroyed: false,
    remoteAddress: '127.0.0.1',
    remotePort: 41200,
    on: vi.fn(),
    destroy() {
      this.destroyed = true;
    },
    getPeerCertificate: () => ({ subject: { CN: cn } }),
  };
}

function clearLogs(): void {
  mocks.logs.length = 0;
}

beforeEach(() => {
  mocks.poolInstances.length = 0;
  mocks.poolCtor.mockClear();
  mocks.createServer.mockClear();
  clearLogs();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('IT-392 — Raft transport log boundaries', () => {
  it('logs an unregister only for a known peer and never for self', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    clearLogs();

    t.unregister(1);
    expect(mocks.logs).toEqual([]);

    t.unregister(2);
    expect(mocks.logs).toEqual([{ level: 'info', args: ['[RaftTcpTransport] Unregistered peer 2'] }]);

    clearLogs();
    t.unregister(2);
    expect(mocks.logs).toEqual([]);
    await t.stop();
  });

  it('logs a partition reconciliation only when a peer moved, naming every id in order', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    clearLogs();

    // Nothing blocked and nothing was blocked before: silent.
    expect(t.applyFilter()).toEqual({ dropped: [], rearmed: [] });
    expect(mocks.logs).toEqual([]);

    t.filter.block(2, 'drill-a');
    t.filter.block(3, 'drill-b');
    expect(t.applyFilter()).toEqual({ dropped: [2, 3], rearmed: [] });
    expect(mocks.logs).toEqual([
      {
        level: 'info',
        args: ['[RaftTcpTransport] Partition filter applied: dropped [2,3], rearmed []'],
      },
    ]);

    clearLogs();
    t.filter.unblock(2);
    t.filter.unblock(3);
    expect(t.applyFilter()).toEqual({ dropped: [], rearmed: [2, 3] });
    expect(mocks.logs).toEqual([
      {
        level: 'info',
        args: ['[RaftTcpTransport] Partition filter applied: dropped [], rearmed [2,3]'],
      },
    ]);

    clearLogs();
    t.filter.block(2, 'drill-a');
    t.applyFilter();
    clearLogs();
    t.filter.unblock(2);
    t.filter.block(3, 'drill-b');
    expect(t.applyFilter()).toEqual({ dropped: [3], rearmed: [2] });
    expect(mocks.logs).toEqual([
      {
        level: 'info',
        args: ['[RaftTcpTransport] Partition filter applied: dropped [3], rearmed [2]'],
      },
    ]);
    await t.stop();
  });

  it('warns when a health-check reconnect fails, naming the peer and error', async () => {
    vi.useFakeTimers();
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const boom = new Error('dial refused');
    vi.spyOn(priv(t), '_initiateConnection').mockRejectedValue(boom);

    await vi.advanceTimersByTimeAsync(500);

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(1, '[RaftTcpTransport] Health check reconnect failed for peer', 2, ':', boom);
    expect(warn).toHaveBeenNthCalledWith(2, '[RaftTcpTransport] Health check reconnect failed for peer', 3, ':', boom);
    await t.stop();
  });

  it('settles waitForConnections without a pool and warns for each refused peer with a pool', async () => {
    const unstarted = new RaftTcpTransport(validConfig());
    await expect(unstarted.waitForConnections()).resolves.toBeUndefined();

    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const pool = freshPool();
    const refused = new Error('handshake refused');
    pool.getConnection.mockImplementation(async (peerId: number) => {
      if (peerId === 2) throw refused;
      return { write: vi.fn(async () => {}), close: vi.fn() };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(t.waitForConnections()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[RaftTcpTransport] Wait for connection failed for peer', 2, ':', refused);
    await t.stop();
  });

  it('warns with the dropped count, peer, reason and head bytes', () => {
    const t = new RaftTcpTransport(validConfig());
    const dropped: unknown[] = [];
    t.on('frames-dropped', (event: any) => dropped.push(event));
    const frame = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04, 0xff]);

    priv(t)._dropFrames(7, [frame], 'buffer-full');

    expect(mocks.logs).toEqual([
      {
        level: 'warn',
        args: ['[RaftTcpTransport] Dropped 1 frame(s) for peer 7 (buffer-full, head=deadbeef01020304)'],
      },
    ]);
    expect(dropped).toEqual([{ peerId: 7, count: 1, reason: 'buffer-full', head: 'deadbeef01020304' }]);
  });

  it('warns with the frame index, batch size, attempt and error when a flush fails', async () => {
    const t = new RaftTcpTransport(validConfig());
    const first = Buffer.from('first');
    const second = Buffer.from('second');
    const third = Buffer.from('third');
    const conn = {
      write: vi.fn((frame: Buffer) => (frame === third ? Promise.reject(new Error('disk full')) : Promise.resolve())),
      close: vi.fn(),
    };

    void priv(t)._writeBatch(2, [first, second, third], conn);
    await tick(20);

    expect(mocks.logs).toEqual([
      {
        level: 'warn',
        args: ['[RaftTcpTransport] Flush to peer 2 failed at frame 2/3 (attempt 1/3): Error: disk full'],
      },
    ]);
  });

  it('warns and still sends the uncompressed frame when compression fails', async () => {
    const t = new RaftTcpTransport(validConfig());
    const failure = new Error('zlib burst');
    vi.spyOn(priv(t)._compressor, 'compress').mockRejectedValue(failure);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const writeFrame = vi.spyOn(priv(t), '_writeFrame').mockImplementation(() => {});
    const payload = Buffer.from('payload');

    await priv(t)._compressAndWrite(2, payload, false, true);

    expect(warn).toHaveBeenCalledWith('[RaftTcpTransport] Compression failed, sending uncompressed:', failure);
    expect(writeFrame).toHaveBeenCalledWith(2, payload, false);
  });

  it('logs an onIncoming rejection with its message and destroys the socket', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const pool = freshPool();
    pool.onIncoming.mockRejectedValue(new Error('pool closed'));
    const socket = socketFor('raft-node-2');

    priv(t)._handleIncoming(socket);
    await tick(10);

    expect(mocks.logs).toEqual([{ level: 'error', args: ['[RaftTcpTransport] onIncoming error: pool closed'] }]);
    expect(socket.destroyed).toBe(true);
    await t.stop();
  });
});
