/**
 * IT-172 — CompressionConfig.algorithm is documented but ignored by the transport.
 *
 * Contract (interfaces/types.ts:232): `algorithm: 'zstd' | 'none'`. The
 * authoritative semantic (RocksDB kNoCompression / Kafka uncompressed /
 * ClickHouse CODEC(NONE)) is that 'none' bypasses compression entirely; a
 * caller that sets 'none' must never see a ZSTC-framed frame on the wire.
 *
 * RaftTcpTransport read only `enabled`/`threshold`/`level`, so configuring
 * `algorithm: 'none'` still compressed every frame above the threshold.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const poolInstances: any[] = [];
  const poolCtor = vi.fn(() => {
    const inst: any = {
      tryGetConnection: vi.fn(),
      getConnection: vi.fn(),
      onIncoming: vi.fn(),
      addNode: vi.fn(),
      removeNode: vi.fn(),
      dropPeer: vi.fn(),
      setPeerBlocked: vi.fn(),
      stop: vi.fn(),
      getCircuitBreakerMetrics: vi.fn(() => []),
      onConnectionCreated: null,
    };
    poolInstances.push(inst);
    return inst;
  });
  const servers: any[] = [];
  const createServer = vi.fn((_opts: any) => {
    const handlers: Record<string, (...a: any[]) => void> = {};
    const server: any = {
      on: vi.fn((ev: string, cb: (...a: any[]) => void) => {
        handlers[ev] = cb;
      }),
      once: vi.fn(),
      listen: vi.fn((_p: number, _h: string, cb: () => void) => cb()),
      address: vi.fn(() => ({ port: 9001 })),
      close: vi.fn((cb?: () => void) => cb?.()),
      handlers,
    };
    servers.push(server);
    return server;
  });
  return { poolCtor, poolInstances, createServer, servers };
});

vi.mock('node:tls', () => ({ default: { createServer: mocks.createServer } }));
vi.mock('../../consensus/transport/ConnectionPool', () => ({ ConnectionPool: mocks.poolCtor }));

import { RaftTcpTransport } from '../../consensus/transport/RaftTcpTransport';

const ZSTC = Buffer.from([0x5a, 0x53, 0x54, 0x43]);

function config(algorithm: 'zstd' | 'none' | undefined, enabled = true): any {
  return {
    node: { id: 1, host: '127.0.0.1', port: 9001 },
    peers: [{ id: 2, host: '127.0.0.1', port: 9002 }],
    tls: {
      cert: '-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----',
      key: '-----BEGIN KEY-----\nMOCK\n-----END KEY-----',
      ca: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----',
    },
    compression: { enabled, algorithm, threshold: 1, level: 3 },
  };
}

async function wireBytes(t: any): Promise<Buffer> {
  await t.start();
  const pool = mocks.poolInstances[mocks.poolInstances.length - 1];
  const conn = { write: vi.fn(async () => {}) };
  pool.tryGetConnection.mockReturnValue(conn);
  // A frame is [4-byte length header][payload]. _sendFrame strips the header
  // and re-adds it after compression, so feed a large-enough payload.
  const payload = Buffer.from('x'.repeat(64));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  t._sendFrame(2, Buffer.concat([header, payload]), false);
  // Compression is async (@mongodb-js/zstd): wait until the frame actually
  // reaches the connection rather than assuming a single microtask is enough.
  await vi.waitFor(() => expect(conn.write).toHaveBeenCalled(), { timeout: 2000 });
  const written = (conn.write.mock.calls as any[][])[0]?.[0] as Buffer;
  await t.stop();
  return written;
}

describe('IT-172: CompressionConfig.algorithm is honored', () => {
  beforeEach(() => {
    mocks.poolInstances.length = 0;
    mocks.servers.length = 0;
  });
  afterEach(() => vi.restoreAllMocks());

  it("'none' sends the payload uncompressed (no ZSTC magic)", async () => {
    const written = await wireBytes(new RaftTcpTransport(config('none')) as any);
    expect(written).toBeDefined();
    const body = written.subarray(4);
    expect(body.subarray(0, 4).equals(ZSTC)).toBe(false);
  });

  it("'zstd' sends a ZSTC-framed payload above the threshold", async () => {
    const written = await wireBytes(new RaftTcpTransport(config('zstd')) as any);
    expect(written).toBeDefined();
    const body = written.subarray(4);
    expect(body.subarray(0, 4).equals(ZSTC)).toBe(true);
  });

  it('omitted algorithm keeps zstd as the backward-compatible default', async () => {
    const written = await wireBytes(new RaftTcpTransport(config(undefined)) as any);
    expect(written).toBeDefined();
    const body = written.subarray(4);
    expect(body.subarray(0, 4).equals(ZSTC)).toBe(true);
  });
});
