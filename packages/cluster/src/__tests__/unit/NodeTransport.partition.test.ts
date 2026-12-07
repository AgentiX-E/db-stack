/**
 * The shared transport publishes the filter its TCP transport already reads.
 *
 * Acceptance criteria:
 *   AC 37.14  `partitionSeam()` answers the live filter, and a block made through
 *             it is visible in the transport's own status
 *   AC 37.15  `apply()` reconciles through the TCP transport, which is the only
 *             code that closes or re-arms a socket
 *
 * Why this exists
 * ---------------
 * A node whose groups share one transport is the deployment shape
 * `RaftGroupManager` exists for, and it was the one shape C-17/C-18 could not
 * reach: `RaftAdapter.partitionSeam()` read only a transport the adapter had built
 * itself, so the manager-level answer was `null` while the `RaftTcpTransport` two
 * frames below the caller held a peer filter all along. The control plane then
 * reported "no peer filter on this node" for a node that had one.
 *
 * These cases hold the seam itself. The effect of a filter on an established
 * socket is measured in `RaftTcpTransport.partition.test.ts`, over real sockets;
 * what had no case was the delegation, which is where the seam was missing.
 */

import { describe, expect, it, vi } from 'vitest';

import { NodeTransport } from '../../consensus/transport/NodeTransport';
import { RaftTcpTransport } from '../../consensus/transport/RaftTcpTransport';

/** A transport that has never started: no socket, but the filter exists already. */
function transportFor(id = 1): NodeTransport {
  return new NodeTransport({
    node: { id, host: '127.0.0.1', port: 19_000 + id },
    peers: [{ id: id + 1, host: '127.0.0.1', port: 19_000 + id + 1 }],
    tls: { cert: 'unused', key: 'unused', ca: 'unused' },
  });
}

describe('NodeTransport partition seam', () => {
  it('AC 37.14: answers the live filter, and a block is visible in the status', () => {
    const transport = transportFor();
    const seam = transport.partitionSeam();

    expect(seam).not.toBeNull();

    seam?.filter.block(2, 'drill');
    expect(seam?.filter.isBlocked(2)).toBe(true);
    // The status an operator reads is derived from the same filter, so a block
    // made through the seam is visible without a second registry.
    expect(transport.getStatus().blockedPeers).toEqual([2]);
  });

  it('AC 37.15: apply() reconciles through the TCP transport', () => {
    const reconcile = vi.spyOn(RaftTcpTransport.prototype, 'applyFilter');
    try {
      const transport = transportFor();
      transport.partitionSeam()?.apply();
      expect(reconcile).toHaveBeenCalledTimes(1);
    } finally {
      reconcile.mockRestore();
    }
  });

  it('AC 37.14: every call answers the same filter, so two readers cannot disagree', () => {
    const transport = transportFor();
    expect(transport.partitionSeam()?.filter).toBe(transport.partitionSeam()?.filter);
  });
});
