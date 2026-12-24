/**
 * A candidate whose election timer fires must restart from pre-vote.
 *
 * Why this file exists
 * --------------------
 * `StateMachine.handleElectionTimeoutUnlocked()` sent a timed-out candidate
 * straight into `becomeCandidateUnlocked()`, which bumps the term. Followers and
 * pre-voters go through pre-vote first, so the log up-to-date check runs before
 * any term change. A candidate that skipped it could keep raising the term while
 * its log was behind its peers: each `RequestVote` forced up-to-date voters to
 * step down, and none of them ever became a candidate with a winning log. The
 * cluster then never elected a leader.
 *
 * The fix steps the candidate down to follower at its current term and starts a
 * pre-vote round, so a timeout does not move the term by itself.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { TestCluster } from '../../testing/TestCluster';

const running = new Set<TestCluster>();

afterEach(async () => {
  for (const cluster of running) await cluster.stop().catch(() => undefined);
  running.clear();
});

/** Reaches the raft-core state machine behind a node's adapter. */
function stateMachineOf(adapter: unknown): any {
  return (adapter as { node: { stateMachine: unknown } }).node.stateMachine;
}

describe('a candidate whose election timer fires', () => {
  it('candidate timeout restarts pre-vote and does not inflate the term', async () => {
    const cluster = new TestCluster({ nodeCount: 3, electionTick: 10, heartbeatTick: 2, tickIntervalMs: 50 });
    running.add(cluster);
    await cluster.start();

    const first = await cluster.awaitLeaderAgreement({ timeoutMs: 30_000 });
    const leader = await cluster.findLeader();
    // A committed entry on the two up-to-date peers, the state the issue describes.
    await leader.adapter.proposeAndWait('committed-before-candidate-timeout');

    const candidateNode = cluster.nodes.find((n) => n.id !== first.leaderId)!;
    const sm = stateMachineOf(candidateNode.adapter);

    // Put the follower into the candidate state directly, without waiting for its timer.
    await sm.stateLock.runExclusive(() => sm.becomeCandidateUnlocked());
    expect(sm.getCurrentState()).toBe('Candidate');
    const termAsCandidate: number = sm.persistentState.getCurrentTerm();

    // Its candidate election timer fires.
    await sm.handleElectionTimeoutlocked();

    // Before the fix the term was bumped here, straight from candidate to candidate.
    // The timeout must step down at the current term and begin a pre-vote instead.
    expect(sm.persistentState.getCurrentTerm()).toBe(termAsCandidate);
    expect(sm.getCurrentState()).not.toBe('Candidate');
    expect(sm.preVoteInProgress).toBe(true);

    // The cluster must settle on a leader without the term running away.
    const settled = await cluster.awaitLeaderAgreement({ timeoutMs: 30_000 });
    expect(settled.term).toBeLessThanOrEqual(termAsCandidate + 3);
  }, 90_000);
});
