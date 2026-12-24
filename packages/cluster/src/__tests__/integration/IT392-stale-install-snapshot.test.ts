/**
 * A stale chunked InstallSnapshot must not roll a follower's applied state back.
 *
 * The race: the leader starts sending a snapshot at boundary B while an
 * AppendEntries carrying entries past B is also in flight. The follower commits
 * B+1 first, then the done chunk of the snapshot at B arrives with a matching
 * term. `handleInstallSnapshot` restored the application state to B and then
 * called `setCommitIndex(B)`, which threw "Commit index cannot be decreased"
 * after the rollback had already been written into the engine: the follower kept
 * its higher commit index and applied position, but the write at B+1 was gone
 * from its state and no longer replayed — measured as one missing key on a
 * three-node confidence run of `cluster-engine-durability.test.ts` (AC-C7).
 *
 * The fix refuses a snapshot whose boundary the node has already committed,
 * without touching the engine, the snapshot manager or the index positions, and
 * acknowledges it so the leader stops re-sending. This case drives that exact
 * request shape against a real three-node TestCluster over mTLS.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestCluster, type TestNode } from '../../testing/TestCluster';

const running = new Set<TestCluster>();

afterEach(async () => {
  for (const cluster of running) await cluster.stop().catch(() => undefined);
  running.clear();
});

interface InstallSnapshotCapable {
  applicationStateMachine: { installSnapshot(data: Buffer): Promise<void> };
  persistentState: { getCurrentTerm(): number };
  volatileState: { getCommitIndex(): number; getLastApplied(): number };
  handleInstallSnapshot(
    from: number,
    request: {
      term: number;
      leaderId: number;
      lastIncludedIndex: number;
      lastIncludedTerm: number;
      data: Buffer;
      config: { voters: Array<{ id: number; address: string }>; learners: Array<{ id: number; address: string }> };
      offset: number;
      done: boolean;
    },
  ): Promise<{ term: number; success: boolean }>;
}

function stateMachineOf(node: TestNode): InstallSnapshotCapable {
  return (node.adapter as unknown as { node: { stateMachine: InstallSnapshotCapable } }).node.stateMachine;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('a stale InstallSnapshot at an already-committed boundary', () => {
  it('is acknowledged without restoring or toggling the follower state', async () => {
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
    const follower = cluster.nodes.find((node) => node.id !== leader.id)!;

    await leader.adapter.proposeAndWait('stale-snapshot-base');
    await leader.adapter.proposeAndWait('stale-snapshot-after');
    await waitFor(
      async () => follower.applied.includes('stale-snapshot-after'),
      15_000,
      'the follower to apply the entries the leader committed',
    );

    const sm = stateMachineOf(follower);
    const term = sm.persistentState.getCurrentTerm();
    const commitIndex = sm.volatileState.getCommitIndex();
    const lastApplied = sm.volatileState.getLastApplied();
    expect(commitIndex).toBeGreaterThanOrEqual(2);
    expect(lastApplied).toBeGreaterThanOrEqual(2);

    const install = vi.spyOn(sm.applicationStateMachine, 'installSnapshot');
    const appliedBefore = follower.applied.slice();
    const staleBoundary = commitIndex - 1;
    const response = await sm.handleInstallSnapshot(leader.id, {
      term,
      leaderId: leader.id,
      lastIncludedIndex: staleBoundary,
      lastIncludedTerm: term,
      data: Buffer.from(JSON.stringify(follower.applied), 'utf8'),
      config: {
        voters: cluster.nodes.map((node) => ({ id: node.id, address: `127.0.0.1:${node.port}` })),
        learners: [],
      },
      offset: 0,
      done: true,
    });

    expect(response).toEqual({ term, success: true });
    expect(install).not.toHaveBeenCalled();
    expect(follower.applied).toEqual(appliedBefore);
    expect(sm.volatileState.getCommitIndex()).toBe(commitIndex);
    expect(sm.volatileState.getLastApplied()).toBe(lastApplied);
  }, 120_000);
});
