/**
 * IT-155 — replaceAll is atomic for event observers.
 *
 * TopologyManager.replaceAll JSDoc: "Replace all peers atomically. Fires
 * peer-added, peer-removed, and peer-changed events." Atomically means an
 * observer woken by peer-added can resolve the new peer with getPeer() and see
 * the full new set with getAllPeers(). The old implementation emitted every
 * event before assigning this.peers, so a listener that looks up the address
 * or backoff of the peer it was just told about saw undefined.
 */
import { describe, it, expect } from 'vitest';
import { TopologyManager, type TopologyConfig } from '../TopologyManager';
import type { ReplicationTarget } from '../../interfaces/replication/IMultiLeaderReplication';

function makePeer(nodeId: string, dc: string, backoff = 60): ReplicationTarget {
  return {
    nodeId,
    dc,
    address: `tcp://${nodeId}:7000`,
    topology: 'cross-dc',
    maxBackoffSeconds: backoff,
  };
}

function config(): TopologyConfig {
  return {
    nodeId: 'node-a',
    dc: 'dc-east',
    peers: [makePeer('node-a', 'dc-east', 3), makePeer('node-b', 'dc-east', 3)],
  };
}

describe('IT-155 — replaceAll assigns before emitting', () => {
  it('lets peer-added observers resolve the newly added peer', () => {
    const tm = new TopologyManager(config());
    const seen: Array<{ id: string; resolved: boolean }> = [];
    tm.on('change', (evt) => {
      seen.push({ id: evt.peer.nodeId, resolved: tm.getPeer(evt.peer.nodeId) !== undefined });
    });

    tm.replaceAll([
      makePeer('node-a', 'dc-east', 3),
      makePeer('node-b', 'dc-east', 3),
      makePeer('node-c', 'dc-west', 60),
    ]);

    const added = seen.find((e) => e.id === 'node-c');
    expect(added).toBeDefined();
    expect(added!.resolved).toBe(true);
  });

  it('shows the full new set inside the change callback', () => {
    const tm = new TopologyManager(config());
    let idsInsideCallback: string[] = [];
    tm.on('change', () => {
      idsInsideCallback = tm.getAllPeers().map((p) => p.nodeId);
    });

    tm.replaceAll([
      makePeer('node-a', 'dc-east', 3),
      makePeer('node-b', 'dc-east', 3),
      makePeer('node-c', 'dc-west', 60),
    ]);

    expect(idsInsideCallback).toContain('node-c');
    expect(idsInsideCallback).not.toContain('node-d');
  });
});
