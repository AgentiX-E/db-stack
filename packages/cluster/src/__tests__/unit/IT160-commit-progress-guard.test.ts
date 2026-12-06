/**
 * IT-160 — commit-progress is a real check, not a hard-coded pass.
 *
 * Contract (HAConsistencyVerifier.ts:170): "Commit Progress — verify the leader
 * has a positive commitIndex (entries exist)." The check computed `hasCommits`
 * but pushed `passed: true` unconditionally, so a negative commit index (an
 * observable value, e.g. HAFailoverDetector.test.ts getCommitIndex: () => -1)
 * was reported as a passing check.
 */

import { describe, it, expect } from 'vitest';
import { HAConsistencyVerifier } from '../../ha/HAConsistencyVerifier';
import type { IConsensusLayer } from '../../consensus/interfaces/interfaces';

function consensusWithCommitIndex(index: number): IConsensusLayer {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    propose: () => Promise.resolve(index),
    isLeader: () => Promise.resolve(true),
    getLeader: () => Promise.resolve('node-1'),
    getCommitIndex: () => Promise.resolve(index),
    registerShard: () => {},
    removeShard: () => Promise.resolve(),
    notifyTopologyChange: () => Promise.resolve(),
    getHealthStatus: () => Promise.resolve([]),
    campaign: () => Promise.resolve(),
    on: () => {},
    off: () => {},
    setForceLeader: () => {},
  } as unknown as IConsensusLayer;
}

describe('IT-160: commit-progress check rejects a negative commit index', () => {
  it('rejects a leader whose commitIndex is -1', async () => {
    const verifier = new HAConsistencyVerifier();
    await expect(verifier.verifyNewLeaderConsistency('node-1', 's0', consensusWithCommitIndex(-1))).rejects.toThrow(
      /\[HAConsistencyVerifier\]/,
    );
  });

  it('a fresh shard at commitIndex 0 still verifies (CONTROL)', async () => {
    const verifier = new HAConsistencyVerifier();
    await expect(verifier.verifyNewLeaderConsistency('node-1', 's0', consensusWithCommitIndex(0))).resolves.toBe(true);
  });

  it('a healthy commit index still verifies (CONTROL)', async () => {
    const verifier = new HAConsistencyVerifier();
    await expect(verifier.verifyNewLeaderConsistency('node-1', 's0', consensusWithCommitIndex(42))).resolves.toBe(true);
  });
});
