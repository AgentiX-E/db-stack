/**
 * ShardManager — Full-featured shard lifecycle manager.
 *
 * Manages shard assignments, rebalancing after node add/remove,
 * and distributes shards across the cluster using any IShardStrategy.
 *
 * Key properties:
 *   - Event-driven: onShardAssigned / onShardRemoved callbacks
 *   - Strategy-agnostic: works with hash, range, or consistent-hashing
 *   - Replication-aware: tracks primary + replica assignments
 *   - Reentrant: safe for concurrent rebalance calls via internal lock
 */

import { EventEmitter } from 'events';
import pino from 'pino';
import { IShardManager } from '../interfaces/shard/IShardManager';
import { IShardStrategy } from '../interfaces/shard/IShardStrategy';
import { OperationResult } from '../interfaces/types';

const logger = pino({ name: 'ShardManager' });

// ── Internal Types ──────────────────────────────────────────

interface ShardEntry {
  shardId: string;
  nodeIds: string[];
  createdAt: number;
  updatedAt: number;
}

/** Called with the shard id and the nodes now holding it, after an assignment commits. */
export interface ShardAssignedCallback {
  (shardId: string, nodeIds: string[]): void;
}

/** Called with the shard id once it no longer has an assigned owner. */
export interface ShardRemovedCallback {
  (shardId: string): void;
}

// ── ShardManager Implementation ─────────────────────────────

export class ShardManager implements IShardManager {
  private strategy!: IShardStrategy;
  private shards = new Map<string, ShardEntry>();
  private onAssignedCallbacks: ShardAssignedCallback[] = [];
  private onRemovedCallbacks: ShardRemovedCallback[] = [];
  private initialized = false;
  private rebalancing = false;

  // ── Lifecycle ─────────────────────────────────────────────

  async initialize(strategy: IShardStrategy): Promise<OperationResult> {
    if (this.initialized) {
      return { success: false, error: 'ShardManager already initialized' };
    }
    this.strategy = strategy;
    this.initialized = true;
    return { success: true };
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.strategy) {
      throw new Error('ShardManager not initialized. Call initialize() first.');
    }
  }

  /**
   * The promise in docs/api-reference.md is that every OperationResult method
   * returns a result rather than throwing. Those methods check this guard and
   * return an error result; getStrategy() is the exception — it returns an
   * IShardStrategy, not an OperationResult, so it keeps the throwing check.
   */
  private _ready(): boolean {
    return this.initialized && this.strategy !== null;
  }

  getStrategy(): IShardStrategy {
    this.ensureInitialized();
    return this.strategy;
  }

  // ── Query ─────────────────────────────────────────────────

  async listShards(): Promise<OperationResult<string[]>> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }
    return { success: true, data: [...this.shards.keys()].sort() };
  }

  async getShardNodes(shardId: string): Promise<OperationResult<string[]>> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }
    const entry = this.shards.get(shardId);
    if (!entry) {
      return { success: false, error: `shard ${shardId} not found` };
    }
    return { success: true, data: [...entry.nodeIds] };
  }

  async getShardForKey(key: string): Promise<OperationResult<string>> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }
    // Delegate to strategy for mapping — uses a default total of existing shards
    const totalShards = this.shards.size || 1;
    return this.strategy.getShardForKey(key, totalShards);
  }

  async getDistribution(): Promise<OperationResult<Record<string, string[]>>> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }
    const dist: Record<string, string[]> = {};
    for (const [shardId, entry] of this.shards) {
      dist[shardId] = [...entry.nodeIds];
    }
    return { success: true, data: dist };
  }

  // ── Mutation ──────────────────────────────────────────────

  async assignShard(shardId: string, nodeIds: string[]): Promise<OperationResult> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }
    if (nodeIds.length === 0) {
      return { success: false, error: 'must assign at least one node' };
    }

    const existing = this.shards.get(shardId);
    const now = Date.now();

    if (existing) {
      existing.nodeIds = [...nodeIds];
      existing.updatedAt = now;
    } else {
      this.shards.set(shardId, {
        shardId,
        nodeIds: [...nodeIds],
        createdAt: now,
        updatedAt: now,
      });
    }

    // Fire assignment event. A throwing subscriber must not turn a committed
    // assignment into a rejected promise — every method returns an OperationResult.
    this._fireAssigned(shardId, nodeIds);

    return { success: true };
  }

  /** Notify subscribers of a committed assignment change, isolating each callback. */
  private _fireAssigned(shardId: string, nodeIds: string[]): void {
    for (const cb of this.onAssignedCallbacks) {
      try {
        cb(shardId, [...nodeIds]);
      } catch (err) {
        logger.error({ err, shardId }, 'Shard-assigned callback error');
      }
    }
  }

  async removeShard(shardId: string): Promise<OperationResult> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }
    if (!this.shards.has(shardId)) {
      return { success: false, error: `shard ${shardId} not found` };
    }
    this.shards.delete(shardId);

    for (const cb of this.onRemovedCallbacks) {
      try {
        cb(shardId);
      } catch (err) {
        logger.error({ err, shardId }, 'Shard-removed callback error');
      }
    }
    return { success: true };
  }

  // ── Rebalance ─────────────────────────────────────────────

  async rebalance(nodeIds: string[]): Promise<OperationResult> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }

    if (this.rebalancing) {
      return { success: false, error: 'rebalance already in progress' };
    }
    this.rebalancing = true;

    try {
      const shardIds = [...this.shards.keys()];
      if (shardIds.length === 0) {
        return { success: true };
      }

      const currentDist: Record<string, string[]> = {};
      for (const [id, entry] of this.shards) {
        currentDist[id] = entry.nodeIds;
      }

      const result = await this.strategy.computeAssignments(shardIds, nodeIds, currentDist);

      if (!result.success || !result.data) {
        return { success: false, error: result.error ?? 'strategy failed' };
      }

      // Apply new distribution. Every committed reassignment fires the same
      // onShardAssigned event as assignShard — topology changes are assignment
      // changes (IShardManager: "fires when shard assignments change").
      for (const [shardId, newNodeIds] of Object.entries(result.data)) {
        const entry = this.shards.get(shardId);
        if (entry) {
          const changed =
            entry.nodeIds.length !== newNodeIds.length || entry.nodeIds.some((id, i) => id !== newNodeIds[i]);
          entry.nodeIds = [...newNodeIds];
          entry.updatedAt = Date.now();
          if (changed) this._fireAssigned(shardId, newNodeIds);
        }
      }

      return { success: true };
    } finally {
      this.rebalancing = false;
    }
  }

  async addNode(nodeId: string): Promise<OperationResult> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }

    const currentDist: Record<string, string[]> = {};
    for (const [id, entry] of this.shards) {
      currentDist[id] = entry.nodeIds;
    }

    const result = await this.strategy.onNodeAdded(nodeId, currentDist, 3);
    if (!result.success || !result.data) {
      return { success: false, error: result.error ?? 'addNode failed' };
    }

    for (const [shardId, newNodeIds] of Object.entries(result.data)) {
      const entry = this.shards.get(shardId);
      if (entry) {
        const changed =
          entry.nodeIds.length !== newNodeIds.length || entry.nodeIds.some((id, i) => id !== newNodeIds[i]);
        entry.nodeIds = [...newNodeIds];
        entry.updatedAt = Date.now();
        if (changed) this._fireAssigned(shardId, newNodeIds);
      }
    }

    return { success: true };
  }

  async removeNode(nodeId: string): Promise<OperationResult> {
    if (!this._ready()) {
      return { success: false, error: 'ShardManager not initialized. Call initialize() first.' };
    }

    const currentDist: Record<string, string[]> = {};
    for (const [id, entry] of this.shards) {
      currentDist[id] = entry.nodeIds;
    }

    const result = await this.strategy.onNodeRemoved(nodeId, currentDist, 3);
    if (!result.success || !result.data) {
      return { success: false, error: result.error ?? 'removeNode failed' };
    }

    for (const [shardId, newNodeIds] of Object.entries(result.data)) {
      const entry = this.shards.get(shardId);
      if (entry) {
        const changed =
          entry.nodeIds.length !== newNodeIds.length || entry.nodeIds.some((id, i) => id !== newNodeIds[i]);
        entry.nodeIds = [...newNodeIds];
        entry.updatedAt = Date.now();
        if (changed) this._fireAssigned(shardId, newNodeIds);
      }
    }

    return { success: true };
  }

  // ── Events ────────────────────────────────────────────────

  onShardAssigned(callback: ShardAssignedCallback): void {
    this.onAssignedCallbacks.push(callback);
  }

  onShardRemoved(callback: ShardRemovedCallback): void {
    this.onRemovedCallbacks.push(callback);
  }

  // ── Diagnostics ───────────────────────────────────────────

  /** Get the total number of shards managed. */
  getShardCount(): number {
    return this.shards.size;
  }

  /** Check if a shard exists. */
  hasShard(shardId: string): boolean {
    return this.shards.has(shardId);
  }

  /** Get creation timestamp for a shard. */
  getShardAge(shardId: string): number | null {
    const entry = this.shards.get(shardId);
    return entry ? Date.now() - entry.createdAt : null;
  }
}
