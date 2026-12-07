/**
 * PeerFilter — the set of peer links an operator has cut, as the transports read it.
 *
 * A partition is not a wrapper installed over a transport. A wrapper can only
 * reach the direction its owner sees: installed under a running `RaftTcpTransport`
 * it would refuse outbound frames while inbound frames still arrived through the
 * listener that was already attached, so the "isolated" node would keep appending
 * a leader's entries and lose only the acknowledgements. That measures one
 * direction of one socket and reports it as a partition.
 *
 * The filter is the same decision read at the three places a link can be opened or
 * used: before a dial, before a frame is written, and when a peer's TLS socket
 * arrives after the handshake. Both directions then stop for one reason.
 *
 * It holds no clock and no timers. Expiry belongs to the caller that created the
 * partition (`PartitionController`), because "cut for 30 seconds" is a fact about
 * a request, not about a link.
 *
 * @module consensus/transport/PeerFilter
 */

/** One cut link, as `snapshot()` reports it. */
export interface BlockedPeer {
  readonly peerId: number;
  /** Why the link is cut, in the caller's words. */
  readonly reason: string;
}

/**
 * The two halves a partition needs from a transport: the decision, and the act of
 * enforcing it on sockets that already exist.
 *
 * They are one object because either alone is a lie. A filter nobody applies leaves
 * the open sockets carrying traffic, and an `apply()` over no decision closes links
 * for no reason.
 */
export interface PartitionSeam {
  readonly filter: PeerFilter;
  /** Reconcile the transport with the filter (close or re-arm sockets). */
  apply(): void;
}

export class PeerFilter {
  /** Peer id → reason. A `Map` because the reason is what an operator reads back. */
  private readonly blocked = new Map<number, string>();
  private _version = 0;

  /**
   * Cut a link. Idempotent: re-blocking with a new reason replaces the sentence
   * without counting as a change, so a retried injection does not make a
   * reader believe the partition was re-applied.
   */
  block(peerId: number, reason: string): void {
    if (!Number.isSafeInteger(peerId) || peerId < 0) {
      throw new RangeError(`Cannot block peer ${peerId}: not a safe non-negative integer`);
    }
    if (typeof reason !== 'string' || reason.trim() === '') {
      throw new RangeError(`Cannot block peer ${peerId}: a reason is required`);
    }
    if (this.blocked.get(peerId) === reason) return;
    this.blocked.set(peerId, reason);
    this._version += 1;
  }

  /** Restore a link. Returns whether it had been cut. */
  unblock(peerId: number): boolean {
    if (!this.blocked.delete(peerId)) return false;
    this._version += 1;
    return true;
  }

  isBlocked(peerId: number): boolean {
    return this.blocked.has(peerId);
  }

  /** The reason a link is cut, or `null` when it is not. */
  reasonOf(peerId: number): string | null {
    return this.blocked.get(peerId) ?? null;
  }

  /** Every cut link, ordered by peer id so two reads of one state agree. */
  snapshot(): BlockedPeer[] {
    return [...this.blocked.entries()]
      .map(([peerId, reason]) => ({ peerId, reason }))
      .sort((left, right) => left.peerId - right.peerId);
  }

  /** Monotonic change counter, so a transport can tell "nothing moved" from "re-read". */
  get version(): number {
    return this._version;
  }
}
