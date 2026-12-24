/**
 * A candidate whose election timer fires must restart pre-vote, not raise the term.
 *
 * Regression for the election-liveness defect: a candidate with a stale log that
 * skipped pre-vote kept incrementing the term on every timeout, forcing
 * up-to-date peers to step down on each RequestVote and denying the vote because
 * their logs were ahead — so no node could ever win an election.
 *
 * The cluster is real (TestCluster, mTLS sockets, real Raft core). One follower
 * is isolated while the leader commits an entry with the other follower, so the
 * isolated node's log is genuinely stale. It is then put in the Candidate state
 * and its election timer is fired:
 *   - the term must not move on that timeout and the node must step down into a
 *     pre-vote round;
 *   - after the partition lifts, the up-to-date leader replicates the committed
 *     entry to the caught-up follower and the term stays bounded.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { TestCluster, type TestNode } from '../../testing/TestCluster';

const running = new Set<TestCluster>();

afterEach(async () => {
  for (const cluster of running) await cluster.stop().catch(() => undefined);
  running.clear();
});

/** The raft-core state machine behind a node's adapter. */
function stateMachineOf(node: TestNode): {
  stateLock: { runExclusive<T>(fn: () => Promise<T>): Promise<T> };
  becomeCandidateUnlocked(): Promise<void>;
  handleElectionTimeoutlocked(): Promise<void>;
  getCurrentState(): string;
  persistentState: { getCurrentTerm(): number };
  preVoteInProgress: boolean;
  preVotesReceived: Set<number>;
} {
  return (node.adapter as unknown as { node: { stateMachine: never } }).node.stateMachine;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('a stale Raft candidate whose election timer fires', () => {
  it('steps down at the same term, restarts pre-vote and lets the cluster catch it up', async () => {
    const cluster = new TestCluster({
      nodeCount: 3,
      electionTick: 25,
      heartbeatTick: 3,
      tickIntervalMs: 50,
      leaderTimeoutMs: 30_000,
    });
    running.add(cluster);
    await cluster.start();

    const agreed = await cluster.awaitLeaderAgreement({ timeoutMs: 30_000 });
    const leader = cluster.nodes.find((node) => node.id === agreed.leaderId)!;
    const followers = cluster.nodes.filter((node) => node.id !== leader.id);
    const stale = followers[0]!;
    const upToDatePeer = followers[1]!;

    // Cut only the future stale node from both peers, in both directions.
    for (const node of [leader, upToDatePeer]) {
      const seam = node.adapter.partitionSeam();
      expect(seam, `node ${node.id} exposes a partition seam`).not.toBeNull();
      seam!.filter.block(stale.id, 'stale-candidate-test');
      seam!.apply();
    }
    const staleSeam = stale.adapter.partitionSeam();
    expect(staleSeam).not.toBeNull();
    for (const peer of [leader, upToDatePeer]) staleSeam!.filter.block(peer.id, 'stale-candidate-test');
    staleSeam!.apply();

    // Commit with the majority of two; the isolated node must not receive it.
    await leader.adapter.proposeAndWait('committed-while-node-isolated');
    await waitFor(
      async () =>
        upToDatePeer.applied.includes('committed-while-node-isolated') &&
        !stale.applied.includes('committed-while-node-isolated'),
      15_000,
      'the majority to apply the entry while the isolated node stays behind',
    );

    const sm = stateMachineOf(stale);
    // Put the stale node into Candidate as the startup race did, then fire its
    // candidate election timer while it is still isolated.
    await sm.stateLock.runExclusive(async () => {
      await sm.becomeCandidateUnlocked();
      // A candidate in this state has no outstanding pre-vote round.
      sm.preVoteInProgress = false;
      sm.preVotesReceived.clear();
    });
    expect(sm.getCurrentState()).toBe('Candidate');
    const termAsCandidate = sm.persistentState.getCurrentTerm();

    await sm.handleElectionTimeoutlocked();

    // The fix: no term bump from a candidate timeout; step down and pre-vote.
    expect(sm.persistentState.getCurrentTerm()).toBe(termAsCandidate);
    expect(sm.getCurrentState()).toBe('Follower');
    expect(sm.preVoteInProgress).toBe(true);

    // Lift the partition. The leader (or the winner of the resulting election)
    // must replicate the committed entry to the node that was stale, without an
    // unbounded term climb.
    for (const node of cluster.nodes) {
      const seam = node.adapter.partitionSeam();
      for (const peer of cluster.nodes) {
        if (peer.id !== node.id) seam!.filter.unblock(peer.id);
      }
      seam!.apply();
    }

    await waitFor(
      async () => cluster.nodes.every((node) => node.applied.includes('committed-while-node-isolated')),
      20_000,
      'every node to apply the committed entry after the partition lifts',
    );

    const settled = await cluster.awaitLeaderAgreement({ timeoutMs: 30_000 });
    expect(settled.term).toBeLessThanOrEqual(termAsCandidate + 3);
    const finalTerms = await Promise.all(cluster.nodes.map((node) => node.adapter.getTerm()));
    expect(Math.max(...finalTerms) - Math.min(...finalTerms)).toBeLessThanOrEqual(1);
  }, 120_000);
});
