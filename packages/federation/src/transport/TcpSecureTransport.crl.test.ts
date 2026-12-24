/**
 * TcpSecureTransport — PEM CRL enforcement and live TLS rotation over real sockets.
 *
 * Every case uses dynamically generated CA/leaf certificates and signed CRLs
 * against a real TLS 1.3 listener (no mocks), covering the federation-level
 * contract:
 *   - malformed CRL rejected eagerly at construction with a named error
 *   - revoked client certificate rejected at the TLS handshake
 *   - non-revoked client signed by the same CA connects
 *   - reloadTls keeps the listening port, closes old-material sockets, and a
 *     re-issued certificate is accepted after the CRL rotates
 *   - a refused rotation leaves the last-known-good material serving
 *   - rotating to a new CA keeps federation messages flowing between peers
 */

import { afterEach, describe, expect, it } from 'vitest';
import tls from 'node:tls';
import { TcpSecureTransport } from './TcpSecureTransport';
import { TlsConfigurationError } from './index';
import { InProcessTransport } from './InProcessTransport';
import type { IRaftTransport } from './TcpSecureTransport';
import type { InboundMessage } from '../interfaces/transport/InboundMessage';
import { HLC } from '../hlc/HLC';
import {
  generateClusterCerts,
  generateTestCrl,
  issueClusterCert,
  type CertBundle,
} from '@agentix-e/db-cluster/testing';

const transports: TcpSecureTransport[] = [];
const inProcessCleanup: InProcessTransport[] = [];

afterEach(async () => {
  for (const transport of transports.splice(0)) {
    await transport.stop().catch(() => undefined);
  }
  for (const transport of inProcessCleanup.splice(0)) {
    transport.destroy();
  }
});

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

function startTransport(transport: TcpSecureTransport): TcpSecureTransport {
  transports.push(transport);
  return transport;
}

describe('TcpSecureTransport — CRL and TLS rotation', () => {
  it('validates the CRL eagerly at construction and refuses reload without a capable transport', () => {
    const certs = generateClusterCerts(2);
    const identity = certs.nodes[0]!;
    const validCrl = generateTestCrl(certs.caPem, certs.caKeyPem, [certs.nodes[1]!.serialNumber]);

    let refused: unknown;
    try {
      new TcpSecureTransport({
        nodeId: 'raft-node-1',
        transportNodeId: 1,
        tls: { cert: identity.cert, key: identity.key, ca: certs.caPem, crl: 'not a crl' },
      });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(TlsConfigurationError);
    expect((refused as TlsConfigurationError).code).toBe('ERR_INVALID_CRL');
    expect((refused as TlsConfigurationError).name).toBe('TlsConfigurationError');

    const accepted = startTransport(
      new TcpSecureTransport({
        nodeId: 'raft-node-1',
        transportNodeId: 1,
        tls: { cert: identity.cert, key: identity.key, ca: certs.caPem, crl: validCrl },
      }),
    );
    expect(accepted).toBeInstanceOf(TcpSecureTransport);

    const inProcess = new InProcessTransport({ nodeId: 'raft-node-2' });
    inProcessCleanup.push(inProcess);
    const overridden = startTransport(
      new TcpSecureTransport({
        nodeId: 'raft-node-2',
        transportNodeId: 2,
        tls: { cert: identity.cert, key: identity.key, ca: certs.caPem },
        _transportOverride: inProcess as unknown as IRaftTransport,
      }),
    );
    expect(() => overridden.reloadTls({ cert: identity.cert, key: identity.key, ca: certs.caPem })).toThrow(
      /does not support TLS reload/,
    );
  });

  it('rejects revoked clients, accepts others, rotates CRLs and unblocks a re-issued certificate', async () => {
    const certs = generateClusterCerts(3);
    const node1 = certs.nodes[0]!;
    const node2 = certs.nodes[1]!;
    const node3 = certs.nodes[2]!;
    const revokeNode2 = generateTestCrl(certs.caPem, certs.caKeyPem, [node2.serialNumber]);

    const server = startTransport(
      new TcpSecureTransport({
        nodeId: 'raft-node-1',
        transportNodeId: 1,
        listen: { host: '127.0.0.1', port: 0 },
        tls: { cert: node1.cert, key: node1.key, ca: certs.caPem, crl: revokeNode2 },
      }),
    );
    await server.start();
    const port = server.getLocalAddress().port;
    expect(port).toBeGreaterThan(0);

    // Revoked client is rejected at the handshake; non-revoked client connects.
    await expect(probeRejected(port, node2, certs.caPem)).resolves.toBe(true);
    const liveNode3 = await openClient(port, node3, certs.caPem);
    expect(liveNode3.authorized).toBe(true);
    await waitFor(() => server.getStats().peersConnected === 1, 8000, 'node 3 to register');

    // A malformed CRL is refused eagerly and the last-known-good material serves on.
    let refused: unknown;
    try {
      server.reloadTls({ cert: node1.cert, key: node1.key, ca: certs.caPem, crl: 'garbage' });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(TlsConfigurationError);
    expect(liveNode3.destroyed).toBe(false);
    await expect(probeRejected(port, node2, certs.caPem)).resolves.toBe(true);

    // Re-issue node 2's certificate with a new serial, then rotate the CRL so it
    // lists only the old serial. The old socket closes, the old certificate stays
    // revoked and the replacement is accepted without rebinding the listener.
    const reissued = issueClusterCert(certs.caPem, certs.caKeyPem, 'raft-node-2');
    const rotatedCrl = generateTestCrl(certs.caPem, certs.caKeyPem, [node2.serialNumber]);
    server.reloadTls({ cert: node1.cert, key: node1.key, ca: certs.caPem, crl: rotatedCrl });
    expect(server.getLocalAddress().port).toBe(port);
    expect(await closedWithin(liveNode3, 3000)).toBe(true);
    await expect(probeRejected(port, node2, certs.caPem)).resolves.toBe(true);

    const liveReissued = await openClient(port, reissued, certs.caPem);
    expect(liveReissued.authorized).toBe(true);
    liveReissued.destroy();
  }, 60_000);

  it('rotates to a new CA and keeps federation messages flowing across real peers', async () => {
    const first = generateClusterCerts(2);
    const second = generateClusterCerts(2);

    const server = startTransport(
      new TcpSecureTransport({
        nodeId: 'raft-node-1',
        transportNodeId: 1,
        listen: { host: '127.0.0.1', port: 0 },
        tls: { cert: first.nodes[0]!.cert, key: first.nodes[0]!.key, ca: first.caPem },
      }),
    );
    await server.start();
    const port = server.getLocalAddress().port;

    server.reloadTls({
      cert: second.nodes[0]!.cert,
      key: second.nodes[0]!.key,
      ca: second.caPem,
    });
    expect(server.getLocalAddress().port).toBe(port);

    // Clients from the retired CA are refused; new-CA peers are accepted.
    await expect(probeRejected(port, first.nodes[1]!, first.caPem)).resolves.toBe(true);

    const received: InboundMessage[] = [];
    server.onMessage((message) => received.push(message));
    const client = startTransport(
      new TcpSecureTransport({
        nodeId: 'raft-node-2',
        transportNodeId: 2,
        peers: [{ nodeId: 'raft-node-1', host: '127.0.0.1', port }],
        tls: { cert: second.nodes[1]!.cert, key: second.nodes[1]!.key, ca: second.caPem },
      }),
    );
    await client.start();
    await waitFor(
      () => client.getConnectedPeers().some((peer) => peer.peerId === 'raft-node-1'),
      8000,
      'the federated peer connection',
    );

    const delivered = await client.send({
      messageId: 'after-ca-rotation',
      sourcePeerId: 'raft-node-2',
      targetPeerId: 'raft-node-1',
      payload: Uint8Array.from([1, 2, 3, 4]),
      timestamp: new HLC('raft-node-2').now(),
      createdAt: Date.now(),
      type: 'row',
    });
    expect(delivered).toBe(true);
    await waitFor(
      () =>
        received.some(
          (message) =>
            message.messageId === 'after-ca-rotation' &&
            message.sourcePeerId === 'raft-node-2' &&
            Array.from(message.payload).join(',') === '1,2,3,4' &&
            message.type === 'row',
        ),
      8000,
      'the federated message after CA rotation',
    );
  }, 60_000);
});
