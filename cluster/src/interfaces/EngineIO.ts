/**
 * Engine-neutral I/O seams for the cluster middleware.
 *
 * The middleware replicates and routes bytes; it does not know what a row, a
 * SQL statement or a PostgreSQL port is. An engine that wants to serve reads
 * or forward writes installs callbacks here. Everything crossing these seams
 * is opaque to the cluster, so the same middleware serves a document store, a
 * key/value engine, or a relational engine without a code change.
 */

import type { ApplyEntry } from './IShardReplica';

/** An encoded read request. The cluster passes it through untouched. */
export type EngineReadRequest = Buffer;

/** An encoded read response. The cluster passes it through untouched. */
export type EngineReadResponse = Buffer;

/** Evaluate a read against the applied state of one shard. */
export type EngineReadHandler = (request: EngineReadRequest) => Promise<EngineReadResponse>;

/**
 * Deliver a whole committed entry to the leader over the engine's own
 * transport. The middleware does not inspect `entry.data`: an engine may carry
 * SQL, a protobuf command or arbitrary bytes.
 */
export type EntryForwardHandler = (shardId: number, leaderId: number, entry: ApplyEntry) => Promise<void>;

/**
 * Answer whether a Raft leader id denotes this node, without consulting a
 * PostgreSQL port. Installed by engines whose peer identity is not a port.
 */
export type LeaderLocalityResolver = (leaderId: number) => boolean;

/** The callbacks an engine installs to replace the legacy SQL/PG path. */
export interface EngineIOHooks {
  read?: EngineReadHandler;
  forward?: EntryForwardHandler;
  isLocalLeader?: LeaderLocalityResolver;
}
