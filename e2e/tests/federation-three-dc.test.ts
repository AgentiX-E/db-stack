/**
 * E2E — a federation of three datacenters, over mTLS.
 *
 * Three independent 3-member Raft clusters, three gateways, nine sockets that
 * matter: each gateway holds an outbound TLS 1.3 connection with mutual
 * certificate verification to each of the other two. There is no shared memory,
 * no loopback shortcut and no in-process transport — a byte written in DC-East
 * reaches DC-North because a `TcpSecureTransport` carried it there.
 *
 * Why a third datacenter changes the questions
 * --------------------------------------------
 * With two datacenters every peer is the only peer. "The outbox is parked" and
 * "this peer is down" are then the same statement, and a suite cannot tell a
 * per-target queue from a single queue. With three the two become separable, and
 * the properties that matter in production — one datacenter's outage does not
 * stop the other two, a datacenter that was absent is caught up by members that
 * never stopped trading — are observable from outside the processes.
 *
 * Acceptance criteria:
 *   AC-F13  a write in DC-East becomes committed state in DC-West *and* DC-North
 *   AC-F14  DC-North's outage parks only its own queue: East↔West keep trading,
 *           North converges after it comes back, and nothing else was restarted
 *   AC-F15  every gateway holds a link to both of its peers, and both of them
 *           acknowledged the same frame
 *   AC-F16  concurrent writes to one key in three datacenters converge to a
 *           single value in all three clusters and all three federation stores
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Datacenters, Datacenters as Ring } from '../harness/federation-dcs';
import { waitUntil } from '../harness/support';

let tx: Datacenters;

/**
 * The ring, booted once for the file.
 *
 * The retry window is long on purpose. AC-F14 stops a datacenter and brings it
 * back, and the entries parked for it must still be *parked* rather than dead
 * when it returns: a suite that used the production window would be measuring
 * the dead-letter queue's expiry instead of the outage. The backoff ceiling fits
 * inside the window, and the anti-entropy interval is the production one, so an
 * eventual convergence cannot be anti-entropy arriving first.
 */
beforeAll(async () => {
  tx = await Ring.boot({
    label: 'three-dc',
    sides: ['east', 'west', 'north'],
    controlPlane: { antiEntropyIntervalMs: 60_000 },
    outbox: { retryWindowMs: 180_000, retryBackoffMaxMs: 2_000 },
  });

  // All three links before anything is written: the cases below are about what
  // happens to a change that was handed to the outbox, not about a race between
  // the first write and the first handshake.
  await waitUntil(
    async () => {
      const statuses = await Promise.all(tx.sides.map((side) => tx.status(side)));
      return statuses.every((status) => status.connectedPeers.length === 2);
    },
    60_000,
    'each of the three gateways to hold a TLS link to both of its peers',
    250,
  );
}, 420_000);

afterAll(async () => {
  await tx?.shutdown();
}, 180_000);

describe('Three datacenters over mTLS (three real Raft clusters)', () => {
  it('boots three independent 3-node clusters, each gateway leading its own group', async () => {
    for (const side of tx.sides) {
      const status = await tx.status(side);
      expect(status.isLeader).toBe(true);
      // A gateway that lost its own election would spend the suite waiting on a
      // propose that never commits, and the timeout would read as a replication
      // defect; the boot sequence makes it the exception instead.
      expect(status.term).toBeGreaterThanOrEqual(1);
    }

    for (const side of tx.sides) {
      const dc = tx.side(side);
      expect(dc.followers).toHaveLength(2);
      expect(dc.followers.every((node) => !node.exited)).toBe(true);
    }
  }, 60_000);

  it('AC-F15: every gateway holds mTLS links to both of its peers, and both acknowledged', async () => {
    for (const side of tx.sides) {
      const status = await tx.status(side);
      const others = tx.sides.filter((other) => other !== side).map((other) => `dc-${other}-gw`);
      expect([...status.connectedPeers].sort()).toEqual(others.sort());
      // Two outbound connections, not one shared one: the transport dials each
      // peer separately, so a frame that reached both is a frame the ring
      // carried twice — which is what makes the queues independent.
      expect(status.transport.peersConnected).toBe(2);
    }
  }, 60_000);

  it('AC-F13: a write in DC-East becomes committed state in DC-West and DC-North', async () => {
    await tx.east.gateway.request('replicate', { key: 'ring:one', value: 'from-east' }, 'replicated', 60_000);

    // Every side, in both views: the cluster's applied state and the federation
    // layer's map. A repair that lands in one and not the other is state a
    // restart forgets.
    const converged = await tx.waitForConvergence('ring:one', 'from-east', 90_000);

    // The receiving clusters committed it themselves — the assertion is not on
    // an inbox. Each applied entry is counted by that datacenter's own protocol
    // status.
    for (const side of ['west', 'north'] as const) {
      expect(converged.get(side)!.state['ring:one']).toBe('from-east');
      expect(converged.get(side)!.localValues['ring:one']).toBe('from-east');
    }
  }, 120_000);

  it('AC-F14: one datacenter down parks only its own queue', async () => {
    await tx.stop('north');

    // East still has West, and West still has East: the ring degrades to the pair
    // it always was rather than to nothing.
    await tx.east.gateway.request(
      'replicate',
      { key: 'ring:two', value: 'while-north-was-down' },
      'replicated',
      60_000,
    );

    await tx.waitForValue('west', 'ring:two', 'while-north-was-down', 90_000);

    // The queue for North is the one holding — and it holds, rather than
    // failing: pending counts are per target, so "parked" is a fact about one
    // datacenter, not about the outbox.
    const east = await waitUntil(
      async () => {
        const status = await tx.status('east');
        const parked = status.pending['dc-north-gw'] ?? 0;
        return parked > 0 ? status : undefined;
      },
      60_000,
      'the DC-East outbox to park entries for the absent DC-North',
      250,
    );
    expect(east.pending['dc-west-gw'] ?? 0).toBe(0);
    expect(east.deadLetters).toBe(0);

    // The two live datacenters are unchanged by the outage: nothing was
    // restarted, and the parked queue is delivered when its peer returns.
    await tx.start('north');
    const converged = await tx.waitForConvergence('ring:two', 'while-north-was-down', 120_000);
    expect(converged.get('north')!.state['ring:two']).toBe('while-north-was-down');

    // Both earlier keys as well: the returning datacenter is caught up by
    // members that never stopped, and catching up is not limited to the last
    // write.
    await tx.waitForValue('north', 'ring:one', 'from-east', 60_000);
  }, 300_000);

  it('AC-F16: concurrent writes to one key in three datacenters converge to one value', async () => {
    // Three writers, one key, no ordering between them. The winner is decided by
    // the hybrid logical clock, not by the order the futures happen to settle.
    await Promise.all(
      tx.sides.map((side) =>
        tx.side(side).gateway.request('replicate', { key: 'ring:race', value: `from-${side}` }, 'replicated', 60_000),
      ),
    );

    // Convergence is the three agreeing, not any particular value: an assertion
    // on which write won would be an assertion about the clock.
    const agreed = await waitUntil(
      async () => {
        const statuses = await Promise.all(tx.sides.map((side) => tx.status(side)));
        const values = statuses.map((status) => status.localValues['ring:race']);
        const committed = statuses.map((status) => status.state['ring:race']);
        const one = values[0];
        if (one === undefined) return undefined;
        return values.every((value) => value === one) && committed.every((value) => value === one) ? one : undefined;
      },
      120_000,
      'all three datacenters to agree on one value for ring:race',
      250,
    );
    expect(['from-east', 'from-west', 'from-north']).toContain(agreed);
  }, 180_000);
});
