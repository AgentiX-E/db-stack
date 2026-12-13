/**
 * E2E — the gateway's inbound seam, and two things it must survive (real clusters).
 *
 * `federation-gateway-process.test.ts` covers the gateway on its own: the frames it
 * refuses, the signal it handles, the boot it cannot complete. This file is the
 * other half — the three arms that need a real group behind the process, because
 * each of them is a statement about a commit:
 *
 *   AC-C72  an inbound frame this datacenter cannot commit is reported, not
 *           swallowed: the sender's outbox still holds it, the receiver's state does
 *           not, and `lastInboundError` names the reason
 *   AC-C73  a write that names the value it overwrites is resolved on the hot path,
 *           and the consumer is told which pair it chose between
 *   AC-C74  a checkpoint the disk will not accept is reported on stderr and does not
 *           stop consensus
 *
 * All three need the gateway to be leader of its own group, so all three need the
 * two datacenters `Datacenters` builds. The last one takes east's quorum away, which
 * is why it runs last.
 */

import { mkdirSync, rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Datacenters, type GatewayStatus } from '../harness/federation-dcs';
import { waitUntil } from '../harness/support';

let tx: Datacenters;

beforeAll(async () => {
  tx = await Datacenters.boot({
    label: 'gateway-inbound',
    controlPlane: {
      // Nothing here waits for a sweep: a 60 s interval is the production one, and a
      // repair arriving first would turn AC-C74's "the write committed" into "the
      // write was repaired", which is a different claim.
      antiEntropyIntervalMs: 60_000,
    },
  });

  await waitUntil(
    async () => {
      const [east, west] = await Promise.all([tx.status('east'), tx.status('west')]);
      return east.connectedPeers.includes('dc-west-gw') && west.connectedPeers.includes('dc-east-gw');
    },
    45_000,
    'both gateways to hold a TLS link to each other',
    200,
  );
}, 300_000);

afterAll(async () => {
  await tx?.shutdown();
}, 120_000);

describe('The gateway’s inbound seam', () => {
  it('AC-C74: a checkpoint the disk refuses is reported, and consensus continues', async () => {
    // A disk that fills, a volume that goes read-only, a mount that was unmounted
    // under a running pod: the checkpoint cannot be written while the log can. The
    // claim under test is that the second fact survives the first — the Raft log is
    // the truth and the checkpoint is an optimisation, so a node that cannot
    // checkpoint must keep committing and say so.
    //
    // Reproduced by giving the checkpoint path a directory where the file belongs:
    // `writeFileSync` to `<path>.tmp` succeeds, and the `rename` onto a directory
    // does not. That is the same failure an unwritable disk produces, without
    // depending on a permission model the test user may bypass.
    const stateFile = String((tx.east.config as { stateFile?: string }).stateFile);
    expect(typeof stateFile).toBe('string');
    rmSync(stateFile, { force: true });
    mkdirSync(stateFile, { recursive: true });

    await tx.east.gateway.request('adopt', { key: 'uncheckpointed', value: 'v1' }, 'adopted', 30_000);

    const afterFirst = await waitUntil(
      async () => {
        const status = await tx.status('east');
        return status.state['uncheckpointed'] === 'v1' ? status : undefined;
      },
      30_000,
      'east to commit the write it could not checkpoint',
      200,
    );
    // Committed by consensus, which is what the caller was promised.
    expect(afterFirst.state['uncheckpointed']).toBe('v1');

    // And the failure was named, on the process's own stderr, with the path: an
    // operator grepping a log for a durability problem has to find it there.
    const stderr = tx.east.gateway.stderrTail.join('\n');
    expect(stderr).toContain('state persist failed');
    expect(stderr).toContain(stateFile);

    // The node is still the leader and still commits, which is the half of "does not
    // stop consensus" that a single write cannot show. The second write is waited for
    // rather than read once: `propose` resolves when the entry is committed, and the
    // apply handler that fills `state` runs after that — a single read here would be
    // asserting the scheduler.
    await tx.east.gateway.request('adopt', { key: 'uncheckpointed-2', value: 'v2' }, 'adopted', 30_000);
    const afterSecond = await waitUntil(
      async () => {
        const status = await tx.status('east');
        return status.state['uncheckpointed-2'] === 'v2' ? status : undefined;
      },
      30_000,
      'east to commit the second write it could not checkpoint',
      200,
    );
    expect(afterSecond.isLeader).toBe(true);
  }, 180_000);

  it('AC-C73: a write that names the value it overwrites notifies the consumer', async () => {
    // The hot path: `replicate` with a fourth argument resolves the pair through
    // `ConflictResolver` before the entry is stored, and every registered consumer is
    // told which pair was chosen between. The gateway forwards that argument verbatim
    // when the parent states one — before this, no suite could reach the notification
    // and the consumer's `onConflict` was an arm nothing ran.
    const conflict = tx.east.gateway.waitForType('conflict', 30_000);

    const localHlc = { wallTime: Date.now(), logical: 0, nodeId: 'dc-west-gw' };
    await tx.east.gateway.request(
      'replicate',
      {
        key: 'hot-key',
        value: 'from-east',
        type: 'update',
        // Five seconds in the past, so the write being made now wins on LWW and the
        // notification is about a pair whose winner is the local one.
        remote: {
          key: 'hot-key',
          value: 'from-west',
          hlc: { ...localHlc, wallTime: localHlc.wallTime - 5_000 },
          nodeId: 'dc-west-gw',
        },
      },
      'replicated',
      30_000,
    );

    const notification = (await conflict).data as {
      key: string;
      localValue: string;
      remoteValue: string;
      sourceDc: string;
    };
    expect(notification.key).toBe('hot-key');
    expect(notification.localValue).toBe('from-east');
    expect(notification.remoteValue).toBe('from-west');
    // Which datacenter the losing value came from: the field an operator needs to
    // know before deciding whether to re-issue the write there.
    expect(notification.sourceDc).toBe('dc-west-gw');

    // The pair was resolved, not merely reported: the value the federation layer
    // holds for the key is the winner, and it is the one that went into the outbox.
    const status = await tx.status('east');
    expect(status.localValues['hot-key']).toBe('from-east');
  }, 120_000);

  it('AC-C72: an inbound frame the receiver cannot commit is reported, never dropped', async () => {
    // The window this covers is real and short: a restarted gateway is a follower for
    // the few hundred milliseconds before it wins its election. The version of this
    // consumer that returned quietly when it was not leader told `applyInbound` that
    // the change had been applied — so the frame left the sender's outbox and never
    // entered this cluster's log, and nothing anywhere recorded the loss.
    //
    // Take east's quorum away and the window stops being short: the gateway steps
    // down and stays down, so every frame west sends must be refused by name.
    for (const follower of tx.east.followers) {
      follower.kill();
    }
    await waitUntil(
      async () => !(await tx.status('east')).isLeader,
      30_000,
      'east’s gateway to step down once its quorum is gone',
      200,
    );

    await tx.west.gateway.request('replicate', { key: 'uncommittable', value: 'v' }, 'replicated', 30_000);

    const reported = await waitUntil(
      async () => {
        const status = await tx.status('east');
        return status.lastInboundError === null ? undefined : status;
      },
      90_000,
      'east to report why it could not apply the frame',
      250,
    );
    expect(reported.lastInboundError).toContain('not leader within');
    expect(reported.lastInboundError).toContain('uncommittable');

    // Nothing was applied: the state machine is untouched, which is the half of the
    // claim a report alone cannot make.
    expect(reported.state['uncommittable']).toBeUndefined();

    // And the entry was not lost with the frame. "Refused" and "lost" look identical
    // from outside unless the sender is asked, so the sender is given its quorum back:
    // a refused frame that the outbox dropped can never be delivered, and a refused
    // frame that it kept converges once this datacenter can commit again.
    await tx.stop('east');
    await tx.start('east');
    const converged = await tx.waitForValue('east', 'uncommittable', 'v', 120_000);
    expect(converged.state['uncommittable']).toBe('v');

    // The queue is what carried it: nothing is left pending and nothing was written
    // off as undeliverable.
    const sender: GatewayStatus = await waitUntil(
      async () => {
        const status = await tx.status('west');
        return (status.pending['dc-east-gw'] ?? 0) === 0 && status.deadLetters === 0 ? status : undefined;
      },
      60_000,
      'west’s queue to drain once east commits again',
      250,
    );
    expect(sender.recoveredTargets).toContain('dc-east-gw');
  }, 240_000);
});
