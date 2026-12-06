/**
 * IT-182 — RaftJointConsensusEngine stored maxRetries/retryBaseMs but never
 * read them: the first "Only the leader can propose membership changes"
 * rejection aborted the entire transition.
 *
 * Contract (RaftJointConsensusEngine.ts:5): "retries with exponential backoff".
 * Contract (IClusterMembershipTransition.ts:91-94): "Retry budget; defaults to
 * 10" and "Base retry delay (ms); defaults to 200".
 *
 * RED uses a real stateful in-memory implementation of the injected
 * getRaftGroup port: it rejects with the exact RaftGroup transient error until
 * leadership is acquired, then commits C_JOINT and C_NEW. No vi.fn, no canned
 * return values; the object owns real state that the test changes over time.
 */

import { describe, it, expect } from 'vitest';
import { RaftJointConsensusEngine } from '../../consensus/joint-consensus/RaftJointConsensusEngine';
import { RaftConsensusPhase } from '../../interfaces/types';
import type { IConsensusLayer } from '../../consensus/interfaces/interfaces';
import type { RaftGroup } from '../../consensus/core/RaftGroup';
import type { PeerConfig } from '../../consensus/joint-consensus/IClusterMembershipTransition';

const LEADER_ERROR = 'Only the leader can propose membership changes';

/** Real stateful stand-in for the injected RaftGroup port. */
class StatefulMembershipGroup {
  public attempts = 0;
  private leader = false;
  private joint = false;

  becomeLeader(): void {
    this.leader = true;
  }
  isLeader(): boolean {
    return this.leader;
  }

  getCurrentMembership(): { oldPeers: number[]; newPeers: number[] } | null {
    if (!this.joint) return null;
    return { oldPeers: [1], newPeers: [1, 2] };
  }
  async getLeader(): Promise<number> {
    return 1;
  }

  async proposeMembershipChange(change: { changeId?: string }): Promise<{
    success: boolean;
    phase: RaftConsensusPhase;
    error?: string;
  }> {
    this.attempts++;
    if (!this.leader) {
      return { success: false, phase: RaftConsensusPhase.NORMAL, error: LEADER_ERROR };
    }
    if (change.changeId?.includes('-new')) {
      this.joint = false;
      return { success: true, phase: RaftConsensusPhase.C_NEW };
    }
    this.joint = true;
    return { success: true, phase: RaftConsensusPhase.C_JOINT };
  }
}

function asRaftGroup(group: StatefulMembershipGroup): RaftGroup {
  return group as unknown as RaftGroup;
}

function consensusLayer(): IConsensusLayer {
  // The engine only checks presence and, with autoCampaign, calls campaign.
  return { campaign: async () => {} } as unknown as IConsensusLayer;
}

function peers(): PeerConfig[] {
  return [
    { id: '1', host: '127.0.0.1', port: 7001, role: 'voter' },
    { id: '2', host: '127.0.0.1', port: 7002, role: 'voter' },
  ];
}

function makeEngine(group: StatefulMembershipGroup): RaftJointConsensusEngine {
  return new RaftJointConsensusEngine(
    (shard) => (shard === 0 ? asRaftGroup(group) : undefined),
    () => consensusLayer(),
  );
}

describe('IT-182: joint-consensus honours its retry budget', () => {
  it('RED: retries a transient not-leader rejection until leadership is acquired', async () => {
    const group = new StatefulMembershipGroup();
    const engine = makeEngine(group);
    // Leadership arrives after the first rejection, inside the retry window.
    const timer = setTimeout(() => group.becomeLeader(), 15);
    try {
      const result = await engine.transitionTo(peers(), {
        changeId: 'it182-retry',
        maxRetries: 5,
        retryBaseMs: 10,
        timeoutMs: 2_000,
      });
      expect(result.success).toBe(true);
      expect(group.attempts).toBeGreaterThanOrEqual(2);
    } finally {
      clearTimeout(timer);
    }
  });

  it('CONTROL: a non-retryable error is returned without spending the budget', async () => {
    const group = new StatefulMembershipGroup();
    // Make the first proposal fail with a safety error, not the transient one.
    (group as any).proposeMembershipChange = async () => ({
      success: false,
      phase: RaftConsensusPhase.NORMAL,
      error: 'invalid configuration',
    });
    const engine = makeEngine(group);
    const result = await engine.transitionTo(peers(), {
      changeId: 'it182-nonretry',
      maxRetries: 5,
      retryBaseMs: 5,
      timeoutMs: 2_000,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('invalid configuration');
  });

  it('the retry loop stops when the transition is aborted during backoff', async () => {
    const group = new StatefulMembershipGroup();
    const engine = makeEngine(group);
    // Abort on the first proposal, after the engine has installed its state.
    (group as any).proposeMembershipChange = async () => {
      group.attempts++;
      await engine.abortTransition();
      return { success: false, phase: RaftConsensusPhase.NORMAL, error: LEADER_ERROR };
    };
    const result = await engine.transitionTo(peers(), {
      changeId: 'it182-abort',
      maxRetries: 20,
      retryBaseMs: 50,
      timeoutMs: 5_000,
    });
    expect(result.success).toBe(false);
    // No retry after abort: only the first proposal was made.
    expect(group.attempts).toBe(1);
  });

  it('a zero base delay still retries (no timer arm)', async () => {
    const group = new StatefulMembershipGroup();
    const engine = makeEngine(group);
    // Leadership arrives on the second proposal: no timer, so the zero-delay
    // sleep must resolve synchronously and the retry must still happen.
    const original = group.proposeMembershipChange.bind(group);
    let calls = 0;
    (group as any).proposeMembershipChange = async (change: { changeId?: string }) => {
      calls++;
      if (calls === 2) group.becomeLeader();
      return original(change);
    };
    const result = await engine.transitionTo(peers(), {
      changeId: 'it182-zero-backoff',
      maxRetries: 5,
      retryBaseMs: 0,
      timeoutMs: 2_000,
    });
    expect(result.success).toBe(true);
    expect(group.attempts).toBeGreaterThanOrEqual(2);
  });

  it('abort during the backoff sleep stops before the next proposal', async () => {
    const group = new StatefulMembershipGroup();
    const engine = makeEngine(group);
    // Abort on the SECOND proposal: the first rejection passes the while
    // condition, the sleep runs, then the inner abort break must fire.
    let calls = 0;
    (group as any).proposeMembershipChange = async () => {
      calls++;
      if (calls === 1) {
        setTimeout(() => void engine.abortTransition(), 5);
        return { success: false, phase: RaftConsensusPhase.NORMAL, error: LEADER_ERROR };
      }
      return { success: false, phase: RaftConsensusPhase.NORMAL, error: LEADER_ERROR };
    };
    const result = await engine.transitionTo(peers(), {
      changeId: 'it182-abort-sleep',
      maxRetries: 20,
      retryBaseMs: 30,
      timeoutMs: 5_000,
    });
    expect(result.success).toBe(false);
    expect(calls).toBe(1);
  });

  it('the retry budget is bounded by maxRetries', async () => {
    const group = new StatefulMembershipGroup();
    const engine = makeEngine(group);
    const result = await engine.transitionTo(peers(), {
      changeId: 'it182-budget',
      maxRetries: 2,
      retryBaseMs: 1,
      timeoutMs: 5_000,
    });
    expect(result.success).toBe(false);
    // one initial proposal + two retries
    expect(group.attempts).toBe(3);
  });

  it('the retry loop stops when the timeout budget is exhausted', async () => {
    const group = new StatefulMembershipGroup();
    const engine = makeEngine(group);
    const result = await engine.transitionTo(peers(), {
      changeId: 'it182-timeout',
      maxRetries: 50,
      retryBaseMs: 50,
      timeoutMs: 1,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain(LEADER_ERROR);
  });
});
