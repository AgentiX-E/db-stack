/**
 * C-17 / C-18 at the port: name translation, refusal, and the containment that
 * makes two partitions removable independently.
 *
 * The transport's own cut is exercised in `RaftTcpTransport.partition.test.ts` and
 * `ConnectionPool.test.ts`; what is tested here is the port's half — that a caller
 * naming `node-b` cuts raft id 2, that a name the group does not have is refused
 * instead of silently translated, and that a node with no filter says so rather
 * than reporting a partition that cut nothing.
 *
 * Acceptance criteria:
 *   AC-C17a: a member's name is cut through the seam, and the receipt says what it did
 *   AC-C17b: this node's own name is refused (Raft never sends to itself)
 *   AC-C17c: an unknown name fails the whole request, cutting none of the others
 *   AC-C17d: an unknown group, or a group whose transport has no seam, is refused
 *   AC-C17e: `durationMs` reaches the controller and is reported back
 *   AC-C18a: removing a partition that exists answers `true`; an unknown id `false`
 *   AC-C17f: with no seam configured the endpoints are absent, which the surface
 *            reports as a capability gap rather than a partition
 */

import { describe, expect, it, vi } from 'vitest';

import { clusterControlPort } from '../ClusterControlPort.js';
import { PeerFilter } from '../../../consensus/transport/PeerFilter.js';

/** A group double whose membership the port has to name. */
function groupDouble(voters: number[], self: number) {
  return {
    getRaftAdapter: () => ({
      getMembership: async () => ({ voters, learners: [] }),
      getNodeId: () => self,
    }),
  } as never;
}

function managerDouble(groups: Record<number, ReturnType<typeof groupDouble>>) {
  return {
    getLocalShardIds: () => Object.keys(groups).map(Number),
    getGroup: (shardId: number) => groups[shardId],
    getPeerDataPorts: () => new Map(),
    getLocalDataPort: () => 0,
  } as never;
}

const members = (_groupId: string, ids: readonly number[]): readonly string[] => ids.map((id) => `node-${id}`);

describe('cluster control port — partition endpoints', () => {
  it('cuts a named member through the seam and reports the cut', async () => {
    const filter = new PeerFilter();
    const apply = vi.fn();
    const port = clusterControlPort({
      manager: managerDouble({ 1: groupDouble([1, 2, 3], 1) }),
      members,
      partitions: () => ({ filter, apply }),
    });

    const receipt = await port.injectPartition!({ groupId: '1', targets: ['node-2'] });

    expect(receipt.applied).toBe(true);
    expect(receipt.detail).toContain('cut 1 link(s) on group 1');
    expect(filter.isBlocked(2)).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);

    expect(port.removePartition!(receipt.partitionId)).toBe(true);
    expect(filter.snapshot()).toEqual([]);
    expect(port.removePartition!(receipt.partitionId)).toBe(false);
  });

  it('refuses this node as a target', async () => {
    const filter = new PeerFilter();
    const port = clusterControlPort({
      manager: managerDouble({ 1: groupDouble([1, 2, 3], 1) }),
      members,
      partitions: () => ({ filter, apply: () => {} }),
    });

    const receipt = await port.injectPartition!({ groupId: '1', targets: ['node-1', 'node-2'] });

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('is this node');
    expect(filter.snapshot()).toEqual([]);
  });

  it('cuts a member when this node has no id of its own yet', async () => {
    // A node that has registered its group but not yet joined the Raft group has no id, and
    // the topology has to say so rather than invent one: `members.self` is `null`, and a
    // fallback that picked a number would make the port refuse to cut a peer because it
    // believed the peer was itself.
    const filter = new PeerFilter();
    const port = clusterControlPort({
      manager: managerDouble({ 1: groupDouble([1, 2, 3], null as unknown as number) }),
      members,
      partitions: () => ({ filter, apply: () => {} }),
    });

    const receipt = await port.injectPartition!({ groupId: '1', targets: ['node-1'] });

    expect(receipt.applied).toBe(true);
    expect(filter.snapshot()).toHaveLength(1);
  });

  it('refuses the whole request when one name is not a member', async () => {
    const filter = new PeerFilter();
    const port = clusterControlPort({
      manager: managerDouble({ 1: groupDouble([1, 2, 3], 1) }),
      members,
      partitions: () => ({ filter, apply: () => {} }),
    });

    const receipt = await port.injectPartition!({ groupId: '1', targets: ['node-2', 'node-9'] });

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('unknown target(s) node-9');
    expect(receipt.detail).toContain('node-1,node-2,node-3');
    expect(filter.snapshot()).toEqual([]);
  });

  it('refuses a group this node does not serve', async () => {
    const port = clusterControlPort({
      manager: managerDouble({ 1: groupDouble([1, 2, 3], 1) }),
      members,
      partitions: () => ({ filter: new PeerFilter(), apply: () => {} }),
    });

    const receipt = await port.injectPartition!({ groupId: '2', targets: ['node-2'] });

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('does not serve group 2');
  });

  it('refuses a group whose transport has no seam', async () => {
    const port = clusterControlPort({
      manager: managerDouble({ 1: groupDouble([1, 2, 3], 1) }),
      members,
      partitions: () => null,
    });

    const receipt = await port.injectPartition!({ groupId: '1', targets: ['node-2'] });

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('no peer filter');
  });

  it('passes durationMs through and reports the deadline', async () => {
    const filter = new PeerFilter();
    const port = clusterControlPort({
      manager: managerDouble({ 1: groupDouble([1, 2, 3], 1) }),
      members,
      partitions: () => ({ filter, apply: () => {} }),
    });

    const receipt = await port.injectPartition!({ groupId: '1', targets: ['node-2'], durationMs: 60_000 });

    expect(receipt.applied).toBe(true);
    expect(receipt.detail).toMatch(/until \d{4}-\d{2}-\d{2}T/);
    port.removePartition!(receipt.partitionId);
  });

  it('omits both endpoints when the host has no seam to offer', () => {
    const port = clusterControlPort({ manager: managerDouble({ 1: groupDouble([1, 2, 3], 1) }), members });

    // Absent, not a stub that answers `applied: false`: the control plane reports a
    // missing member as a capability gap (501), and a partition endpoint that is
    // present but can never cut anything would be worse than none.
    expect(port.injectPartition).toBeUndefined();
    expect(port.removePartition).toBeUndefined();
  });
});
