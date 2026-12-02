/**
 * IT-153 — reset() marks the lease expired, including the ack watermark.
 *
 * LeaseReadManager.reset() is documented as "Resets the lease (marks as
 * expired). Used when leadership is lost." IT-151 added a hasQuorumAck flag so
 * an epoch-0 clock could not treat a never-acked lease as valid; reset() was
 * not updated to clear that flag. With an epoch-0 clock, a leader that loses
 * leadership calls reset(), lastQuorumTime becomes 0, hasQuorumAck stays true,
 * and `0 - 0 < leaseMs` reports the lease valid again — a ghost leader serving
 * local linearizable reads with no quorum.
 */

import { describe, it, expect } from 'vitest';
import { LeaseReadManager } from '../../consensus/extensions/LeaseReadManager';

describe('IT-153: reset() clears the ack watermark', () => {
  it('a lease is invalid after reset on an epoch-0 clock', () => {
    const clock = { now: () => 0 };
    const mgr = new LeaseReadManager(500, { clock });
    mgr.onQuorumHeartbeatAck(0);
    expect(mgr.isLeaseValid()).toBe(true);

    mgr.reset(); // leadership lost
    expect(mgr.isLeaseValid()).toBe(false);
    expect(mgr.getLeaseRemaining()).toBe(0);
  });

  it('a fresh ack after reset can make the lease valid again', () => {
    const clock = { now: () => 0 };
    const mgr = new LeaseReadManager(500, { clock });
    mgr.onQuorumHeartbeatAck(0);
    mgr.reset();
    expect(mgr.isLeaseValid()).toBe(false);

    mgr.onQuorumHeartbeatAck(0);
    expect(mgr.isLeaseValid()).toBe(true);
  });
});
