/**
 * Engine-agnostic follower read barrier for Multi-Raft groups.
 *
 * A replica may only serve a read when the host can prove, through injected
 * signals, that the read is safe. Two modes are supported:
 *
 *   strong        the group's leader ReadIndex must be confirmed by quorum and
 *                 the serving replica's appliedIndex must have caught up to it;
 *                 a lagging replica is refused with `E_FOLLOWER_BEHIND`.
 *
 *   bounded_stale the group's closed timestamp must cover the query's required
 *                 timestamp; no ReadIndex round trip is needed.
 *
 * The barrier compares numbers only. It knows no Raft internals, no SQL and no
 * storage engine — every signal is supplied by the host through
 * {@link IFollowerReadSignals}. With a missing signal the gate refuses by name
 * (`E_CAPABILITY_GAP` / `E_NO_CLOSED_TS`); it never serves optimistically.
 */

/** Read safety mode requested for one follower read. */
export type ReadMode = 'strong' | 'bounded_stale';

/** Stable, named refusal reasons. These are wire values, not free text. */
export type FollowerReadRejectReason =
  'E_FOLLOWER_BEHIND' | 'E_QUORUM_UNCONFIRMED' | 'E_STALE_BOUND_EXCEEDED' | 'E_NO_CLOSED_TS' | 'E_CAPABILITY_GAP';

/** A leader ReadIndex observation and whether a quorum confirmed it. */
export interface ReadIndexObservation {
  /** The committed index the leader proposed for this read. */
  index: number;
  /** True once a quorum has confirmed the leader is still leader. */
  quorumConfirmed: boolean;
}

/**
 * The signal port. Every method is optional and may be synchronous or async,
 * so any consensus implementation can adapt to it. `undefined` means "no
 * signal", which the barrier treats as a named refusal rather than a green
 * light.
 */
export interface IFollowerReadSignals {
  readIndex?(groupId: string): ReadIndexObservation | undefined | Promise<ReadIndexObservation | undefined>;
  appliedIndex?(groupId: string, nodeId: string): number | undefined | Promise<number | undefined>;
  closedTimestamp?(groupId: string): number | undefined | Promise<number | undefined>;
}

/** One follower-read decision request. All values are host-supplied. */
export interface FollowerReadRequest {
  /** Correlates the decision with the caller's query. */
  queryId: string;
  /** The consensus group being read. */
  groupId: string;
  /** The replica that would serve the read. */
  nodeId: string;
  /** The required safety mode. */
  mode: ReadMode;
  /** Explicit minimum timestamp for `bounded_stale`; overrides the stale window. */
  minTs?: number;
  /** Wall clock now, used with `maxStaleMs` to derive a required timestamp. */
  nowMs?: number;
  /** Maximum tolerated staleness; used when `minTs` is absent. */
  maxStaleMs?: number;
}

/** The numbers that decided a verdict, present only when the read is allowed. */
export interface FollowerReadWitness {
  readIndex?: number;
  quorumConfirmed?: boolean;
  appliedIndex?: number;
  closedTs?: number;
  requiredTs?: number;
}

/** The decision made for one follower read. */
export interface FollowerReadVerdict {
  queryId: string;
  mode: ReadMode;
  allowed: boolean;
  reason?: FollowerReadRejectReason;
  detail?: string;
  witness?: FollowerReadWitness;
}

/**
 * Decide whether a follower read is safe. Pure with respect to the caller's
 * state: it reads signals and returns a verdict, never mutating a group.
 */
export class FollowerReadBarrier {
  constructor(private readonly signals: IFollowerReadSignals) {}

  async decide(request: FollowerReadRequest): Promise<FollowerReadVerdict> {
    return request.mode === 'strong' ? this.decideStrong(request) : this.decideBoundedStale(request);
  }

  private async decideStrong(request: FollowerReadRequest): Promise<FollowerReadVerdict> {
    const base: FollowerReadVerdict = {
      queryId: request.queryId,
      mode: 'strong',
      allowed: false,
    };
    const readIndex = await this.signals.readIndex?.(request.groupId);
    if (readIndex === undefined) {
      return {
        ...base,
        reason: 'E_CAPABILITY_GAP',
        detail: `no readIndex signal for group ${request.groupId}`,
      };
    }
    if (!readIndex.quorumConfirmed) {
      return {
        ...base,
        reason: 'E_QUORUM_UNCONFIRMED',
        detail: `readIndex=${readIndex.index} for group ${request.groupId} lacks quorum confirmation`,
      };
    }
    const appliedIndex = await this.signals.appliedIndex?.(request.groupId, request.nodeId);
    if (appliedIndex === undefined || appliedIndex < readIndex.index) {
      return {
        ...base,
        reason: 'E_FOLLOWER_BEHIND',
        detail: `appliedIndex=${String(appliedIndex)} below readIndex=${readIndex.index} on node ${request.nodeId}`,
      };
    }
    return {
      ...base,
      allowed: true,
      witness: {
        readIndex: readIndex.index,
        quorumConfirmed: true,
        appliedIndex,
      },
    };
  }

  private async decideBoundedStale(request: FollowerReadRequest): Promise<FollowerReadVerdict> {
    const base: FollowerReadVerdict = {
      queryId: request.queryId,
      mode: 'bounded_stale',
      allowed: false,
    };

    // A required timestamp is either stated explicitly or derived from a wall
    // clock and a stale window. Without either there is no bound to prove.
    const requiredTs =
      request.minTs ??
      (request.nowMs !== undefined && request.maxStaleMs !== undefined
        ? request.nowMs - request.maxStaleMs
        : undefined);
    if (requiredTs === undefined) {
      return {
        ...base,
        reason: 'E_CAPABILITY_GAP',
        detail: 'bounded_stale requires minTs or nowMs together with maxStaleMs',
      };
    }

    const closedTs = await this.signals.closedTimestamp?.(request.groupId);
    if (closedTs === undefined) {
      return {
        ...base,
        reason: 'E_NO_CLOSED_TS',
        detail: `no closed timestamp signal for group ${request.groupId}`,
      };
    }
    if (closedTs < requiredTs) {
      return {
        ...base,
        reason: 'E_STALE_BOUND_EXCEEDED',
        detail:
          `closedTs=${closedTs} below requiredTs=${requiredTs}` +
          (request.maxStaleMs !== undefined ? ` (maxStaleMs=${request.maxStaleMs})` : ''),
      };
    }
    return {
      ...base,
      allowed: true,
      witness: { closedTs, requiredTs },
    };
  }
}
