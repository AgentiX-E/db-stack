/**
 * The quorum arithmetic and the error class, both of which live in
 * `interfaces/types.ts` and neither of which was ever measured.
 *
 * That file sits in a tree excluded from coverage as "type-only modules, erased by
 * the compiler". Three enums and `ClusterError` are not erased, and two exported
 * functions are not types at all — one of them, `majorityQuorum`, had no caller
 * anywhere in the package while the identical expression was written out by hand
 * four lines above it in `resolveFlexibleQuorumConfig`. A quorum formula is the kind
 * of duplication that only diverges after someone "fixes" one copy.
 *
 * These cases are the arithmetic and the error contract, at the boundaries where an
 * off-by-one changes an election rather than a number.
 */

import { describe, expect, it } from 'vitest';

import {
  majorityQuorum,
  resolveFlexibleQuorumConfig,
  ClusterError,
  ClusterErrorCode,
  ConsensusRole,
  RaftConsensusPhase,
} from '../../interfaces/types';

describe('majorityQuorum', () => {
  it('is more than half at every size, and never the whole cluster', () => {
    // Two voters are the case that separates a quorum from "one node said yes":
    // `Math.ceil(n / 2)` answers one here and lets a single voter commit while its
    // peer is unreachable.
    expect(majorityQuorum(2)).toBe(2);
    // Zero and one are degenerate but reachable: a configuration read before any
    // peer is known must still answer a number a caller can compare against.
    expect(majorityQuorum(0)).toBe(1);
    expect(majorityQuorum(1)).toBe(1);
    expect(majorityQuorum(3)).toBe(2);
    expect(majorityQuorum(4)).toBe(3);
    expect(majorityQuorum(5)).toBe(3);
    expect(majorityQuorum(9)).toBe(5);
  });

  it('holds the property that makes it a quorum, for every size in a range', () => {
    for (let total = 1; total <= 64; total += 1) {
      const majority = majorityQuorum(total);
      expect(majority, `n=${total}`).toBeGreaterThan(total / 2);
      expect(majority, `n=${total}`).toBeLessThanOrEqual(total);
      // Two disjoint majorities cannot exist: the intersection is what makes an
      // election safe, and it is a property of this inequality rather than of the
      // table above.
      expect(2 * majority, `n=${total}`).toBeGreaterThan(total);
    }
  });
});

describe('resolveFlexibleQuorumConfig', () => {
  it('answers a three-node default when asked with nothing', () => {
    // Three voters is the smallest cluster with a real failover, and the default has
    // to be the strict one: majority writes, majority commits, one read.
    expect(resolveFlexibleQuorumConfig()).toEqual({
      writeQuorum: 2,
      readQuorum: 1,
      commitQuorum: 2,
      dynamic: false,
      healthyCount: 3,
      unhealthyCount: 0,
    });
  });

  it('derives both majorities from a size that was given, and the health counts too', () => {
    expect(resolveFlexibleQuorumConfig(undefined, 5)).toEqual({
      writeQuorum: 3,
      readQuorum: 1,
      commitQuorum: 3,
      dynamic: false,
      healthyCount: 5,
      unhealthyCount: 0,
    });
  });

  it('keeps every explicit value, including the ones that weaken a guarantee', () => {
    // A caller asking for a read quorum above one is asking for a lease-like read;
    // the resolver's job is to carry the request, not to second-guess it.
    const explicit = {
      writeQuorum: 2,
      readQuorum: 2,
      commitQuorum: 3,
      dynamic: true,
      healthyCount: 4,
      unhealthyCount: 1,
    };
    expect(resolveFlexibleQuorumConfig(explicit, 7)).toEqual(explicit);
  });

  it('fills only the fields a partial configuration left out', () => {
    // The mixed case is the one a deployment actually writes: one field overridden
    // for an experiment, everything else as the size implies.
    expect(resolveFlexibleQuorumConfig({ writeQuorum: 4 }, 7)).toEqual({
      writeQuorum: 4,
      readQuorum: 1,
      commitQuorum: 4,
      dynamic: false,
      healthyCount: 7,
      unhealthyCount: 0,
    });
  });
});

describe('ClusterError', () => {
  it('carries a code, a name and a cause that survives the wrapper', () => {
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:7000');
    const error = new ClusterError('peer unreachable', ClusterErrorCode.UNAVAILABLE, { cause });

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ClusterError');
    expect(error.code).toBe(ClusterErrorCode.UNAVAILABLE);
    expect(error.message).toBe('peer unreachable');
    // The wrapped error is the difference between "the port was refused" and "the
    // peer said no": a caller that cannot read it has to match on message text.
    expect(error.cause).toBe(cause);
  });

  it('defaults to INTERNAL rather than to the first enumerator', () => {
    // `OK` is 0 and sorts first; an error that defaulted to it would report success.
    const error = new ClusterError('something went wrong');
    expect(error.code).toBe(ClusterErrorCode.INTERNAL);
    expect(error.code).not.toBe(ClusterErrorCode.OK);
    expect(error.cause).toBeUndefined();
  });

  it('keeps the codes the package compares against stable', () => {
    // These numbers cross the control plane in error payloads; a renumbering is a
    // protocol change disguised as a refactor.
    expect(ClusterErrorCode.OK).toBe(0);
    expect(ClusterErrorCode.RAFT_NOT_LEADER).toBe(100);
    expect(ClusterErrorCode.QUORUM_FAILED).toBe(200);
    // The compat aliases must stay aliases: code that compares a numeric code to
    // `INTERNAL_ERROR` would otherwise never match.
    expect(ClusterErrorCode.INTERNAL_ERROR).toBe(ClusterErrorCode.INTERNAL);
    expect(ClusterErrorCode.NOT_LEADER).toBe(ClusterErrorCode.RAFT_NOT_LEADER);
    expect(ClusterErrorCode.NOT_SUPPORTED).toBe(ClusterErrorCode.UNIMPLEMENTED);
    expect(ClusterErrorCode.TRANSACTION_ERROR).toBe(ClusterErrorCode.ABORTED);
  });

  it('exports the role and phase vocabularies as the strings on the wire', () => {
    // Both are serialised into status payloads; a rename here is a wire change.
    expect(Object.values(ConsensusRole)).toEqual(['follower', 'candidate', 'leader']);
    expect(RaftConsensusPhase.NORMAL).toBe('normal');
    expect(RaftConsensusPhase.C_TRANSITIONAL).toBe('transitional');
    expect(RaftConsensusPhase.C_JOINT).toBe('joint');
  });
});
