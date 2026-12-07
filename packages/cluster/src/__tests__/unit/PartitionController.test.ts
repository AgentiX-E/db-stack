/**
 * PartitionController — the operator-facing half of C-17/C-18.
 *
 * Acceptance criteria:
 *   AC-PC1  a request cuts exactly the peers it names, and the seam is applied once
 *   AC-PC2  two requests are a union: removing one leaves the other's peers cut
 *   AC-PC3  removal of the last request restores every peer and applies the seam
 *   AC-PC4  an unknown group, a missing seam, an unknown name, this node's own name
 *           and an empty target list are all refused without creating anything
 *   AC-PC5  `durationMs` is enforced by a timer, not by a field read later
 *   AC-PC6  re-requesting a peer already cut does not move the filter's version
 *   AC-PC7  `dispose()` clears timers and lifts every cut
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PartitionController, type PartitionTopology } from '../../assemblers/control/PartitionController';
import { PeerFilter } from '../../consensus/transport/PeerFilter';

const TOPOLOGY: PartitionTopology = {
  self: { id: 1, name: 'node-a' },
  members: [
    { id: 1, name: 'node-a' },
    { id: 2, name: 'node-b' },
    { id: 3, name: 'node-c' },
  ],
};

function harness(
  overrides: { topology?: PartitionTopology | null; seam?: boolean; secondGroup?: boolean; noIds?: boolean } = {},
) {
  const filter = new PeerFilter();
  const apply = vi.fn();
  const secondFilter = new PeerFilter();
  const secondApply = vi.fn();
  const topology = overrides.topology === undefined ? TOPOLOGY : overrides.topology;
  let seamPresent = overrides.seam !== false;
  let counter = 0;
  const controller = new PartitionController({
    topologyOf: async (groupId) =>
      groupId === 'g1' || (overrides.secondGroup === true && groupId === 'g2') ? topology : null,
    seamOf: (groupId) => {
      if (!seamPresent) return null;
      if (groupId === 'g1') return { filter, apply };
      return overrides.secondGroup === true && groupId === 'g2' ? { filter: secondFilter, apply: secondApply } : null;
    },
    ...(overrides.noIds === true ? {} : { nextId: () => `p-${++counter}` }),
  });
  return {
    controller,
    filter,
    apply,
    secondFilter,
    secondApply,
    dropSeam: () => {
      seamPresent = false;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PartitionController', () => {
  it('cuts the named peers and reports it', async () => {
    const { controller, filter, apply } = harness();

    const receipt = await controller.inject('g1', ['node-b']);

    expect(receipt).toMatchObject({ partitionId: 'p-1', applied: true });
    expect(receipt.detail).toContain('cut 1 link(s) on group g1');
    expect(filter.isBlocked(2)).toBe(true);
    expect(filter.isBlocked(3)).toBe(false);
    // The reason a reader sees is the request that caused it.
    expect(filter.reasonOf(2)).toBe('partition p-1');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(controller.list()).toEqual([
      { partitionId: 'p-1', groupId: 'g1', peerIds: [2], peerNames: ['node-b'], expiresAt: null },
    ]);
  });

  it('is a union: removing one request leaves the other request’s peer cut', async () => {
    const { controller, filter } = harness();

    const first = await controller.inject('g1', ['node-b']);
    await controller.inject('g1', ['node-c']);
    expect(controller.remove(first.partitionId)).toBe(true);

    expect(filter.isBlocked(2)).toBe(false);
    expect(filter.isBlocked(3)).toBe(true);
    expect(controller.list().map((entry) => entry.partitionId)).toEqual(['p-2']);
  });

  it('restores every peer when the last request is removed', async () => {
    const { controller, filter, apply } = harness();
    const receipt = await controller.inject('g1', ['node-b', 'node-c']);
    apply.mockClear();

    expect(controller.remove(receipt.partitionId)).toBe(true);

    expect(filter.snapshot()).toEqual([]);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(controller.list()).toEqual([]);
  });

  it('reports a removal of a partition it does not hold', () => {
    const { controller } = harness();
    expect(controller.remove('nope')).toBe(false);
  });

  it('refuses a group this node does not serve, and creates nothing', async () => {
    const { controller, filter } = harness();

    const receipt = await controller.inject('g9', ['node-b']);

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('does not serve group g9');
    expect(filter.snapshot()).toEqual([]);
    expect(controller.list()).toEqual([]);
  });

  it('refuses a group whose transport has no seam, instead of pretending to cut', async () => {
    const { controller, filter } = harness({ seam: false });

    const receipt = await controller.inject('g1', ['node-b']);

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('no peer filter');
    expect(filter.snapshot()).toEqual([]);
  });

  it('refuses the whole request when one name is not a member', async () => {
    const { controller, filter } = harness();

    const receipt = await controller.inject('g1', ['node-b', 'node-z']);

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('unknown target(s) node-z');
    // The named member must not be cut either: a partition that applied two of
    // three named peers would be reported as applied while the third link carries
    // exactly the traffic the operator meant to stop.
    expect(filter.snapshot()).toEqual([]);
  });

  it('refuses to cut this node, which Raft never sends to', async () => {
    const { controller, filter } = harness();

    const receipt = await controller.inject('g1', ['node-a', 'node-b']);

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('is this node');
    expect(filter.snapshot()).toEqual([]);
  });

  it('refuses an empty target list', async () => {
    const { controller, apply } = harness();

    const receipt = await controller.inject('g1', []);

    expect(receipt.applied).toBe(false);
    expect(receipt.detail).toContain('no targets');
    expect(apply).not.toHaveBeenCalled();
  });

  it('de-duplicates repeated names in one request', async () => {
    const { controller, filter } = harness();

    const receipt = await controller.inject('g1', ['node-b', 'node-b']);

    expect(receipt.applied).toBe(true);
    expect(controller.list()[0]!.peerIds).toEqual([2]);
    expect(filter.snapshot()).toHaveLength(1);
  });

  it('enforces durationMs with a timer, without a DELETE', async () => {
    vi.useFakeTimers();
    const { controller, filter, apply } = harness();

    const receipt = await controller.inject('g1', ['node-b'], 30);
    expect(receipt.applied).toBe(true);
    expect(receipt.detail).toContain('until');
    expect(controller.list()[0]!.expiresAt).not.toBeNull();
    expect(filter.isBlocked(2)).toBe(true);

    await vi.advanceTimersByTimeAsync(31);

    expect(filter.isBlocked(2)).toBe(false);
    expect(controller.list()).toEqual([]);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('does not touch the filter when the same peer is requested again', async () => {
    const { controller, filter } = harness();
    await controller.inject('g1', ['node-b']);
    const version = filter.version;

    await controller.inject('g1', ['node-b']);

    // Still cut, still attributed to the first request, and the version stayed put:
    // a reader that watches the version must not believe the link was re-cut.
    expect(filter.isBlocked(2)).toBe(true);
    expect(filter.version).toBe(version);
    expect(filter.reasonOf(2)).toBe('partition p-1');
  });

  it('keeps two groups’ cuts apart', async () => {
    const { controller, filter, secondFilter } = harness({ secondGroup: true });

    await controller.inject('g1', ['node-b']);
    await controller.inject('g2', ['node-c']);

    // Each group has its own transport, so a peer cut on one group must not be cut
    // on the other: the union is per seam, not global.
    expect(filter.snapshot().map((entry) => entry.peerId)).toEqual([2]);
    expect(secondFilter.snapshot().map((entry) => entry.peerId)).toEqual([3]);
    expect(controller.list().map((entry) => entry.groupId)).toEqual(['g1', 'g2']);
  });

  it('defaults the partition id when the host supplies no source', async () => {
    const { controller } = harness({ noIds: true });

    const first = await controller.inject('g1', ['node-b']);
    const second = await controller.inject('g1', ['node-c']);

    expect([first.partitionId, second.partitionId]).toEqual(['partition-1', 'partition-2']);
  });

  it('lists partitions in id order, whatever order they were created in', async () => {
    // The order is part of the answer: a caller diffing two reads of `list()` must
    // not see a change that is only a Map's iteration order. Ids handed out in
    // descending order make the sort do actual work.
    let counter = 0;
    const filter = new PeerFilter();
    const descending = new PartitionController({
      topologyOf: async (groupId) => (groupId === 'g1' ? TOPOLOGY : null),
      seamOf: (groupId) => (groupId === 'g1' ? { filter, apply: () => {} } : null),
      nextId: () => `p-${10 - counter++}`,
    });

    await descending.inject('g1', ['node-b']);
    await descending.inject('g1', ['node-c']);
    await descending.inject('g1', ['node-b', 'node-c']);

    expect(descending.list().map((entry) => entry.partitionId)).toEqual(['p-10', 'p-8', 'p-9']);
  });

  it('dispose survives a seam that disappeared, and still clears the list', async () => {
    const { controller, filter, dropSeam } = harness();
    await controller.inject('g1', ['node-b']);
    dropSeam();

    expect(() => controller.dispose()).not.toThrow();
    expect(controller.list()).toEqual([]);
    // The filter kept its decision only because nobody could lift it; the list is
    // the record of what this controller believes, and it is empty.
    expect(filter.isBlocked(2)).toBe(true);
  });

  it('dispose lifts every cut and clears the list', async () => {
    const { controller, filter, apply } = harness();
    await controller.inject('g1', ['node-b'], 10_000);
    apply.mockClear();

    controller.dispose();

    expect(filter.snapshot()).toEqual([]);
    expect(controller.list()).toEqual([]);
    expect(apply).toHaveBeenCalledTimes(1);

    // And the timers that would have fired are gone: advancing time is inert.
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
