/**
 * Content-addressed retention and tiering primitives.
 *
 * Objects are identified by a content digest, never by a monotonic version
 * number, so identical bytes collapse to one object and tier promotion or
 * demotion never renames it. The planner is pure: it inspects object metadata
 * and a policy and returns a named plan; the caller applies that plan through
 * an injected store port. No engine, filesystem or SQL is embedded.
 */

/** Physical storage tier of one object. */
export type Tier = 'hot' | 'warm' | 'cold';

/** Engine-agnostic metadata the planner needs to decide retention. */
export interface TieredObject {
  /** Content address; unique identity of the object. */
  digest: string;
  /** Size in bytes. */
  sizeBytes: number;
  /** Creation wall clock in ms. */
  createdAtMs: number;
  /** Last access wall clock in ms. */
  lastAccessMs: number;
  /** Current tier. */
  tier: Tier;
}

/** Retention policy. All fields are optional; an empty policy keeps all. */
export interface RetentionPolicy {
  /** Evict an object when (now - lastAccessMs) strictly exceeds this. */
  maxAgeMs?: number;
  /** Total kept bytes must not exceed this; oldest-first eviction. */
  maxBytes?: number;
  /** Promote an object whose last access is within this many ms. */
  promoteAfterMs?: number;
  /** Demote an object whose last access is older than this many ms. */
  demoteAfterMs?: number;
}

/** The named, deterministic plan produced for one snapshot. */
export interface RetentionPlan {
  evictDigests: string[];
  keepDigests: string[];
  promoteDigests: string[];
  demoteDigests: string[];
  totalBytes: number;
}

/** Physical store port. The planner never constructs one. */
export interface ITieredObjectStore {
  list(): TieredObject[];
  remove(digest: string): boolean;
}

/** Outcome of applying a plan through a store port. */
export interface RetentionApplyResult {
  deletedDigests: string[];
  failedDigests: string[];
}

/** Validate one object's identity and size by name. */
function assertObject(item: TieredObject): void {
  if (typeof item.digest !== 'string' || item.digest.length === 0) {
    throw new Error('invalid digest: expected a non-empty content address');
  }
  if (!Number.isFinite(item.sizeBytes) || item.sizeBytes < 0) {
    throw new Error(`invalid sizeBytes: expected a non-negative number, got ${String(item.sizeBytes)}`);
  }
}

/** Collapse duplicate digests by content address, keeping the newest access. */
function dedupe(objects: TieredObject[]): TieredObject[] {
  const byDigest = new Map<string, TieredObject>();
  for (const item of objects) {
    assertObject(item);
    const prior = byDigest.get(item.digest);
    if (prior === undefined || item.lastAccessMs > prior.lastAccessMs) {
      byDigest.set(item.digest, item);
    }
  }
  return [...byDigest.values()];
}

/**
 * Compute a deterministic retention plan for one snapshot.
 *
 * Eviction order: age rule first, then byte budget, oldest access first with
 * digest as a stable tie-break. Promotion and demotion are independent of
 * eviction and only touch objects that survive.
 */
export function planRetention(objects: TieredObject[], policy: RetentionPolicy, nowMs: number): RetentionPlan {
  if (policy.maxBytes !== undefined && (!Number.isFinite(policy.maxBytes) || policy.maxBytes < 0)) {
    throw new Error(`invalid maxBytes: expected a non-negative number, got ${String(policy.maxBytes)}`);
  }

  const unique = dedupe(objects);
  const ordered = [...unique].sort(
    (a, b) => a.lastAccessMs - b.lastAccessMs || (a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0),
  );

  const evicted = new Set<string>();
  if (policy.maxAgeMs !== undefined) {
    for (const item of ordered) {
      if (nowMs - item.lastAccessMs > policy.maxAgeMs) {
        evicted.add(item.digest);
      }
    }
  }

  const survivors = ordered.filter((item) => !evicted.has(item.digest));
  if (policy.maxBytes !== undefined) {
    let total = survivors.reduce((sum, item) => sum + item.sizeBytes, 0);
    for (const item of survivors) {
      if (total <= policy.maxBytes) break;
      evicted.add(item.digest);
      total -= item.sizeBytes;
    }
  }

  const kept = ordered.filter((item) => !evicted.has(item.digest));
  const promoteDigests: string[] = [];
  const demoteDigests: string[] = [];
  for (const item of kept) {
    const idle = nowMs - item.lastAccessMs;
    if (policy.promoteAfterMs !== undefined && idle <= policy.promoteAfterMs && item.tier !== 'hot') {
      promoteDigests.push(item.digest);
    }
    if (policy.demoteAfterMs !== undefined && idle > policy.demoteAfterMs && item.tier !== 'cold') {
      demoteDigests.push(item.digest);
    }
  }

  return {
    evictDigests: ordered.filter((item) => evicted.has(item.digest)).map((item) => item.digest),
    keepDigests: kept.map((item) => item.digest),
    promoteDigests,
    demoteDigests,
    totalBytes: kept.reduce((sum, item) => sum + item.sizeBytes, 0),
  };
}

/**
 * Apply a retention plan through an injected store. A missing port fails closed
 * with a named error rather than pretending the delete happened.
 */
export async function applyRetention(
  plan: RetentionPlan,
  store: ITieredObjectStore | undefined,
): Promise<RetentionApplyResult> {
  if (store === undefined) {
    throw new Error('E_CAPABILITY_GAP: tiered object store port is not registered');
  }
  const deletedDigests: string[] = [];
  const failedDigests: string[] = [];
  for (const digest of plan.evictDigests) {
    if (store.remove(digest)) {
      deletedDigests.push(digest);
    } else {
      failedDigests.push(digest);
    }
  }
  return { deletedDigests, failedDigests };
}

/** A planner that retains a policy across successive snapshots. */
export class RetentionPlanner {
  constructor(private readonly policy: RetentionPolicy) {}

  plan(objects: TieredObject[], nowMs: number): RetentionPlan {
    return planRetention(objects, this.policy, nowMs);
  }
}
