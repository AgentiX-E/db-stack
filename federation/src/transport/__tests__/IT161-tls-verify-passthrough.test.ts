/**
 * IT-161 — TcpSecureTransport forwards the peer verification options.
 *
 * Contract (docs/api-reference.md:139-142): TcpSecureTransportConfig takes the
 * TLS material "plus the peer verification options the connection pool accepts".
 * The implementation narrowed tls to {cert,key,ca} and built raftConfig.tls with
 * only those three, silently dropping the CN/SAN allowlist — so every peer
 * signed by the same CA was accepted despite a configured restriction.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const captured: any[] = [];
vi.mock('@agentix-e/db-cluster', () => ({
  RaftTcpTransport: class FakeRaftTcpTransport {
    constructor(config: any) {
      captured.push(config);
    }
    async start() {}
    async stop() {}
    send() {
      return Promise.resolve();
    }
    onMessage() {}
    getConnectedPeers() {
      return [];
    }
    getStats() {
      return {};
    }
  },
}));

import { TcpSecureTransport } from '../TcpSecureTransport';
import type { PeerTlsVerifyOptions } from '@agentix-e/db-cluster';

describe('IT-161: TcpSecureTransport forwards TLS peer verification', () => {
  beforeEach(() => {
    captured.length = 0;
  });

  it('passes allowedCNPrefixes through to the raft transport', () => {
    const verify: PeerTlsVerifyOptions = { allowedCNPrefixes: ['fed-node-'] } as PeerTlsVerifyOptions;
    new TcpSecureTransport({
      nodeId: 'dc-east-1',
      peerAddresses: ['127.0.0.1:7001'],
      tls: {
        cert: 'cert',
        key: 'key',
        ca: 'ca',
        verify,
      } as never,
    });

    expect(captured.length).toBeGreaterThan(0);
    expect((captured[0].tls as any)?.verify?.allowedCNPrefixes).toEqual(['fed-node-']);
  });
});
