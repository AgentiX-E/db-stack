/**
 * IT-151 — a linearizable-read lease requires a real quorum acknowledgement.
 *
 * LeaseReadManager documents the lease as valid only "while the leader has
 * heard from a quorum inside leaseMs". The old code initialised lastQuorumTime
 * to 0, so with an epoch clock that starts at 0 (the common injected-clock
 * case) `now - 0 < leaseMs` was true before any ack arrived — the leader would
 * serve local linearizable reads with no quorum ever contacted. These cases pin
 * that no ack means no lease, independently of the clock's epoch.
 */

import { describe, it, expect } from 'vitest';
import { LeaseReadManager } from '../../consensus/extensions/LeaseReadManager';

describe('IT-151 — lease needs a quorum ack', () => {
  it('is invalid with no ack when the injected clock starts at zero', () => {
    const manager = new LeaseReadManager(500, { clock: { now: () => 0 } });

    expect(manager.isLeaseValid()).toBe(false);
    expect(manager.getLeaseRemaining()).toBe(0);
  });

  it('is invalid with no ack at a large epoch too', () => {
    const manager = new LeaseReadManager(500, { clock: { now: () => 1_000_000_000_000 } });

    expect(manager.isLeaseValid()).toBe(false);
  });

  it('CONTROL: an ack makes the lease valid until it expires', () => {
    let now = 0;
    const manager = new LeaseReadManager(500, { clock: { now: () => now } });

    manager.onQuorumHeartbeatAck();
    expect(manager.isLeaseValid()).toBe(true);
    expect(manager.getLeaseRemaining()).toBe(500);

    now = 499;
    expect(manager.isLeaseValid()).toBe(true);

    now = 500;
    expect(manager.isLeaseValid()).toBe(false);
  });

  it('CONTROL: an explicit ack timestamp is honoured', () => {
    let now = 0;
    const manager = new LeaseReadManager(500, { clock: { now: () => now } });

    manager.onQuorumHeartbeatAck(10);
    now = 100;
    expect(manager.isLeaseValid()).toBe(true);
    expect(manager.getLeaseRemaining()).toBe(410);
  });
});
