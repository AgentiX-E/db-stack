/**
 * ConnectionPool — PEM CRL dial enforcement and live TLS material rotation.
 *
 * Uses a real TLS 1.3 server and real sockets (no mocks): the pool dials a
 * generated peer certificate, then rotates its CRL and observes the existing
 * socket close and the next dial fail with the revoked server certificate until
 * the material is rotated back.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { ConnectionPool, type ConnectionPoolConfig } from '../../consensus/transport/ConnectionPool';
import { TlsConfigurationError } from '../../consensus/transport/TlsConfig';
import { generateClusterCerts, generateTestCrl, type TestClusterCerts } from '../../testing/test-certs';

let certs: TestClusterCerts;
let server: tls.Server;
let serverPort: number;
let revokeServerCrl: string;
const pools: ConnectionPool[] = [];

async function startTlsServer(): Promise<void> {
  const identity = certs.nodes[0]!;
  server = tls.createServer({
    cert: identity.cert,
    key: identity.key,
    ca: certs.caPem,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  serverPort = (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  certs = generateClusterCerts(2);
  revokeServerCrl = generateTestCrl(certs.caPem, certs.caKeyPem, [certs.nodes[0]!.serialNumber]);
  await startTlsServer();
});

afterEach(async () => {
  for (const pool of pools.splice(0)) {
    await pool.stop().catch(() => undefined);
  }
});

afterAll(async () => {
  if (server?.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function makePool(tlsConfig: ConnectionPoolConfig['tls']): ConnectionPool {
  const identity = certs.nodes[1]!;
  const pool = new ConnectionPool({
    nodeId: 2,
    peers: [{ id: 1, host: '127.0.0.1', port: serverPort }],
    tls: tlsConfig,
    connectTimeoutMs: 2000,
    initialRetryMs: 20,
    maxRetryMs: 50,
    maxRetries: 100,
  });
  pools.push(pool);
  return pool;
}

describe('ConnectionPool — CRL and TLS rotation', () => {
  it('rejects a malformed CRL at construction and accepts a valid one', () => {
    const identity = certs.nodes[1]!;
    let caught: unknown;
    try {
      makePool({ cert: identity.cert, key: identity.key, ca: certs.caPem, crl: 'not a crl' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TlsConfigurationError);
    expect((caught as TlsConfigurationError).code).toBe('ERR_INVALID_CRL');

    expect(() =>
      makePool({ cert: identity.cert, key: identity.key, ca: certs.caPem, crl: revokeServerCrl }),
    ).not.toThrow();
  });

  it('enforces a CRL on the peer server certificate and rotates material live', async () => {
    const identity = certs.nodes[1]!;
    const pool = makePool({ cert: identity.cert, key: identity.key, ca: certs.caPem });

    const first = await pool.getConnection(1);
    expect(first.connected).toBe(true);
    const closed = new Promise<void>((resolve) => first.once('close', () => resolve()));

    // Rotate to a Buffer bundle whose CRL revokes the server certificate. The old
    // socket is negotiated with the previous material and must be closed; the
    // next dial fails at the TLS handshake.
    pool.reloadTls({
      cert: Buffer.from(identity.cert),
      key: Buffer.from(identity.key),
      ca: Buffer.from(certs.caPem),
      crl: Buffer.from(revokeServerCrl),
    });
    await closed;
    expect(first.connected).toBe(false);
    await expect(pool.getConnection(1)).rejects.toThrow(/revoked|CERT_REVOKED/i);

    // A refused rotation keeps the last-known-good material and its sockets.
    expect(() => pool.reloadTls({ cert: identity.cert, key: identity.key, ca: certs.caPem, crl: 'garbage' })).toThrow(
      TlsConfigurationError,
    );

    // Rotating back to an unrevoked bundle lets the pool dial again.
    pool.reloadTls({ cert: identity.cert, key: identity.key, ca: certs.caPem });
    const second = await pool.getConnection(1);
    expect(second.connected).toBe(true);

    await pool.stop();
    expect(() => pool.reloadTls({ cert: identity.cert, key: identity.key, ca: certs.caPem })).toThrow(
      'ConnectionPool is stopped',
    );
  }, 30_000);
});
