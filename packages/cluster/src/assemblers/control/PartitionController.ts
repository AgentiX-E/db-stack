/**
 * PartitionController — the operator-facing half of link cutting (C-17 / C-18).
 *
 * `PeerFilter` says *what* is cut; this says *why*, *for how long*, and *which
 * name the caller used*. The split is deliberate: the transport must be able to
 * answer "is this peer blocked?" in a hot path without allocating, while the
 * registry has to hold timers, resolve names to raft ids, and answer "what is
 * still cut, and by which request".
 *
 * Four decisions are worth stating, because each replaces a shape that would have
 * been simpler and wrong:
 *
 *   1. **A partition is a union, not a mapping.** Cutting peer 2 in request A and
 *      peer 3 in request B, then deleting A, must leave peer 3 cut. The filter is
 *      therefore recomputed from the live requests rather than mutated by each
 *      call, and `blockedByGroup` is the record of what the previous union was —
 *      without it, deleting one request cannot know which peers were only cut by
 *      it.
 *   2. **A refusal creates nothing.** One unknown name in `targets` fails the whole
 *      request: a partition that silently cut two of three named peers would be
 *      reported as applied while the third link carries the traffic the operator
 *      meant to stop.
 *   3. **Expiry is a timer, not a field.** `durationMs` is enforced when it
 *      elapses, so a caller that never sends DELETE still gets its links back, and
 *      `list()` reports what is cut now rather than what was requested once.
 *   4. **Self is refused here.** Raft never sends to itself, so a request naming
 *      this node would "succeed" and cut nothing — the one outcome a drill must
 *      never produce.
 *
 * @module @agentix-e/db-cluster
 */

import type { PartitionSeam } from '../../consensus/transport/PeerFilter.js';

/** One member of a group, as the caller names it and as Raft addresses it. */
export interface PartitionMember {
  readonly id: number;
  readonly name: string;
}

/** What a group looks like at the moment a partition is requested. */
export interface PartitionTopology {
  readonly self: PartitionMember;
  readonly members: readonly PartitionMember[];
}

export type { PartitionSeam };

export interface PartitionControllerOptions {
  /** The group's membership, or `null` when this node does not serve it. */
  readonly topologyOf: (groupId: string) => Promise<PartitionTopology | null>;
  /** The group's partition seam, or `null` when its transport cannot cut links. */
  readonly seamOf: (groupId: string) => PartitionSeam | null;
  /** Identifier source; defaults to a process-local counter. */
  readonly nextId?: () => string;
}

/** A partition that is cut right now. */
export interface PartitionView {
  readonly partitionId: string;
  readonly groupId: string;
  readonly peerIds: readonly number[];
  readonly peerNames: readonly string[];
  /** Epoch milliseconds, or `null` when the request asked for no expiry. */
  readonly expiresAt: number | null;
}

/** The answer to an injection request. */
export interface PartitionInjection {
  readonly partitionId: string;
  /** Whether a filter is installed because of this request. */
  readonly applied: boolean;
  /** What happened, in the caller's terms. */
  readonly detail: string;
}

interface PartitionRecord extends PartitionView {
  readonly timer: ReturnType<typeof setTimeout> | null;
}

export class PartitionController {
  private readonly records = new Map<string, PartitionRecord>();
  /** Peer ids this controller has cut, per group — the previous union. */
  private readonly blockedByGroup = new Map<string, Set<number>>();
  private counter = 0;

  constructor(private readonly options: PartitionControllerOptions) {}

  /** Everything cut right now, ordered by partition id. */
  list(): PartitionView[] {
    return [...this.records.values()]
      .map(({ timer: _timer, ...view }) => view)
      .sort((left, right) => (left.partitionId < right.partitionId ? -1 : 1));
  }

  /**
   * Cut `targets` (caller names) away from `groupId`'s traffic.
   *
   * Never throws for a request it can refuse: the four refusals — unknown group,
   * no seam, unknown name, self — are answers about the request, and a control
   * plane that turned them into a 500 would make the operator read a server fault
   * where the message was "this node does not serve that group".
   */
  async inject(groupId: string, targets: readonly string[], durationMs?: number): Promise<PartitionInjection> {
    const partitionId = this.options.nextId?.() ?? `partition-${++this.counter}`;
    const topology = await this.options.topologyOf(groupId);
    if (topology === null) {
      return { partitionId, applied: false, detail: `this node does not serve group ${groupId}` };
    }
    const seam = this.options.seamOf(groupId);
    if (seam === null) {
      return {
        partitionId,
        applied: false,
        detail: `group ${groupId} has no peer filter on this node (its transport owns the sockets elsewhere)`,
      };
    }
    if (targets.length === 0) {
      return { partitionId, applied: false, detail: 'no targets were named, so nothing would be cut' };
    }

    const byName = new Map(topology.members.map((member) => [member.name, member.id]));
    const unknown = targets.filter((target) => !byName.has(target));
    if (unknown.length > 0) {
      const known = topology.members.map((member) => member.name).join(',');
      return {
        partitionId,
        applied: false,
        detail: `unknown target(s) ${unknown.join(',')}; this node's members are ${known}`,
      };
    }

    const peerIds = [...new Set(targets.map((target) => byName.get(target)!))];
    if (peerIds.includes(topology.self.id)) {
      return {
        partitionId,
        applied: false,
        detail: `target ${topology.self.name} is this node; Raft never sends to itself, so cutting it would cut nothing`,
      };
    }

    const expiresAt = durationMs === undefined ? null : Date.now() + Math.max(0, durationMs);
    const timer =
      durationMs === undefined
        ? null
        : setTimeout(
            () => {
              this.remove(partitionId);
            },
            Math.max(0, durationMs),
          );

    // A partition must never keep a process alive: an unref'd timer is the
    // difference between a drill and a test that hangs on exit.
    if (timer !== null && typeof timer.unref === 'function') timer.unref();

    this.records.set(partitionId, {
      partitionId,
      groupId,
      peerIds,
      peerNames: targets,
      expiresAt,
      timer,
    });
    this.recompute(groupId, seam);

    return {
      partitionId,
      applied: true,
      detail:
        `cut ${peerIds.length} link(s) on group ${groupId}` +
        (expiresAt === null ? '' : ` until ${new Date(expiresAt).toISOString()}`),
    };
  }

  /** Lift a partition. Returns whether it existed. */
  remove(partitionId: string): boolean {
    const record = this.records.get(partitionId);
    if (!record) return false;
    if (record.timer !== null) clearTimeout(record.timer);
    this.records.delete(partitionId);

    const seam = this.options.seamOf(record.groupId);
    if (seam !== null) this.recompute(record.groupId, seam);
    return true;
  }

  /** Clear every partition and its timer. Used on shutdown and by tests. */
  dispose(): void {
    for (const record of this.records.values()) {
      if (record.timer !== null) clearTimeout(record.timer);
    }
    for (const [groupId, peerIds] of this.blockedByGroup) {
      const seam = this.options.seamOf(groupId);
      if (seam === null) continue;
      for (const peerId of peerIds) seam.filter.unblock(peerId);
      seam.apply();
    }
    this.records.clear();
    this.blockedByGroup.clear();
  }

  /**
   * Rewrite one group's filter so it equals the union of that group's requests.
   *
   * The diff, not the set, is what the filter receives: `block()` on a peer that is
   * already blocked would bump the filter's version and make a reader believe the
   * partition was re-applied, and `unblock()` on a peer that was never blocked
   * would make a *lift* look like a change.
   */
  private recompute(groupId: string, seam: PartitionSeam): void {
    // One map, not a set plus a lookup: every id in the union has a reason by
    // construction, so there is no "blocked but unattributed" state to fall back
    // from — and no branch that can only be taken when the two structures disagree.
    const next = new Map<number, string>();
    for (const record of this.records.values()) {
      if (record.groupId !== groupId) continue;
      for (const peerId of record.peerIds) {
        if (!next.has(peerId)) next.set(peerId, `partition ${record.partitionId}`);
      }
    }

    const previous = this.blockedByGroup.get(groupId) ?? new Set<number>();
    for (const [peerId, reason] of next) {
      if (!previous.has(peerId)) seam.filter.block(peerId, reason);
    }
    for (const peerId of previous) {
      if (!next.has(peerId)) seam.filter.unblock(peerId);
    }
    this.blockedByGroup.set(groupId, new Set(next.keys()));
    seam.apply();
  }
}
