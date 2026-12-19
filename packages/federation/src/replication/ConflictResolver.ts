/**
 * ConflictResolver — Pluggable conflict resolution strategies.
 *
 * Strategies:
 *   - LWW (Last Writer Wins): Higher HLC wins; tiebreak by nodeId
 *   - CRDT Counter: PN-Counter merge (increment-only)
 *   - CRDT Set: Observed-Remove Set (OR-Set) merge
 *   - CRDT Map: Map of CRDT counters/sets
 *   - Custom: User-registered resolver per table/key
 *
 * AC 44.1 — LWW selects larger HLC timestamp
 * AC 44.2 — LWW tiebreak: equal HLC → larger nodeId wins
 * AC 44.3 — CRDT merge for counter/set/map
 * AC 44.4 — Custom resolver registration and dispatch
 */

import type { IHLCTimestamp } from '../interfaces/hlc/IHLCTimestamp';
import { compareHLC } from '../hlc/HLC';

export type ConflictStrategy = 'lww' | 'crdt-counter' | 'crdt-set' | 'crdt-map' | 'custom';

/** Strategies that need no registered resolver, and are therefore selectable as a policy. */
export type BuiltinConflictStrategy = Exclude<ConflictStrategy, 'custom'>;

/** The strategies `setTableStrategy` accepts, in documentation order. */
export const BUILTIN_CONFLICT_STRATEGIES: readonly BuiltinConflictStrategy[] = [
  'lww',
  'crdt-counter',
  'crdt-set',
  'crdt-map',
];

/**
 * The documented default applied when no custom resolver matches the key, no
 * table policy names its table, and the caller passed no explicit strategy.
 * LWW is a policy this constant states, not a branch an unknown value falls
 * into.
 */
export const DEFAULT_CONFLICT_STRATEGY: BuiltinConflictStrategy = 'lww';

/** Where a resolution's strategy came from: a table policy, the caller, or the default. */
export type StrategySource = 'table' | 'explicit' | 'default';

/** The decision `selectStrategy()` publishes for one key. */
export interface StrategySelection {
  strategy: ConflictStrategy;
  source: StrategySource;
  /** The table whose policy selected the strategy; present only when `source === 'table'`. */
  table?: string;
}

export interface ConflictValue {
  key: string;
  value: string;
  hlc: IHLCTimestamp;
  nodeId: string;
}

export interface ConflictResult {
  resolvedValue: string;
  strategyUsed: ConflictStrategy;
  loserNodeIds: string[];
  merged: boolean;
}

export type ConflictPredicate = {
  tableName?: string;
  keyPrefix?: string;
};

/**
 * Custom resolver function signature.
 */
export type CustomResolver = (key: string, local: ConflictValue, remote: ConflictValue) => Promise<ConflictResult>;

// ── CRDT Types ──

export interface CRDTCounterState {
  /** Per-node increments: nodeId → count */
  p: Record<string, number>;
  /** Per-node decrements (unused in PN-Counter, but reserved) */
  n: Record<string, number>;
}

export interface CRDTSetState {
  /** Element → unique tag for OR-Set semantics */
  elements: Record<string, string[]>;
  /** Tombstoned (element, tag) pairs */
  tombstones: Record<string, string[]>;
}

export interface CRDTMapState {
  counters: Map<string, CRDTCounterState>;
  sets: Map<string, CRDTSetState>;
}

export class ConflictResolver {
  private readonly localNodeId: string;
  /**
   * Resolvers are keyed in three separate namespaces, not by the bare token.
   * A table and a prefix that share a token (both "user") are two different
   * predicates; a single `Map<string, …>` keyed on the token made the second
   * registration silently overwrite the first, so unregistering one removed
   * the other. The kind prefix keeps them addressable independently.
   */
  private readonly customResolvers = new Map<
    string, // `${kind}:${token}` — "table:", "prefix:" or the fallback key
    { resolver: CustomResolver; predicate: ConflictPredicate; token: string }
  >();

  /**
   * Explicit per-table policy: table name → built-in strategy. A key belongs
   * to a table when it is `table` itself or starts with `table:` or `table/`,
   * the same boundary the custom-resolver predicate uses. Matching is by
   * longest table name so a more specific table always wins, independent of
   * registration order.
   */
  private readonly tableStrategies = new Map<string, BuiltinConflictStrategy>();

  constructor(localNodeId: string) {
    this.localNodeId = localNodeId;
  }

  /**
   * Select a built-in strategy for every key in `table`.
   *
   * Refuses an empty table name, `'custom'` (which needs a resolver predicate,
   * not a strategy token) and any strategy outside the built-in set, by name.
   */
  setTableStrategy(table: string, strategy: BuiltinConflictStrategy): void {
    if (typeof table !== 'string' || table.length === 0) {
      throw new Error('table name must be a non-empty string');
    }
    if ((strategy as ConflictStrategy) === 'custom') {
      throw new Error(
        `table "${table}" cannot select "custom": register a resolver with registerCustomResolver instead`,
      );
    }
    if (!BUILTIN_CONFLICT_STRATEGIES.includes(strategy as BuiltinConflictStrategy)) {
      throw new Error(`unknown conflict strategy "${String(strategy)}" for table "${table}"`);
    }
    this.tableStrategies.set(table, strategy);
  }

  /** Remove the policy for `table`, if one was set. */
  unsetTableStrategy(table: string): void {
    this.tableStrategies.delete(table);
  }

  /** The policy registered for `table`, or `undefined` when none is set. */
  getTableStrategy(table: string): BuiltinConflictStrategy | undefined {
    return this.tableStrategies.get(table);
  }

  /**
   * Decide which strategy a key is resolved under, and where that choice came
   * from. Order: longest matching table policy, then the caller's explicit
   * strategy, then `DEFAULT_CONFLICT_STRATEGY` — so LWW is the documented
   * default rather than a fall-through an unrecognised value happens to hit.
   */
  selectStrategy(key: string, explicit?: ConflictStrategy): StrategySelection {
    let best: { table: string; strategy: BuiltinConflictStrategy } | null = null;
    for (const [table, strategy] of this.tableStrategies) {
      if (ConflictResolver.matchesTable(key, table) && (best === null || table.length > best.table.length)) {
        best = { table, strategy };
      }
    }
    if (best !== null) {
      return { strategy: best.strategy, source: 'table', table: best.table };
    }
    if (explicit !== undefined) {
      return { strategy: explicit, source: 'explicit' };
    }
    return { strategy: DEFAULT_CONFLICT_STRATEGY, source: 'default' };
  }

  /** Namespace-qualified storage key; the token alone is not unique. */
  private static resolverKey(predicate: ConflictPredicate): string {
    if (predicate.tableName !== undefined) return `table:${predicate.tableName}`;
    if (predicate.keyPrefix !== undefined) return `prefix:${predicate.keyPrefix}`;
    return 'table:__fallback__';
  }

  /**
   * Register a custom resolver for a specific table or key prefix.
   * AC 44.4
   *
   * When a predicate names both a table and a prefix, the table takes the
   * storage key (matching the historical behaviour); the prefix is still
   * honoured by the matcher through the predicate it stores.
   */
  registerCustomResolver(predicate: ConflictPredicate, resolver: CustomResolver): void {
    const key = ConflictResolver.resolverKey(predicate);
    const token = predicate.tableName ?? predicate.keyPrefix ?? '__fallback__';
    this.customResolvers.set(key, { resolver, predicate, token });
  }

  /**
   * Unregister a custom resolver. Only the exact predicate is removed; a
   * resolver in a different namespace with the same token survives.
   */
  unregisterCustomResolver(predicate: ConflictPredicate): void {
    this.customResolvers.delete(ConflictResolver.resolverKey(predicate));
  }

  /**
   * Resolve a conflict between local and remote values.
   *
   * AC 44.1 — LWW selects larger HLC timestamp
   * AC 44.2 — LWW tiebreak: equal HLC → larger nodeId wins
   * AC 44.4 — Custom resolver takes priority when registered
   */
  async resolve(
    key: string,
    local: ConflictValue,
    remote: ConflictValue,
    defaultStrategy?: ConflictStrategy,
  ): Promise<ConflictResult> {
    // Check for custom resolver first (AC 44.4)
    const custom = this.findCustomResolver(key);
    if (custom) {
      const result = await custom(key, local, remote);
      return result;
    }

    const selection = this.selectStrategy(key, defaultStrategy);
    switch (selection.strategy) {
      case 'lww':
        return this.resolveLWW(key, local, remote);
      case 'crdt-counter':
        return this.resolveCRDTCounter(key, local, remote);
      case 'crdt-set':
        return this.resolveCRDTSet(key, local, remote);
      case 'crdt-map':
        return this.resolveCRDTMap(key, local, remote);
      default:
        // An explicit strategy outside the built-in set has always been read as
        // LWW; keeping that answer preserves the documented contract.
        return this.resolveLWW(key, local, remote);
    }
  }

  /**
   * LWW strategy: higher HLC wins. Tiebreak by nodeId.
   * AC 44.1, AC 44.2
   */
  private resolveLWW(key: string, local: ConflictValue, remote: ConflictValue): ConflictResult {
    const cmp = compareHLC(local.hlc, remote.hlc);

    if (cmp > 0) {
      // Local wins
      return {
        resolvedValue: local.value,
        strategyUsed: 'lww',
        loserNodeIds: [remote.nodeId],
        merged: false,
      };
    }

    if (cmp < 0) {
      // Remote wins
      return {
        resolvedValue: remote.value,
        strategyUsed: 'lww',
        loserNodeIds: [local.nodeId],
        merged: false,
      };
    }

    // Equal HLC → tiebreak by nodeId string comparison (AC 44.2)
    if (local.nodeId > remote.nodeId) {
      return {
        resolvedValue: local.value,
        strategyUsed: 'lww',
        loserNodeIds: [remote.nodeId],
        merged: false,
      };
    }

    return {
      resolvedValue: remote.value,
      strategyUsed: 'lww',
      loserNodeIds: [local.nodeId],
      merged: false,
    };
  }

  /**
   * CRDT Counter merge (PN-Counter semantics).
   * AC 44.3 — Concurrent increments → final counter = sum of all increments.
   *
   * For counter merge, we assume the value is a JSON-encoded CRDTCounterState.
   */
  private resolveCRDTCounter(key: string, local: ConflictValue, remote: ConflictValue): ConflictResult {
    let localState: CRDTCounterState;
    let remoteState: CRDTCounterState;

    try {
      localState = JSON.parse(local.value);
      remoteState = JSON.parse(remote.value);
    } catch {
      // Fallback to LWW if not valid CRDT state
      return this.resolveLWW(key, local, remote);
    }

    // Merge: max per-node P and N
    const mergedP = { ...localState.p };
    const mergedN = { ...localState.n };

    for (const [nodeId, count] of Object.entries(remoteState.p)) {
      mergedP[nodeId] = Math.max(mergedP[nodeId] ?? 0, count);
    }
    for (const [nodeId, count] of Object.entries(remoteState.n)) {
      mergedN[nodeId] = Math.max(mergedN[nodeId] ?? 0, count);
    }

    const resolvedValue = JSON.stringify({ p: mergedP, n: mergedN });

    const loserNodeIds: string[] = [];
    if (local.nodeId !== remote.nodeId) {
      loserNodeIds.push(local.nodeId, remote.nodeId);
    }

    return {
      resolvedValue,
      strategyUsed: 'crdt-counter',
      loserNodeIds,
      merged: true,
    };
  }

  /**
   * CRDT Set merge (OR-Set semantics).
   * AC 44.3
   */
  private resolveCRDTSet(key: string, local: ConflictValue, remote: ConflictValue): ConflictResult {
    let localState: {
      elements: Record<string, string[]>;
      tombstones: Record<string, string[]>;
    };
    let remoteState: {
      elements: Record<string, string[]>;
      tombstones: Record<string, string[]>;
    };

    try {
      localState = JSON.parse(local.value);
      remoteState = JSON.parse(remote.value);
    } catch {
      return this.resolveLWW(key, local, remote);
    }

    // Merge elements and tombstones
    const mergedElements: Record<string, string[]> = { ...localState.elements };
    const mergedTombstones: Record<string, string[]> = {
      ...localState.tombstones,
    };

    for (const [elem, tags] of Object.entries(remoteState.elements)) {
      const existing = mergedElements[elem] ?? [];
      mergedElements[elem] = [...new Set([...existing, ...tags])];
    }
    for (const [elem, tags] of Object.entries(remoteState.tombstones)) {
      const existing = mergedTombstones[elem] ?? [];
      mergedTombstones[elem] = [...new Set([...existing, ...tags])];
    }

    // Remove elements whose all tags are tombstoned
    for (const [elem, tags] of Object.entries(mergedTombstones)) {
      const activeTags = (mergedElements[elem] ?? []).filter((t) => !tags.includes(t));
      if (activeTags.length === 0) {
        delete mergedElements[elem];
      } else {
        mergedElements[elem] = activeTags;
      }
    }

    const resolvedValue = JSON.stringify({
      elements: mergedElements,
      tombstones: mergedTombstones,
    });

    return {
      resolvedValue,
      strategyUsed: 'crdt-set',
      loserNodeIds: [local.nodeId, remote.nodeId],
      merged: true,
    };
  }

  /**
   * CRDT Map merge — merges sub-CRDTs (counters and sets) recursively.
   * AC 44.3
   */
  private resolveCRDTMap(key: string, local: ConflictValue, remote: ConflictValue): ConflictResult {
    let localState: {
      counters: Record<string, CRDTCounterState>;
      sets: Record<string, CRDTSetState>;
    };
    let remoteState: {
      counters: Record<string, CRDTCounterState>;
      sets: Record<string, CRDTSetState>;
    };

    try {
      localState = JSON.parse(local.value);
      remoteState = JSON.parse(remote.value);
    } catch {
      return this.resolveLWW(key, local, remote);
    }

    // Merge counters
    const mergedCounters: Record<string, CRDTCounterState> = {
      ...localState.counters,
    };

    for (const [mapKey, remoteC] of Object.entries(remoteState.counters)) {
      const localC = mergedCounters[mapKey];
      if (!localC) {
        mergedCounters[mapKey] = remoteC;
        continue;
      }
      // Merge per-node P and N
      const mergedP = { ...localC.p };
      const mergedN = { ...localC.n };
      for (const [nodeId, count] of Object.entries(remoteC.p)) {
        mergedP[nodeId] = Math.max(mergedP[nodeId] ?? 0, count);
      }
      for (const [nodeId, count] of Object.entries(remoteC.n)) {
        mergedN[nodeId] = Math.max(mergedN[nodeId] ?? 0, count);
      }
      mergedCounters[mapKey] = { p: mergedP, n: mergedN };
    }

    // Merge sets
    const mergedSets: Record<string, CRDTSetState> = { ...localState.sets };
    for (const [mapKey, remoteS] of Object.entries(remoteState.sets)) {
      const localS = mergedSets[mapKey];
      if (!localS) {
        mergedSets[mapKey] = remoteS;
        continue;
      }
      // OR-Set merge within each sub-key (use Record<string, string[]> for JSON serialization)
      const mergedElements: Record<string, string[]> = { ...localS.elements };
      const mergedTombstones: Record<string, string[]> = {
        ...localS.tombstones,
      };

      for (const [elem, tags] of Object.entries(remoteS.elements)) {
        const existing = mergedElements[elem] ?? [];
        mergedElements[elem] = [...new Set([...existing, ...tags])];
      }
      for (const [elem, tags] of Object.entries(remoteS.tombstones)) {
        const existing = mergedTombstones[elem] ?? [];
        mergedTombstones[elem] = [...new Set([...existing, ...tags])];
      }

      // Apply tombstone removal
      for (const [elem, tombTags] of Object.entries(mergedTombstones)) {
        const activeTags = (mergedElements[elem] ?? []).filter((t) => !tombTags.includes(t));
        if (activeTags.length === 0) {
          delete mergedElements[elem];
        } else {
          mergedElements[elem] = activeTags;
        }
      }

      mergedSets[mapKey] = {
        elements: mergedElements,
        tombstones: mergedTombstones,
      };
    }

    const resolvedValue = JSON.stringify({
      counters: mergedCounters,
      sets: mergedSets,
    });

    return {
      resolvedValue,
      strategyUsed: 'crdt-map',
      loserNodeIds: [local.nodeId, remote.nodeId],
      merged: true,
    };
  }

  /**
   * Find a custom resolver for the given key. Selection is deterministic and
   * independent of registration order:
   *
   *   1. an exact table match wins (a table is a whole token, so `user` must
   *      not capture `users_archive`);
   *   2. the longest matching key prefix wins (a broad prefix must not shadow
   *      a more specific one that was registered earlier);
   *   3. a bare fallback matches anything, but only when nothing above did.
   *
   * The three tiers are separate so a fallback registered before a specific
   * resolver cannot intercept its keys — the defect this replaces returned
   * the first entry in insertion order, which was the fallback.
   */
  private findCustomResolver(key: string): CustomResolver | null {
    let fallback: CustomResolver | null = null;
    let bestPrefix: { length: number; resolver: CustomResolver } | null = null;
    let bestTable: { length: number; resolver: CustomResolver } | null = null;

    for (const [, entry] of this.customResolvers) {
      const { tableName, keyPrefix } = entry.predicate;
      if (!tableName && !keyPrefix) {
        fallback = entry.resolver;
        continue;
      }
      // A table names a whole token in `table:key` / `table/key` keys.
      // Without the boundary, `user` also matches `users_archive:1`. Two table
      // predicates can match one key (`user` and `user:1` for `user:1:2`), so
      // picking the first in map order made the result registration-order
      // dependent. Like prefixes, the most specific (longest) table wins —
      // deterministic and independent of registration order.
      if (tableName && ConflictResolver.matchesTable(key, tableName)) {
        if (bestTable === null || tableName.length > bestTable.length) {
          bestTable = { length: tableName.length, resolver: entry.resolver };
        }
      }
      if (keyPrefix && key.startsWith(keyPrefix) && (bestPrefix === null || keyPrefix.length > bestPrefix.length)) {
        bestPrefix = { length: keyPrefix.length, resolver: entry.resolver };
      }
    }

    if (bestTable !== null) return bestTable.resolver;
    if (bestPrefix !== null) return bestPrefix.resolver;
    return fallback;
  }

  /** Whether `key` addresses table `table` rather than a table sharing its prefix. */
  private static matchesTable(key: string, table: string): boolean {
    return key === table || key.startsWith(`${table}:`) || key.startsWith(`${table}/`);
  }
}
