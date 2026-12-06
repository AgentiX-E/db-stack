/**
 * Node-pair coalesced liveness batches.
 *
 * Per-group liveness probes cost O(groups) RPCs per tick, which becomes the
 * dominant coordination cost in a Multi-Raft cluster. This module batches
 * heartbeats on ordered node pairs instead: there are exactly n*(n-1) ordered
 * pairs for n nodes, so the batch count is O(1) in the number of groups. Each
 * node contributes the tuples it owns to the (n-1) pairs that start at it; the
 * receiver demultiplexes by group id.
 *
 * Pure data transformation: no sockets, no timer, no engine dependency. The
 * wire shape is deliberately unchanged — a batch is just an array of tuples.
 */

/** One group's liveness tuple carried in a heartbeat. */
export interface HeartbeatTuple {
  groupId: string;
  term: number;
  commitIndex: number;
  token: string;
  /** Populated by {@link batchHeartbeats} when the tuple is placed on a pair. */
  from?: string;
  /** Populated by {@link batchHeartbeats} when the tuple is placed on a pair. */
  to?: string;
}

/** A coalesced batch sent on one ordered node pair. */
export interface NodePairBatch {
  from: string;
  to: string;
  tuples: HeartbeatTuple[];
}

/** The latest authoritative tuple for one group after demultiplexing. */
export interface GroupLivenessView {
  term: number;
  commitIndex: number;
  token: string;
}

/**
 * Build the ordered-pair batches for a tick. There is one batch per ordered
 * `(from, to)` pair regardless of how many group tuples exist; every tuple is
 * placed on the (n-1) pairs originating at its assigned source node.
 */
export function batchHeartbeats(nodeCount: number, tuples: HeartbeatTuple[]): NodePairBatch[] {
  if (!Number.isSafeInteger(nodeCount) || nodeCount < 1) {
    throw new Error(`invalid node count: expected a positive integer, got ${String(nodeCount)}`);
  }
  if (nodeCount < 2) return [];

  const batches: NodePairBatch[] = [];
  for (let from = 0; from < nodeCount; from += 1) {
    for (let to = 0; to < nodeCount; to += 1) {
      if (from === to) continue;
      batches.push({ from: `n${from}`, to: `n${to}`, tuples: [] });
    }
  }

  for (const [i, tuple] of tuples.entries()) {
    const sourceName = `n${i % nodeCount}`;
    for (const batch of batches) {
      if (batch.from !== sourceName) continue;
      batch.tuples.push({ ...tuple, from: batch.from, to: batch.to });
    }
  }
  return batches;
}

/**
 * Reassemble per-group liveness from a set of pair batches.
 *
 * `knownGroups` maps a group id to its configured replication factor (only the
 * key set is used here; the value documents the group's membership size). A
 * tuple for an unknown group, or two conflicting tuples at the same commit
 * index for one group, are rejected by name rather than silently dropped.
 */
export function demultiplex(
  batches: NodePairBatch[],
  knownGroups: Record<string, number>,
): Map<string, GroupLivenessView> {
  const view = new Map<string, GroupLivenessView>();
  const seenAt = new Map<string, { term: number; token: string }>();

  for (const batch of batches) {
    for (const tuple of batch.tuples) {
      if (!Object.prototype.hasOwnProperty.call(knownGroups, tuple.groupId)) {
        throw new Error(`unknown group: ${tuple.groupId}`);
      }
      const current = view.get(tuple.groupId);
      if (current === undefined || tuple.commitIndex > current.commitIndex) {
        view.set(tuple.groupId, {
          term: tuple.term,
          commitIndex: tuple.commitIndex,
          token: tuple.token,
        });
        seenAt.set(tuple.groupId, { term: tuple.term, token: tuple.token });
        continue;
      }
      if (tuple.commitIndex === current.commitIndex) {
        const seen = seenAt.get(tuple.groupId);
        if (seen !== undefined && (seen.term !== tuple.term || seen.token !== tuple.token)) {
          throw new Error(`conflicting tuple for group ${tuple.groupId} at index ${tuple.commitIndex}`);
        }
      }
    }
  }
  return view;
}
