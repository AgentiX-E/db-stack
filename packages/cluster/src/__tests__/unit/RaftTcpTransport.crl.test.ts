/**
 * RaftTcpTransport — PEM CRL enforcement and hot TLS rotation over real TLS 1.3 sockets.
 *
 * No mocks: every case opens real mutual-TLS sockets against a listening
 * RaftTcpTransport and uses dynamically generated CA, leaf certificates and
 * signed CRLs from the testing helpers.
 *
 * Acceptance criteria:
 *   - a malformed CRL is refused eagerly by the constructor with a named error
 *   - a revoked client certificate is rejected during the TLS handshake
 *   - a non-revoked client signed by the same CA still connects
 *   - reloadTls swaps the secure context in place, closes old-material sockets,
 *     and re-dials peers with the new material
 *   - a refused reload leaves the previous (last known good) material serving
 */

import { afterEach, describe, expect, it } from 'vitest';
import tls from 'node:tls';
import {
  RaftTcpTransport,
  buildRaftSecureContextOptions,
  type RaftTcpTransportConfig,
} from '../../consensus/transport/RaftTcpTransport';
import { TlsConfigurationError } from '../../consensus/transport/TlsConfig';
import {
  generateClusterCerts,
  generateTestCrl,
  issueClusterCert,
  type CertBundle,
  type TestClusterCerts,
} from '../../testing/test-certs';
import { getFreePort } from '../../testing/test-utils';

const started: RaftTcpTransport[] = [];

afterEach(async () => {
  for (const transport of started.splice(0)) {
    await transport.stop().catch(() => undefined);
  }
});

function configFor(
  id: number,
  port: number,
  certs: TestClusterCerts,
  peers: RaftTcpTransportConfig['peers'] = [],
  extraTls: { crl?: string | Buffer } = {},
): RaftTcpTransportConfig {
  const identity = certs.nodes[id - 1]!;
  return {
    node: { id, host: '127.0.0.1', port },
    peers,
    tls: { cert: identity.cert, key: identity.key, ca: certs.caPem, ...extraTls },
    connectTimeoutMs: 2000,
    initialRetryMs: 50,
    maxRetryMs: 500,
  };
}

function startTransport(config: RaftTcpTransportConfig): RaftTcpTransport {
  const transport = new RaftTcpTransport(config);
  started.push(transport);
  return transport;
}

async function waitFor(check: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function openClient(port: number, identity: CertBundle, ca: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: '127.0.0.1',
        port,
        servername: 'raft-node-1',
        cert: identity.cert,
        key: identity.key,
        ca,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3',
      },
      () => resolve(socket),
    );
    socket.once('error', reject);
  });
}

function probeHandshake(options: tls.ConnectionOptions): Promise<{
  connected: boolean;
  cipher?: string;
  socket?: tls.TLSSocket;
}> {
  return new Promise((resolve) => {
    const socket = tls.connect(options);
    let settled = false;
    const finish = (connected: boolean): void => {
      if (settled) return;
      settled = true;
      const cipher = socket.getCipher()?.name;
      if (connected) resolve({ connected: true, cipher, socket });
      else {
        socket.destroy();
        resolve({ connected: false });
      }
    };
    socket.once('secureConnect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    setTimeout(() => finish(false), 3000).unref?.();
  });
}

function probeRejected(port: number, identity: CertBundle, ca: string): Promise<boolean> {
  return new Promise((resolve) => {
    let socket: tls.TLSSocket | null = null;
    let settled = false;
    const done = (rejected: boolean): void => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resolve(rejected);
    };
    socket = tls.connect(
      {
        host: '127.0.0.1',
        port,
        servername: 'raft-node-1',
        cert: identity.cert,
        key: identity.key,
        ca,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3',
      },
      () => {
        socket!.write('probe');
        setTimeout(() => done(false), 400).unref?.();
      },
    );
    socket.on('error', () => done(true));
    socket.on('close', () => done(true));
    setTimeout(() => done(false), 3000).unref?.();
  });
}

function closedWithin(socket: tls.TLSSocket, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve(true);
    const timer = setTimeout(() => resolve(false), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

describe('RaftTcpTransport — CRL and TLS rotation', () => {
  it('refuses a malformed CRL eagerly while constructing the transport', () => {
    const certs = generateClusterCerts(1);
    for (const bad of ['not-a-crl', '', Buffer.alloc(0)]) {
      let caught: unknown;
      try {
        new RaftTcpTransport(configFor(1, 0, certs, [], { crl: bad }));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TlsConfigurationError);
      const error = caught as TlsConfigurationError;
      expect(error.name).toBe('TlsConfigurationError');
      expect(error.code).toBe('ERR_INVALID_CRL');
    }
  }, 30_000);

  it('rejects revoked clients, accepts non-revoked ones, and swaps the CRL in place', async () => {
    const certs = generateClusterCerts(3);
    const node2 = certs.nodes[1]!;
    const node3 = certs.nodes[2]!;
    const revokeNode2 = generateTestCrl(certs.caPem, certs.caKeyPem, [node2.serialNumber]);
    const revokeNode3 = generateTestCrl(certs.caPem, certs.caKeyPem, [node3.serialNumber]);

    const transport = startTransport(configFor(1, 0, certs, [], { crl: revokeNode2 }));
    await transport.start();
    const port = transport.getBoundPort();
    expect(port).toBeGreaterThan(0);

    // Node 2's serial is listed in the CRL: its handshake dies.
    await expect(probeRejected(port, node2, certs.caPem)).resolves.toBe(true);

    // Node 3 is signed by the same CA and not listed: it connects and registers.
    const live = await openClient(port, node3, certs.caPem);
    expect(live.authorized).toBe(true);
    await waitFor(() => transport.getConnectedPeers().includes(3), 8000, 'node 3 to register');

    // A malformed rotation is refused and leaves the last-known-good material serving.
    let refused: unknown;
    try {
      transport.reloadTls({
        cert: certs.nodes[0]!.cert,
        key: certs.nodes[0]!.key,
        ca: certs.caPem,
        crl: 'garbage',
      });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(TlsConfigurationError);
    expect((refused as TlsConfigurationError).code).toBe('ERR_INVALID_CRL');
    expect(live.destroyed).toBe(false);
    expect(await probeRejected(port, node2, certs.caPem)).toBe(true);

    // Rotate to a CRL listing node 3 instead: the old socket is closed, the
    // listener keeps its port, node 3 is refused and node 2 is unblocked.
    transport.reloadTls({
      cert: certs.nodes[0]!.cert,
      key: certs.nodes[0]!.key,
      ca: certs.caPem,
      crl: revokeNode3,
    });
    expect(transport.getBoundPort()).toBe(port);
    expect(await closedWithin(live, 3000)).toBe(true);
    await expect(probeRejected(port, node3, certs.caPem)).resolves.toBe(true);
    const unblocked = await openClient(port, node2, certs.caPem);
    expect(unblocked.authorized).toBe(true);
    unblocked.destroy();

    // Dropping the CRL from the bundle restores the pre-CRL behaviour.
    transport.reloadTls({ cert: certs.nodes[0]!.cert, key: certs.nodes[0]!.key, ca: certs.caPem });
    const acceptedNode3 = await openClient(port, node3, certs.caPem);
    expect(acceptedNode3.authorized).toBe(true);
    acceptedNode3.destroy();
  }, 60_000);

  it('updates material before start so the first listener uses the rotated CRL', async () => {
    const certs = generateClusterCerts(3);
    const node2 = certs.nodes[1]!;
    const node3 = certs.nodes[2]!;
    const revokeNode2 = generateTestCrl(certs.caPem, certs.caKeyPem, [node2.serialNumber]);
    const revokeNode3 = generateTestCrl(certs.caPem, certs.caKeyPem, [node3.serialNumber]);

    const transport = startTransport(configFor(1, 0, certs, [], { crl: revokeNode2 }));
    const before = transport.getStatus();
    expect(before.started).toBe(false);

    transport.reloadTls({
      cert: certs.nodes[0]!.cert,
      key: certs.nodes[0]!.key,
      ca: certs.caPem,
      crl: revokeNode3,
    });
    await transport.start();
    const port = transport.getBoundPort();

    await expect(probeRejected(port, node3, certs.caPem)).resolves.toBe(true);
    const accepted = await openClient(port, node2, certs.caPem);
    expect(accepted.authorized).toBe(true);
    accepted.destroy();
  }, 60_000);

  it('re-dials peers with rotated material while keeping the listener stable', async () => {
    const certs = generateClusterCerts(2);
    const port1 = await getFreePort();
    const port2 = await getFreePort();

    const a = startTransport(configFor(1, port1, certs, [{ id: 2, host: '127.0.0.1', port: port2 }]));
    const b = startTransport(configFor(2, port2, certs, [{ id: 1, host: '127.0.0.1', port: port1 }]));
    await a.start();
    await b.start();
    await waitFor(
      () => a.getConnectedPeers().includes(2) && b.getConnectedPeers().includes(1),
      10_000,
      'the initial peer connection',
    );

    const rotated = issueClusterCert(certs.caPem, certs.caKeyPem, 'raft-node-1');
    a.reloadTls({ cert: rotated.cert, key: rotated.key, ca: certs.caPem });
    expect(a.getBoundPort()).toBe(port1);
    await waitFor(
      () => a.getConnectedPeers().includes(2) && b.getConnectedPeers().includes(1),
      10_000,
      'peers to reconnect after rotation',
    );
  }, 60_000);

  it('builds one secure-context policy for the first listener and every rotation', () => {
    const certs = generateClusterCerts(2);
    const identity = certs.nodes[0]!;
    const base = { cert: identity.cert, key: identity.key, ca: certs.caPem };

    const withoutCrl = buildRaftSecureContextOptions(base);
    expect(withoutCrl).toStrictEqual({
      cert: identity.cert,
      key: identity.key,
      ca: certs.caPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ciphers: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:ECDHE-RSA-AES256-GCM-SHA384',
      ecdhCurve: 'prime256v1:secp384r1',
    });
    expect(Object.hasOwn(withoutCrl, 'crl')).toBe(false);

    const crl = generateTestCrl(certs.caPem, certs.caKeyPem, [certs.nodes[1]!.serialNumber]);
    const withCrl = buildRaftSecureContextOptions({ ...base, crl });
    expect(withCrl.crl).toBe(crl);
    expect(buildRaftSecureContextOptions({ ...base, crl: Buffer.from(crl, 'utf8') }).crl).toBeInstanceOf(Buffer);
  }, 30_000);

  it('enforces the TLS 1.3 floor and cipher policy on the listener after rotation', async () => {
    const certs = generateClusterCerts(2);
    const transport = startTransport(configFor(1, 0, certs));
    await transport.start();
    const port = transport.getBoundPort();
    transport.reloadTls({ cert: certs.nodes[0]!.cert, key: certs.nodes[0]!.key, ca: certs.caPem });

    // A TLS 1.2-only client has no shared protocol with the rotated secure context.
    const oldTls = await probeHandshake({
      host: '127.0.0.1',
      port,
      servername: 'raft-node-1',
      cert: certs.nodes[1]!.cert,
      key: certs.nodes[1]!.key,
      ca: certs.caPem,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384',
    });
    expect(oldTls.connected).toBe(false);

    // TLS_AES_128_GCM_SHA256 is deliberately absent from the pinned cipher list.
    const excludedCipher = await probeHandshake({
      host: '127.0.0.1',
      port,
      servername: 'raft-node-1',
      cert: certs.nodes[1]!.cert,
      key: certs.nodes[1]!.key,
      ca: certs.caPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ciphers: 'TLS_AES_128_GCM_SHA256',
    });
    expect(excludedCipher.connected).toBe(false);

    // A pinned suite still negotiates over TLS 1.3 and authorizes the peer.
    const allowedCipher = await probeHandshake({
      host: '127.0.0.1',
      port,
      servername: 'raft-node-1',
      cert: certs.nodes[1]!.cert,
      key: certs.nodes[1]!.key,
      ca: certs.caPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ciphers: 'TLS_AES_256_GCM_SHA384',
    });
    expect(allowedCipher.connected).toBe(true);
    expect(allowedCipher.cipher).toBe('TLS_AES_256_GCM_SHA384');
    allowedCipher.socket?.destroy();
  }, 60_000);

  it('adopts the rotated peer-verification options for incoming connections', async () => {
    const certs = generateClusterCerts(1);
    const transport = startTransport(configFor(1, 0, certs));
    await transport.start();
    const port = transport.getBoundPort();

    transport.reloadTls({
      cert: certs.nodes[0]!.cert,
      key: certs.nodes[0]!.key,
      ca: certs.caPem,
      verify: { allowedCNPrefixes: ['rotated-node-'], allowedSANPrefixes: ['rotated-node-'] },
    });

    const rotatedClient = issueClusterCert(certs.caPem, certs.caKeyPem, 'rotated-node-7');
    const socket = await openClient(port, rotatedClient, certs.caPem);
    expect(socket.authorized).toBe(true);
    await waitFor(() => transport.getConnectedPeers().includes(7), 8000, 'the rotated CN prefix to be accepted');
    socket.destroy();
  }, 60_000);

  it('re-dials a known peer from the rotation itself, without waiting for a health tick', async () => {
    const certs = generateClusterCerts(2);
    const port1 = await getFreePort();
    const port2 = await getFreePort();

    // Only A knows B as a peer; B never dials out, so the connection after
    // rotation can only come from the rotation path itself.
    const a = startTransport(configFor(1, port1, certs, [{ id: 2, host: '127.0.0.1', port: port2 }]));
    const b = startTransport(configFor(2, port2, certs, []));
    await a.start();
    await b.start();
    await waitFor(() => a.getConnectedPeers().includes(2), 10_000, 'the initial peer connection');

    const rotated = issueClusterCert(certs.caPem, certs.caKeyPem, 'raft-node-1');
    a.reloadTls({ cert: rotated.cert, key: rotated.key, ca: certs.caPem });
    expect(a.getConnectedPeers()).not.toContain(2);

    await waitFor(() => a.getConnectedPeers().includes(2), 400, 'the direct re-dial after rotation');
  }, 60_000);
});
