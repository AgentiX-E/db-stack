/**
 * IT-183 — K-21 contract (blueprint K-21 / IClusterMembershipTransition.ts:59):
 * `TransitionResult.phase` is `Exclude<TransitionPhase, 'stable' | 'new'> |
 * 'stable'` — 'new' is explicitly NOT a legal terminal phase, because reaching
 * C_NEW commits means the cluster is 'stable', while failing before C_NEW
 * commits must report the last committed phase 'joint'.
 *
 * Before this fix, phase 2 (C_NEW) failure flowed through `_finalize`, which
 * reported `phase: state.phase` where state.phase had already been set to
 * 'new' on entering phase 2 (RaftJointConsensusEngine.ts:187). The result read
 * `committedStep: 'joint'` but `phase: 'new'` (forced through `as any`), an
 * illegal, self-contradictory terminal state claiming C_NEW had taken effect.
 *
 * RED uses a real stateful in-memory RaftGroup port: phase 1 commits C_JOINT,
 * phase 2 refuses with a non-retryable quorum error. No vi.fn, no canned
 * return values.
 */

import { describe, it, expect } from 'vitest';
import { RaftJointConsensusEngine } from '../../consensus/joint-consensus/RaftJointConsensusEngine';
import { RaftConsensusPhase } from '../../interfaces/types';
import type { IConsensusLayer } from '../../consensus/interfaces/interfaces';
import type { RaftGroup } from '../../consensus/core/RaftGroup';
import type { PeerConfig } from '../../consensus/joint-consensus/IClusterMembershipTransition';

class Phase2FailingGroup {
  private leader = true;
  private joint = false;
  public jointProposals = 0;
  public newProposals = 0;

  getCurrentMembership(): { oldPeers: number[]; newPeers: number[] } | null {
    return this.joint ? { oldPeers: [1], newPeers: [1, 2] } : null;
  }
  async getLeader(): Promise<number> {
    return 1;
  }

  async proposeMembershipChange(change: { changeId?: string }): Promise<{
    success: boolean;
    phase: RaftConsensusPhase;
    error?: string;
  }> {
    if (!this.leader) {
      return {
        success: false,
        phase: RaftConsensusPhase.NORMAL,
        error: 'Only the leader can propose membership changes',
      };
    }
    if (change.changeId?.includes('-new')) {
      this.newProposals++;
      // Non-retryable: this error is not the transient not-leader rejection.
      return { success: false, phase: RaftConsensusPhase.C_JOINT, error: 'C_NEW quorum unavailable' };
    }
    this.jointProposals++;
    this.joint = true;
    return { success: true, phase: RaftConsensusPhase.C_JOINT };
  }
}

function asRaftGroup(group: Phase2FailingGroup): RaftGroup {
  return group as unknown as RaftGroup;
}

function consensusLayer(): IConsensusLayer {
  return {} as IConsensusLayer;
}

function peers(): PeerConfig[] {
  return [
    { id: '1', host: '127.0.0.1', port: 7001, role: 'voter' },
    { id: '2', host: '127.0.0.1', port: 7002, role: 'voter' },
  ];
}

function makeEngine(group: Phase2FailingGroup): RaftJointConsensusEngine {
  return new RaftJointConsensusEngine(
    (shard) => (shard === 0 ? asRaftGroup(group) : undefined),
    () => consensusLayer(),
  );
}

describe('IT-183: joint-consensus terminal phase contract', () => {
  it('RED: a C_NEW failure reports the committed joint phase, never the illegal new phase', async () => {
    const group = new Phase2FailingGroup();
    const engine = makeEngine(group);
    const result = await engine.transitionTo(peers(), {
      changeId: 'it183-phase-label',
      maxRetries: 2,
      retryBaseMs: 1,
      timeoutMs: 2_000,
    });

    expect(result.success).toBe(false);
    expect(result.committedStep).toBe('joint');
    // Phase 1 really committed C_JOINT; phase 2 did not commit C_NEW.
    expect(group.jointProposals).toBe(1);
    expect(group.newProposals).toBe(1);
    // The terminal phase must be 'joint' — the last committed phase. The
    // pre-fix code forced 'new' through `as any` (illegal terminal value).
    expect(result.phase).toBe('joint');
  });

  it('a successful transition still reports the stable terminal phase', async () => {
    const group = new Phase2FailingGroup();
    // Make phase 2 succeed like a real committed C_NEW.
    (group as any).proposeMembershipChange = async (change: { changeId?: string }) => {
      if (change.changeId?.includes('-new')) {
        group.newProposals++;
        return { success: true, phase: RaftConsensusPhase.C_NEW };
      }
      group.jointProposals++;
      group.getCurrentMembership = () => ({ oldPeers: [1], newPeers: [1, 2] });
      return { success: true, phase: RaftConsensusPhase.C_JOINT };
    };
    const engine = makeEngine(group);
    const result = await engine.transitionTo(peers(), {
      changeId: 'it183-success-stable',
      maxRetries: 2,
      retryBaseMs: 1,
      timeoutMs: 2_000,
    });
    expect(result.success).toBe(true);
    expect(result.committedStep).toBe('new');
    expect(result.phase).toBe('stable');
  });
});
