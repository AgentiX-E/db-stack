/**
 * IT-178-C — content-addressed retention and tiering primitives.
 *
 * The blueprint (K-31…K-38) requires retention to key objects by content
 * digest rather than a monotonic version id, so that identical bytes collapse
 * to one object and promotion/demotion never renames it. The policy engine is
 * pure: given objects and a policy it returns a named plan; an injected store
 * port performs the physical delete. No engine, no filesystem, no SQL is
 * embedded — the caller supplies everything.
 *
 * Real in-memory state behind the store port; no mock, no weakened assertion.
 */

import { describe, it, expect } from 'vitest';
import {
  RetentionPlanner,
  planRetention,
  applyRetention,
  type TieredObject,
  type RetentionPolicy,
  type RetentionPlan,
  type ITieredObjectStore,
} from '../../tiering/RetentionPrimitives';

function object(digest: string, over: Partial<TieredObject> = {}): TieredObject {
  return {
    digest,
    sizeBytes: 100,
    createdAtMs: 1000,
    lastAccessMs: 1000,
    tier: 'warm',
    ...over,
  };
}

/** A real in-memory object store that records deletes. */
function memoryStore(objects: TieredObject[]): ITieredObjectStore & { deleted: string[] } {
  const map = new Map(objects.map((item) => [item.digest, item]));
  const state = {
    deleted: [] as string[],
    list: (): TieredObject[] => [...map.values()],
    remove: (digest: string): boolean => {
      state.deleted.push(digest);
      return map.delete(digest);
    },
  };
  return state;
}

describe('IT-178-C RetentionPrimitives', () => {
  describe('planRetention', () => {
    it('keeps everything under an empty policy', () => {
      const objects = [object('a'), object('b')];
      const plan = planRetention(objects, {}, 5000);
      expect(plan.evictDigests).toEqual([]);
      expect(plan.keepDigests).toEqual(['a', 'b']);
      expect(plan.promoteDigests).toEqual([]);
    });

    it('evicts objects older than maxAgeMs and keeps fresh ones', () => {
      const objects = [object('old', { lastAccessMs: 1000 }), object('fresh', { lastAccessMs: 4900 })];
      const plan = planRetention(objects, { maxAgeMs: 2000 }, 5000);
      expect(plan.evictDigests).toEqual(['old']);
      expect(plan.keepDigests).toEqual(['fresh']);
    });

    it('treats the age boundary as inclusive (exactly maxAgeMs is kept)', () => {
      const plan = planRetention([object('edge', { lastAccessMs: 3000 })], { maxAgeMs: 2000 }, 5000);
      expect(plan.evictDigests).toEqual([]);
      expect(plan.keepDigests).toEqual(['edge']);
    });

    it('evicts oldest-first until the byte budget is met', () => {
      const objects = [
        object('a', { lastAccessMs: 1000, sizeBytes: 100 }),
        object('b', { lastAccessMs: 2000, sizeBytes: 100 }),
        object('c', { lastAccessMs: 3000, sizeBytes: 100 }),
      ];
      // Budget 250 -> two objects (200 bytes) fit, the oldest (a) must go.
      const plan = planRetention(objects, { maxBytes: 250 }, 5000);
      expect(plan.evictDigests).toEqual(['a']);
      expect(plan.keepDigests).toEqual(['b', 'c']);
    });

    it('evicts multiple objects to satisfy a tight byte budget', () => {
      const objects = [
        object('a', { lastAccessMs: 1000, sizeBytes: 100 }),
        object('b', { lastAccessMs: 2000, sizeBytes: 100 }),
        object('c', { lastAccessMs: 3000, sizeBytes: 100 }),
      ];
      const plan = planRetention(objects, { maxBytes: 100 }, 5000);
      expect(plan.evictDigests).toEqual(['a', 'b']);
      expect(plan.keepDigests).toEqual(['c']);
    });

    it('breaks equal-access ties by digest for a deterministic plan', () => {
      const objects = [
        object('z', { lastAccessMs: 1000 }),
        object('a', { lastAccessMs: 1000 }),
        object('m', { lastAccessMs: 1000 }),
      ];
      const plan = planRetention(objects, { maxBytes: 100 }, 5000);
      expect(plan.evictDigests).toEqual(['a', 'm']);
      expect(plan.keepDigests).toEqual(['z']);
    });

    it('collapses duplicate digests by content address (one object per digest)', () => {
      const objects = [
        object('a', { lastAccessMs: 1000, sizeBytes: 50 }),
        object('a', { lastAccessMs: 3000, sizeBytes: 50 }),
      ];
      const plan = planRetention(objects, {}, 5000);
      expect(plan.keepDigests).toEqual(['a']);
      expect(plan.totalBytes).toBe(50);
    });

    it('promotes hot objects and demotes cold ones by access recency', () => {
      const objects = [
        object('hot', { lastAccessMs: 4900, tier: 'cold' }),
        object('cold', { lastAccessMs: 1000, tier: 'hot' }),
      ];
      const plan = planRetention(objects, { promoteAfterMs: 2000, demoteAfterMs: 3000 }, 5000);
      expect(plan.promoteDigests).toEqual(['hot']);
      expect(plan.demoteDigests).toEqual(['cold']);
    });

    it('never promotes an object already hot or demotes one already cold', () => {
      const objects = [
        object('already-hot', { lastAccessMs: 4900, tier: 'hot' }),
        object('already-cold', { lastAccessMs: 1000, tier: 'cold' }),
      ];
      const plan = planRetention(objects, { promoteAfterMs: 2000, demoteAfterMs: 3000 }, 5000);
      expect(plan.promoteDigests).toEqual([]);
      expect(plan.demoteDigests).toEqual([]);
    });

    it('rejects an invalid digest by name', () => {
      expect(() => planRetention([object('')], {}, 5000)).toThrow(/invalid digest/i);
    });

    it('rejects a negative size by name', () => {
      expect(() => planRetention([object('a', { sizeBytes: -1 })], {}, 5000)).toThrow(/sizeBytes/i);
    });

    it('rejects a negative budget by name', () => {
      expect(() => planRetention([object('a')], { maxBytes: -5 }, 5000)).toThrow(/maxBytes/i);
    });
  });

  describe('applyRetention', () => {
    it('deletes exactly the planned digests through the store port', async () => {
      const store = memoryStore([object('old'), object('fresh', { lastAccessMs: 4900 })]);
      const plan = planRetention(store.list(), { maxAgeMs: 2000 }, 5000);
      const result = await applyRetention(plan, store);
      expect(result.deletedDigests).toEqual(['old']);
      expect(store.deleted).toEqual(['old']);
      expect(store.list().map((item) => item.digest)).toEqual(['fresh']);
    });

    it('is a no-op with an empty plan', async () => {
      const store = memoryStore([object('a')]);
      const result = await applyRetention(planRetention(store.list(), {}, 5000), store);
      expect(result.deletedDigests).toEqual([]);
      expect(store.deleted).toEqual([]);
    });

    it('fails closed with a named gap when no store port is registered', async () => {
      const plan: RetentionPlan = {
        evictDigests: ['a'],
        keepDigests: [],
        promoteDigests: [],
        demoteDigests: [],
        totalBytes: 0,
      };
      await expect(applyRetention(plan, undefined)).rejects.toThrow(/E_CAPABILITY_GAP/);
    });

    it('reports a store that refuses a delete by name', async () => {
      const store = memoryStore([object('a')]);
      store.remove = () => false;
      const plan: RetentionPlan = {
        evictDigests: ['a'],
        keepDigests: [],
        promoteDigests: [],
        demoteDigests: [],
        totalBytes: 0,
      };
      const result = await applyRetention(plan, store);
      expect(result.deletedDigests).toEqual([]);
      expect(result.failedDigests).toEqual(['a']);
    });
  });

  describe('RetentionPlanner retains a policy across calls', () => {
    it('applies the same policy to successive snapshots', () => {
      const planner = new RetentionPlanner({ maxAgeMs: 2000 });
      const first = planner.plan([object('old', { lastAccessMs: 1000 })], 5000);
      const second = planner.plan([object('fresh', { lastAccessMs: 4900 })], 5000);
      expect(first.evictDigests).toEqual(['old']);
      expect(second.keepDigests).toEqual(['fresh']);
    });
  });
});
