/**
 * EngineWriteRouter — the engine-neutral write-routing seam.
 *
 * Each case installs a recording group and hooks over opaque entries: a
 * follower must hand the whole entry to `forward` unchanged, a local leader
 * proposes without calling it, and an absent hook is a named refusal rather
 * than a guessed transport.
 */

import { describe, it, expect, vi } from 'vitest';
import type { ApplyEntry } from '../../interfaces/IShardReplica';
import type { EngineIOHooks } from '../../interfaces/EngineIO';
import { EngineWriteRouter, type RoutedGroup } from '../../engines/EngineWriteRouter';

function makeGroup(overrides: Partial<RoutedGroup> = {}): RoutedGroup & {
  proposed: unknown[];
  proposedBatches: unknown[][];
} {
  const proposed: unknown[] = [];
  const proposedBatches: unknown[][] = [];
  return {
    isLeader: vi.fn().mockResolvedValue(false),
    getLeader: vi.fn().mockResolvedValue(9),
    propose: vi.fn(async (entry: any) => {
      proposed.push(entry);
    }),
    proposeBatch: vi.fn(async (entries: any[]) => {
      proposedBatches.push(entries);
    }),
    proposed,
    proposedBatches,
    ...overrides,
  };
}

function makeRouter(
  options: {
    group?: RoutedGroup | undefined;
    hooks?: EngineIOHooks;
    localRaftId?: number | undefined;
  } = {},
): { router: EngineWriteRouter; group: ReturnType<typeof makeGroup> } {
  const group = (options.group as ReturnType<typeof makeGroup>) ?? makeGroup();
  const hooks = options.hooks ?? {};
  const router = new EngineWriteRouter({
    hooks: () => hooks,
    group: () => (options.group === undefined ? group : (options.group ?? undefined)),
    localRaftId: () => ('localRaftId' in options ? options.localRaftId : 1),
  });
  return { router, group };
}

describe('EngineWriteRouter', () => {
  describe('hasForward', () => {
    it('reports whether a forward callback is installed', () => {
      expect(makeRouter({ hooks: {} }).router.hasForward()).toBe(false);
      expect(makeRouter({ hooks: { forward: vi.fn() } }).router.hasForward()).toBe(true);
    });
  });

  describe('isLocalLeader', () => {
    it('prefers the installed locality resolver over the local raft id', () => {
      const isLocalLeader = vi.fn().mockReturnValue(false);
      const { router } = makeRouter({ hooks: { isLocalLeader }, localRaftId: 9 });
      expect(router.isLocalLeader(1, 9)).toBe(false);
      expect(isLocalLeader).toHaveBeenCalledWith(9);
      expect(isLocalLeader).toHaveBeenCalledTimes(1);
    });

    it('compares the leader id with the local raft id when no resolver is installed', () => {
      const { router } = makeRouter({ localRaftId: 7 });
      expect(router.isLocalLeader(1, 7)).toBe(true);
      expect(router.isLocalLeader(1, 8)).toBe(false);
    });

    it('treats an unknown local raft id as never local', () => {
      const { router } = makeRouter({ localRaftId: undefined });
      expect(router.isLocalLeader(1, 0)).toBe(false);
      expect(router.isLocalLeader(1, 1)).toBe(false);
    });
  });

  describe('forwardEntry', () => {
    it('refuses a shard with no group', async () => {
      const router = new EngineWriteRouter({
        hooks: () => ({ forward: vi.fn() }),
        group: () => undefined,
        localRaftId: () => 1,
      });
      await expect(router.forwardEntry(42, { data: {} })).rejects.toThrow(
        'RaftGroup for shard 42 not found on this node',
      );
    });

    it('refuses when no leader is known', async () => {
      const group = makeGroup({ getLeader: vi.fn().mockResolvedValue(null) });
      const router = makeRouter({ group }).router;
      await expect(router.forwardEntry(1, { data: {} })).rejects.toThrow(
        'This node is not the Raft leader for shard 1 (no leader known)',
      );
    });

    it('refuses when the leader id is undefined', async () => {
      const group = makeGroup({ getLeader: vi.fn().mockResolvedValue(undefined) });
      const { router } = makeRouter({ group });
      await expect(router.forwardEntry(1, { data: {} })).rejects.toThrow('no leader known');
    });

    it('proposes locally when the leader is this node and never calls forward', async () => {
      const forward = vi.fn();
      const group = makeGroup({ getLeader: vi.fn().mockResolvedValue(1) });
      const { router } = makeRouter({ group, hooks: { forward }, localRaftId: 1 });
      const entry = { type: 'opaque', data: Buffer.from([1, 2, 3]) };
      await router.forwardEntry(1, entry);
      expect(group.proposed).toEqual([entry]);
      expect(group.proposed[0]).toBe(entry);
      expect(forward).not.toHaveBeenCalled();
    });

    it('honours the locality resolver even when the ids differ', async () => {
      const forward = vi.fn();
      const group = makeGroup({ getLeader: vi.fn().mockResolvedValue(77) });
      const isLocalLeader = vi.fn().mockReturnValue(true);
      const { router } = makeRouter({ group, hooks: { forward, isLocalLeader }, localRaftId: 1 });
      const entry = { data: Buffer.from('x') };
      await router.forwardEntry(1, entry);
      expect(group.proposed).toEqual([entry]);
      expect(isLocalLeader).toHaveBeenCalledWith(77);
      expect(forward).not.toHaveBeenCalled();
    });

    it('hands the whole entry to the forward callback unchanged', async () => {
      const forward = vi.fn().mockResolvedValue(undefined);
      const group = makeGroup();
      const { router } = makeRouter({ group, hooks: { forward }, localRaftId: 1 });
      const entry = { type: 'opaque', data: Buffer.from('payload'), msgId: 'm-1' };
      await router.forwardEntry(1, entry);
      expect(forward).toHaveBeenCalledWith(1, 9, entry as ApplyEntry);
      expect(forward.mock.calls[0]![2]).toBe(entry);
      expect(group.proposed).toEqual([]);
    });

    it('refuses a remote leader when no forward hook is installed', async () => {
      const group = makeGroup();
      const { router } = makeRouter({ group, hooks: {}, localRaftId: 1 });
      await expect(router.forwardEntry(1, { data: {} })).rejects.toThrow(
        'This node is not the Raft leader for shard 1 (no forward hook installed)',
      );
      expect(group.proposed).toEqual([]);
    });

    it('propagates a forward failure', async () => {
      const group = makeGroup();
      const forward = vi.fn().mockRejectedValue(new Error('transport down'));
      const { router } = makeRouter({ group, hooks: { forward }, localRaftId: 1 });
      await expect(router.forwardEntry(1, { data: {} })).rejects.toThrow('transport down');
      expect(group.proposed).toEqual([]);
    });
  });

  describe('forwardString', () => {
    it('parses a string entry and forwards the decoded object', async () => {
      const forward = vi.fn().mockResolvedValue(undefined);
      const group = makeGroup();
      const { router } = makeRouter({ group, hooks: { forward }, localRaftId: 1 });
      const entry = { data: { sql: 'SELECT 1' } };
      await router.forwardString(1, JSON.stringify(entry));
      expect(forward).toHaveBeenCalledWith(1, 9, entry);
    });

    it('proposes locally a decoded entry when this node leads', async () => {
      const group = makeGroup({ getLeader: vi.fn().mockResolvedValue(1) });
      const { router } = makeRouter({ group, hooks: {}, localRaftId: 1 });
      await router.forwardString(1, JSON.stringify({ data: { value: 42 } }));
      expect(group.proposed).toEqual([{ data: { value: 42 } }]);
    });

    it('rejects a body that is not JSON before routing it', async () => {
      const forward = vi.fn();
      const { router } = makeRouter({ hooks: { forward }, localRaftId: 1 });
      await expect(router.forwardString(1, 'not json')).rejects.toThrow(SyntaxError);
      expect(forward).not.toHaveBeenCalled();
    });
  });

  describe('forwardBatch', () => {
    it('refuses a shard with no group', async () => {
      const router = new EngineWriteRouter({
        hooks: () => ({ forward: vi.fn() }),
        group: () => undefined,
        localRaftId: () => 1,
      });
      await expect(router.forwardBatch(5, [{ data: {} }])).rejects.toThrow(
        'RaftGroup for shard 5 not found on this node',
      );
    });

    it('refuses when no leader is known', async () => {
      const group = makeGroup({ getLeader: vi.fn().mockResolvedValue(null) });
      const { router } = makeRouter({ group });
      await expect(router.forwardBatch(1, [{ data: {} }])).rejects.toThrow(
        'This node is not the Raft leader for shard 1 (no leader known)',
      );
    });

    it('proposes the batch locally when this node leads', async () => {
      const forward = vi.fn();
      const group = makeGroup({ getLeader: vi.fn().mockResolvedValue(1) });
      const { router } = makeRouter({ group, hooks: { forward }, localRaftId: 1 });
      const entries = [{ data: { sql: 'a' } }, { data: Buffer.from('b') }];
      await router.forwardBatch(1, entries);
      expect(group.proposedBatches).toEqual([entries]);
      expect(group.proposedBatches[0]).toBe(entries);
      expect(forward).not.toHaveBeenCalled();
    });

    it('forwards each opaque entry untouched and awaits each callback before the next', async () => {
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const forward = vi.fn(async (_shard: number, _leader: number, entry: ApplyEntry) => {
        const tag = String(entry.msgId);
        order.push(`start:${tag}`);
        if (tag === 'm1') await firstGate;
        order.push(`end:${tag}`);
      });
      const group = makeGroup();
      const { router } = makeRouter({ group, hooks: { forward }, localRaftId: 1 });
      const entries = [
        { msgId: 'm1', data: Buffer.from('first') },
        { msgId: 'm2', data: Buffer.from('second') },
      ];
      const pending = router.forwardBatch(1, entries);
      // Give the loop a turn: the second entry must not start while the first
      // callback is still awaiting.
      await Promise.resolve();
      await Promise.resolve();
      expect(order).toEqual(['start:m1']);
      releaseFirst();
      await pending;

      expect(order).toEqual(['start:m1', 'end:m1', 'start:m2', 'end:m2']);
      expect(forward).toHaveBeenCalledTimes(2);
      expect(forward).toHaveBeenNthCalledWith(1, 1, 9, entries[0]);
      expect(forward).toHaveBeenNthCalledWith(2, 1, 9, entries[1]);
      expect(forward.mock.calls[0]![2]).toBe(entries[0]);
      expect(forward.mock.calls[1]![2]).toBe(entries[1]);
      expect(group.proposedBatches).toEqual([]);
    });

    it('forwards an empty batch without calling the callback', async () => {
      const forward = vi.fn();
      const { router } = makeRouter({ hooks: { forward }, localRaftId: 1 });
      await router.forwardBatch(1, []);
      expect(forward).not.toHaveBeenCalled();
    });

    it('refuses a remote leader when no forward hook is installed', async () => {
      const { router } = makeRouter({ hooks: {}, localRaftId: 1 });
      await expect(router.forwardBatch(1, [{ data: {} }])).rejects.toThrow(
        'This node is not the Raft leader for shard 1 (no forward hook installed)',
      );
    });

    it('stops at the first rejected callback and propagates the failure', async () => {
      const seen: unknown[] = [];
      const forward = vi.fn(async (_shard: number, _leader: number, entry: ApplyEntry) => {
        seen.push(entry);
        if (seen.length === 2) throw new Error('transport down');
      });
      const { router } = makeRouter({ hooks: { forward }, localRaftId: 1 });
      const entries = [{ data: Buffer.from('a') }, { data: Buffer.from('b') }, { data: Buffer.from('c') }];
      await expect(router.forwardBatch(1, entries)).rejects.toThrow('transport down');
      expect(seen).toHaveLength(2);
      expect(seen[0]).toBe(entries[0]);
      expect(seen[1]).toBe(entries[1]);
    });
  });
});
