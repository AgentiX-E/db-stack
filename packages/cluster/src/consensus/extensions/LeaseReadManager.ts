/**
 * LeaseReadManager — Leader Lease Optimization for Linearizable Reads
 *
 * If the leader has received heartbeat responses from a quorum within a
 * configurable lease period (`leaseMs`), it can serve linearizable reads
 * without the extra quorum round-trip required by the full ReadIndex protocol.
 *
 * This implements the "Leader Lease" optimization described in the Raft
 * extended paper (Section 6.4.1) and used by etcd and other production systems.
 *
 * Safety: The lease is only valid if the clock skew between nodes is bounded
 * and the leader can guarantee no other node will become leader during the
 * lease period.
 *
 * Usage:
 *   const leaseMgr = new LeaseReadManager(500);
 *   // On receiving quorum heartbeat ack:
 *   leaseMgr.onQuorumHeartbeatAck();
 *   // Before serving a read:
 *   if (leaseMgr.isLeaseValid()) {
 *     return localRead(); // safe linearizable read
 *   }
 *   // Otherwise fall back to ReadIndex protocol
 */

import { createMonotonicClock, type MonotonicClock, type MonotonicClockOptions } from '../helpers/MonotonicClock';

/** Default leader lease duration in milliseconds */
const DEFAULT_LEASE_MS = 500;

export class LeaseReadManager {
  /** Timestamp (ms since epoch) of the last quorum heartbeat acknowledgment */
  private lastQuorumTime: number = 0;
  /** Whether a quorum has ever acknowledged. A timestamp alone cannot tell
   * "never acked at epoch 0" from "acked at epoch 0". */
  private hasQuorumAck = false;

  /** Lease duration in milliseconds */
  private leaseMs: number;
  /** Monotonic epoch clock: a backwards wall-clock step cannot revive a lease. */
  private readonly _clock: MonotonicClock;

  /**
   * @param leaseMs - Leader lease duration in ms. Default 500.
   *                  If 0 is passed, lease is disabled (always expired).
   * @param options - Optional clock seam; defaults to the host clock.
   */
  constructor(leaseMs?: number, options: MonotonicClockOptions = {}) {
    this.leaseMs = leaseMs ?? DEFAULT_LEASE_MS;
    this._clock = createMonotonicClock(() => (options.clock ?? { now: Date.now }).now());
  }

  /**
   * Called when the leader receives heartbeat responses from a quorum.
   * Updates the last quorum time, extending the lease.
   *
   * @param now - Current time in ms (defaults to the monotonic clock's reading)
   */
  onQuorumHeartbeatAck(now?: number): void {
    this.lastQuorumTime = now ?? this._clock.now();
    this.hasQuorumAck = true;
  }

  /**
   * Returns true if the leader lease is still valid.
   *
   * When valid, the leader can serve linearizable reads directly from its
   * state machine without a quorum round-trip.
   *
   * @returns true if within lease (safe for linearizable read)
   */
  isLeaseValid(): boolean {
    if (this.leaseMs <= 0 || !this.hasQuorumAck) return false;
    return this._clock.now() - this.lastQuorumTime < this.leaseMs;
  }

  /**
   * Returns remaining lease time in milliseconds.
   *
   * @returns ms remaining in lease (0 if expired or disabled)
   */
  getLeaseRemaining(): number {
    if (this.leaseMs <= 0 || !this.hasQuorumAck) return 0;
    const elapsed = this._clock.now() - this.lastQuorumTime;
    const remaining = this.leaseMs - elapsed;
    return Math.max(0, remaining);
  }

  /**
   * Returns the configured lease duration in milliseconds.
   */
  get leaseDuration(): number {
    return this.leaseMs;
  }

  /**
   * Resets the lease (marks as expired). Used when leadership is lost.
   */
  reset(): void {
    this.lastQuorumTime = 0;
    // Clearing only the timestamp left hasQuorumAck true. On an epoch-0 clock
    // that made `0 - 0 < leaseMs` report a valid lease after leadership was
    // lost — a ghost leader serving local linearizable reads with no quorum.
    this.hasQuorumAck = false;
  }
}
