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
  /**
   * The caller's clock, as the caller states it. It is **not** used to derive a
   * bound: a duration is judged on this node's clock (see
   * {@link FollowerReadBarrierOptions.now}). What it is used for is the skew, which
   * the witness reports so a caller can see its own drift instead of paying for it.
   */
  nowMs?: number;
  /** Maximum tolerated staleness, measured from this node's clock. */
  maxStaleMs?: number;
}

/** Construction options for {@link FollowerReadBarrier}. */
export interface FollowerReadBarrierOptions {
  /**
   * This node's clock in epoch milliseconds.
   *
   * The node judges with the clock it holds, because that is the only clock the
   * proof is stamped by: `closedTimestamp` comes from this process's own tracker, so
   * a bound derived from a remote process's `Date.now` compares two machines that
   * nothing has related. Injected so a suite can state an instant rather than wait
   * for one; a live host leaves it at `Date.now`.
   */
  readonly now?: () => number;
}

/**
 * The numbers that decided a verdict, present whenever the decision compared any.
 *
 * A refusal carries them too: "closedTs below requiredTs" is a claim, and a caller
 * that cannot see the two numbers cannot tell a node that judged it stale from one
 * that judged it on a different clock. The cases that carry no witness are the ones
 * with nothing to compare — no signal, no bound.
 */
export interface FollowerReadWitness {
  readIndex?: number;
  quorumConfirmed?: boolean;
  appliedIndex?: number;
  closedTs?: number;
  requiredTs?: number;
  /**
   * This node's instant when the bound was judged — the clock `requiredTs` was
   * derived from. Absent in `strong` mode, which never consults a clock.
   */
  nowMs?: number;
  /**
   * The caller's stated clock minus this node's, when the frame carried one.
   *
   * Reported rather than acted on: the verdict is already independent of it, and a
   * consumer that can see its own drift can correct it at the source instead of
   * discovering it as a freshness it did not ask for.
   */
  clockSkewMs?: number;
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
  /** This node's clock, and the only one a duration is measured on. */
  private readonly now: () => number;

  constructor(
    private readonly signals: IFollowerReadSignals,
    options: FollowerReadBarrierOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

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

    // A required timestamp is either stated explicitly or derived from *this* node's
    // clock and a stale window. The caller's `nowMs` is deliberately not an input to
    // the derivation: the proof this is compared against is stamped by this node's
    // tracker, and a bound converted with a foreign clock is a different bound per
    // client — silently, with nothing in the answer that says so. Measured on
    // `0971a777`: a caller 5 s behind the node was served a 3 s-old proof under a
    // 500 ms bound, and a caller 5 s ahead was refused a 5 s bound for the same proof.
    const nodeNow = this.now();
    const requiredTs = request.minTs ?? (request.maxStaleMs !== undefined ? nodeNow - request.maxStaleMs : undefined);
    if (requiredTs === undefined) {
      return {
        ...base,
        reason: 'E_CAPABILITY_GAP',
        detail: 'bounded_stale requires minTs or maxStaleMs',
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
    // The clock the bound was judged on, plus the caller's drift if it stated one.
    // Both are reported on the refusal as well as on the verdict, because a caller
    // refused because of its own clock needs the same number to understand why.
    const clocks: Pick<FollowerReadWitness, 'nowMs' | 'clockSkewMs'> = {
      nowMs: nodeNow,
      ...(request.nowMs === undefined ? {} : { clockSkewMs: request.nowMs - nodeNow }),
    };
    if (closedTs < requiredTs) {
      return {
        ...base,
        reason: 'E_STALE_BOUND_EXCEEDED',
        detail:
          `closedTs=${closedTs} below requiredTs=${requiredTs}` +
          (request.maxStaleMs !== undefined ? ` (maxStaleMs=${request.maxStaleMs} from nodeNow=${nodeNow})` : ''),
        witness: { closedTs, requiredTs, ...clocks },
      };
    }
    return {
      ...base,
      allowed: true,
      witness: { closedTs, requiredTs, ...clocks },
    };
  }
}
