/**
 * EngineWriteRouter — routes follower writes to the shard leader.
 *
 * The middleware knows which Raft id leads a shard and which group this node
 * owns; it does not know how an engine reaches another node. The `forward`
 * callback is the only transport. Without one, a follower refuses with a named
 * error instead of guessing a protocol or a query dialect, and an entry that
 * does arrive through the callback crosses the seam unchanged.
 *
 * @module engines/EngineWriteRouter
 */

import type { ApplyEntry } from '../interfaces/IShardReplica';
import type { EngineIOHooks } from '../interfaces/EngineIO';

/** The Raft group operations write routing depends on. */
export interface RoutedGroup {
  isLeader(): Promise<boolean>;
  getLeader(): Promise<number | null | undefined>;
  propose(entry: any): Promise<unknown>;
  proposeBatch(entries: any[]): Promise<unknown>;
}

/** Everything the router reads from its owning manager. */
export interface EngineWriteRouterDeps {
  /** The hooks currently installed by the engine. */
  hooks: () => EngineIOHooks;
  /** The group this node holds for a shard, when it holds one. */
  group: (shardId: number) => RoutedGroup | undefined;
  /** The local Raft id for a shard; used when no locality resolver is installed. */
  localRaftId: (shardId: number) => number | undefined;
}

export class EngineWriteRouter {
  constructor(private readonly deps: EngineWriteRouterDeps) {}

  /** Whether the engine installed a forward callback. */
  hasForward(): boolean {
    return this.deps.hooks().forward !== undefined;
  }

  /**
   * Whether `leaderId` denotes this node for `shardId`: the engine's resolver
   * when one is installed, otherwise the group's own local raft id.
   */
  isLocalLeader(shardId: number, leaderId: number): boolean {
    const resolver = this.deps.hooks().isLocalLeader;
    if (resolver) return resolver(leaderId);
    return this.deps.localRaftId(shardId) === leaderId;
  }

  /**
   * Hand one entry to the engine's forward callback, or propose it locally
   * when the leader is this node. The entry crosses unchanged.
   */
  async forwardEntry(shardId: number, entry: unknown): Promise<void> {
    const group = this.deps.group(shardId);
    if (!group) {
      throw new Error(`RaftGroup for shard ${shardId} not found on this node`);
    }
    const leaderId = await group.getLeader();
    if (!leaderId) {
      throw new Error(`This node is not the Raft leader for shard ${shardId} (no leader known)`);
    }
    if (this.isLocalLeader(shardId, leaderId)) {
      await group.propose(entry);
      return;
    }
    const forward = this.deps.hooks().forward;
    if (!forward) {
      throw new Error(`This node is not the Raft leader for shard ${shardId} (no forward hook installed)`);
    }
    await forward(shardId, leaderId, entry as ApplyEntry);
  }

  /** Decode a string-encoded entry and route the entry it names. */
  async forwardString(shardId: number, entryStr: string): Promise<void> {
    await this.forwardEntry(shardId, JSON.parse(entryStr));
  }

  /**
   * Route a batch the middleware does not interpret: when this node leads, the
   * batch is proposed as one entry; otherwise each entry is handed to the
   * forward callback untouched and in order.
   */
  async forwardBatch(shardId: number, entries: unknown[]): Promise<void> {
    const group = this.deps.group(shardId);
    if (!group) {
      throw new Error(`RaftGroup for shard ${shardId} not found on this node`);
    }
    const leaderId = await group.getLeader();
    if (!leaderId) {
      throw new Error(`This node is not the Raft leader for shard ${shardId} (no leader known)`);
    }
    if (this.isLocalLeader(shardId, leaderId)) {
      await group.proposeBatch(entries);
      return;
    }
    const forward = this.deps.hooks().forward;
    if (!forward) {
      throw new Error(`This node is not the Raft leader for shard ${shardId} (no forward hook installed)`);
    }
    for (const entry of entries) {
      await forward(shardId, leaderId, entry as ApplyEntry);
    }
  }
}
