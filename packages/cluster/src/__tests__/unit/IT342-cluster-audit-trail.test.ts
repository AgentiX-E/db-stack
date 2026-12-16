/**
 * IT-342 — the cluster audit trail client and its two consensus ports.
 *
 * A single-member replication loop applies what the leader proposes, which is enough to
 * exercise every answer the client can receive — committed, duplicate, conflict, stale
 * epoch, missing parent, timeout, refusal — and both real ports are driven against the
 * signatures a host hands in.
 */

import { describe, expect, it, vi } from 'vitest';

import type { ReadProof, RaftAdapter } from '../../consensus/core/RaftAdapter';
import type { RaftGroup } from '../../consensus/core/RaftGroup';
import {
  AUDIT_CAUSAL_MISSING,
  AUDIT_EPOCH_STALE,
  AUDIT_KEY_CONFLICT,
  AUDIT_NOT_ORDERED,
  AuditCausalParentError,
  AuditEpochStaleError,
  AuditKeyConflictError,
  AuditNotOrderedByMemberError,
  ClusterAuditTrail,
  DEFAULT_AUDIT_TIMEOUT_MS,
  raftAdapterAuditPort,
  raftGroupAuditPort,
  type AuditProposal,
  type AuditReplicationPort,
} from '../../audit/ClusterAuditTrail';
import { AuditRegister, AuditTimeoutError } from '../../audit/AuditRegister';
import type { AuditEntryDraft } from '../../audit/AuditCommand';

function draft(overrides: Partial<AuditEntryDraft> = {}): AuditEntryDraft {
  return {
    id: 'entry-1',
    timestamp: '2026-12-17T00:00:00.000Z',
    operation: 'kernel.freeze',
    actor: 'control-plane',
    resource: 'kernel/k-1',
    result: 'success',
    severity: 'info',
    ...overrides,
  };
}

interface LoopOptions {
  leader?: boolean;
  leaderId?: number | null;
  barrier?: ReadProof;
  absorb?: boolean;
  proposeError?: Error;
  waitError?: Error;
}

/** One member's replication loop: proposing is applying, at the next index. */
class SingleMemberPort implements AuditReplicationPort {
  readonly register: AuditRegister;
  readonly proposed: AuditProposal[] = [];
  readonly waited: number[] = [];
  barrierCalls = 0;
  proposeError: Error | undefined;
  waitError: Error | undefined;
  #leader: boolean;
  #leaderId: number | null;
  #absorb: boolean;
  #index = 0;

  constructor(register: AuditRegister, options: LoopOptions = {}) {
    this.register = register;
    this.#leader = options.leader ?? true;
    this.#leaderId = options.leaderId === undefined ? null : options.leaderId;
    this.#absorb = options.absorb ?? true;
    this.proposeError = options.proposeError;
    this.waitError = options.waitError;
  }

  async proposeAt(entry: AuditProposal): Promise<{ index: number; term: number }> {
    this.proposed.push(entry);
    if (this.proposeError !== undefined) throw this.proposeError;
    const index = ++this.#index;
    if (this.#absorb) {
      this.register.absorbProposed(
        JSON.stringify({ msgId: entry.msgId, command: entry.command, type: entry.type, data: entry.data }),
        index,
      );
    }
    return { index, term: 1 };
  }

  async waitForApplied(index: number): Promise<void> {
    this.waited.push(index);
    if (this.waitError !== undefined) throw this.waitError;
  }

  async isLeader(): Promise<boolean> {
    return this.#leader;
  }

  async leaderId(): Promise<number | null> {
    return this.#leaderId;
  }

  readBarrier?: () => Promise<ReadProof>;

  armBarrier(proof: ReadProof): void {
    this.barrierCalls = 0;
    this.readBarrier = async () => {
      this.barrierCalls += 1;
      return proof;
    };
  }
}

function makeTrail(options: LoopOptions & { timeoutMs?: number } = {}): {
  trail: ClusterAuditTrail;
  register: AuditRegister;
  port: SingleMemberPort;
} {
  const register = new AuditRegister();
  const port = new SingleMemberPort(register, options);
  const trail = new ClusterAuditTrail({
    port,
    register,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return { trail, register, port };
}

describe('cluster audit trail', () => {
  it('appends through the loop, seals with the register and reads back by LSN', async () => {
    const { trail, port } = makeTrail();
    const answer = await trail.append({
      writer: 'platform',
      idempotencyKey: 'key-1',
      entry: draft({ details: { generation: 1 } }),
    });
    expect(answer.duplicate).toBe(false);
    expect(answer.envelope).toMatchObject({ lsn: 1, epoch: 0, idempotencyKey: 'key-1', causalParentHash: null });
    expect(answer.envelope.entry.chain).toMatchObject({ writer: 'platform', seq: 1 });
    expect(port.waited).toEqual([1]);
    expect(port.proposed[0]).toMatchObject({ command: 'cluster-audit', type: 'cluster-audit' });

    expect(await trail.entry(1)).toEqual(answer.envelope);
    expect(await trail.entry(2)).toBeUndefined();
    expect(await trail.range(1)).toHaveLength(1);
    expect((await trail.entries())[0]!.id).toBe('entry-1');
    expect(await trail.head('platform')).toMatchObject({ writer: 'platform', seq: 1 });
    expect(await trail.head('missing')).toBeUndefined();
    expect(await trail.heads()).toHaveLength(1);
    expect((await trail.verify()).ok).toBe(true);
    expect(trail.state()).toMatchObject({ entries: 1, waiting: 0 });
  });

  it('answers an idempotent retry without appending a second event', async () => {
    const { trail, port } = makeTrail();
    const first = await trail.append({ writer: 'platform', idempotencyKey: 'key-1', entry: draft() });
    const retry = await trail.append({
      writer: 'platform',
      idempotencyKey: 'key-1',
      entry: draft(),
      causalParentHash: null,
      epoch: 0,
    });
    expect(retry.duplicate).toBe(true);
    expect(retry.envelope).toEqual(first.envelope);
    expect(trail.state().entries).toBe(1);
    expect(port.proposed).toHaveLength(2);
  });

  it('refuses a member that does not order, naming the leader it knows', async () => {
    const follower = makeTrail({ leader: false, leaderId: 2 });
    await expect(
      follower.trail.append({ writer: 'platform', idempotencyKey: 'k', entry: draft() }),
    ).rejects.toMatchObject({
      name: 'AuditNotOrderedByMemberError',
      code: AUDIT_NOT_ORDERED,
      leaderId: 2,
      writer: 'platform',
    });
    const noLeader = makeTrail({ leader: false, leaderId: null });
    const error = await noLeader.trail
      .append({ writer: 'platform', idempotencyKey: 'k', entry: draft() })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuditNotOrderedByMemberError);
    expect((error as AuditNotOrderedByMemberError).message).toContain('knows of no leader');
    expect(follower.port.proposed).toEqual([]);
  });

  it('maps conflict, stale epoch and missing causal parent to named errors', async () => {
    const { trail } = makeTrail();
    await trail.append({ writer: 'platform', idempotencyKey: 'key-1', entry: draft(), epoch: 2 });

    const conflict = await trail
      .append({ writer: 'platform', idempotencyKey: 'key-1', entry: draft({ operation: 'other' }), epoch: 2 })
      .catch((caught: unknown) => caught);
    expect(conflict).toBeInstanceOf(AuditKeyConflictError);
    expect(conflict).toMatchObject({ code: AUDIT_KEY_CONFLICT, idempotencyKey: 'key-1', writer: 'platform' });

    const stale = await trail
      .append({ writer: 'platform', idempotencyKey: 'key-2', entry: draft({ id: 'entry-2' }), epoch: 1 })
      .catch((caught: unknown) => caught);
    expect(stale).toBeInstanceOf(AuditEpochStaleError);
    expect(stale).toMatchObject({ code: AUDIT_EPOCH_STALE, epoch: 1, currentEpoch: 2 });

    const parent = 'f'.repeat(64);
    const causal = await trail
      .append({
        writer: 'platform',
        idempotencyKey: 'key-3',
        entry: draft({ id: 'entry-3' }),
        epoch: 2,
        causalParentHash: parent,
      })
      .catch((caught: unknown) => caught);
    expect(causal).toBeInstanceOf(AuditCausalParentError);
    expect(causal).toMatchObject({ code: AUDIT_CAUSAL_MISSING, causalParentHash: parent });
    expect(trail.state().entries).toBe(1);
  });

  it('times out when the entry never reaches the register, and abandons its waiter', async () => {
    const { trail, register } = makeTrail({ absorb: false, timeoutMs: 5 });
    const error = await trail
      .append({ writer: 'platform', idempotencyKey: 'k', entry: draft() })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuditTimeoutError);
    expect(error).toMatchObject({ code: 'E_AUDIT_TIMEOUT' });
    expect(register.state().waiting).toBe(0);
  });

  it('abandons its waiter when proposing or waiting fails', async () => {
    const proposeFailure = makeTrail({ proposeError: new Error('no quorum') });
    await expect(
      proposeFailure.trail.append({ writer: 'platform', idempotencyKey: 'k', entry: draft() }),
    ).rejects.toThrow('no quorum');
    expect(proposeFailure.register.state().waiting).toBe(0);

    const waitFailure = makeTrail({ waitError: new Error('apply stalled') });
    await expect(waitFailure.trail.append({ writer: 'platform', idempotencyKey: 'k', entry: draft() })).rejects.toThrow(
      'apply stalled',
    );
    expect(waitFailure.register.state().waiting).toBe(0);
  });

  it('waits for a proven read barrier and does not wait for an unproven one', async () => {
    const { trail, port } = makeTrail();
    await trail.append({ writer: 'platform', idempotencyKey: 'k', entry: draft() });
    port.waited.length = 0;

    await trail.entry(1);
    await trail.range(1);
    await trail.entries();
    await trail.head('platform');
    await trail.heads();
    await trail.verify();
    expect(port.barrierCalls).toBe(0);

    port.armBarrier({ proven: false, reason: 'no-lease' });
    await trail.entry(1);
    expect(port.barrierCalls).toBe(1);
    expect(port.waited).toEqual([]);

    port.armBarrier({ proven: true, index: 7 });
    await trail.entry(1);
    await trail.range(1);
    await trail.entries();
    await trail.head('platform');
    await trail.heads();
    await trail.verify({ requireAnchors: false });
    expect(port.barrierCalls).toBe(6);
    expect(port.waited).toEqual([7, 7, 7, 7, 7, 7]);
  });

  it('exposes the default apply deadline', () => {
    expect(DEFAULT_AUDIT_TIMEOUT_MS).toBe(5_000);
  });
});

describe('audit consensus ports', () => {
  it('maps every RaftGroup call through the group port', async () => {
    const calls: string[] = [];
    const group = {
      proposeAt: async (entry: AuditProposal) => {
        calls.push(`propose:${entry.msgId}`);
        return { index: 4, term: 2 };
      },
      waitForApplied: async (index: number) => {
        calls.push(`wait:${index}`);
      },
      isLeader: async () => true,
      getLeader: async () => 1,
      getRaftAdapter: () => ({
        readBarrier: async (): Promise<ReadProof> => {
          calls.push('barrier');
          return { proven: true, index: 4 };
        },
      }),
    } as unknown as RaftGroup;
    const port = raftGroupAuditPort(group);
    expect(await port.proposeAt({ msgId: 'm1', command: 'cluster-audit', type: 'cluster-audit', data: '{}' })).toEqual({
      index: 4,
      term: 2,
    });
    await port.waitForApplied(4);
    expect(await port.isLeader()).toBe(true);
    expect(await port.leaderId()).toBe(1);
    expect(await port.readBarrier!()).toEqual({ proven: true, index: 4 });
    expect(calls).toEqual(['propose:m1', 'wait:4', 'barrier']);
  });

  it('maps a RaftAdapter and waits for the applied watermark with a deadline', async () => {
    let applied = 0;
    let barrier: ReadProof = { proven: false, reason: 'no-lease' };
    const adapter = {
      propose: async (payload: string) => {
        adapter.lastPayload = payload;
        return { index: 3, term: 5 };
      },
      getAppliedIndex: async () => applied,
      isLeader: async () => true,
      getLeader: async () => 1,
      readBarrier: async () => barrier,
      lastPayload: '',
    } as unknown as RaftAdapter & { lastPayload: string };
    const port = raftAdapterAuditPort(adapter, { appliedTimeoutMs: 50 });
    expect(
      await port.proposeAt({ msgId: 'm1', command: 'cluster-audit', type: 'cluster-audit', data: '{"a":1}' }),
    ).toEqual({ index: 3, term: 5 });
    expect(JSON.parse(adapter.lastPayload)).toMatchObject({ msgId: 'm1', data: '{"a":1}' });

    // Reaching the watermark returns immediately.
    applied = 3;
    await port.waitForApplied(3);
    expect(await port.isLeader()).toBe(true);
    expect(await port.leaderId()).toBe(1);
    expect(await port.readBarrier!()).toEqual(barrier);
    barrier = { proven: true, index: 3 };
    expect(await port.readBarrier!()).toEqual({ proven: true, index: 3 });

    // Leaving the watermark behind advances on a later call.
    applied = 0;
    const advance = setInterval(() => {
      applied += 1;
    }, 2);
    try {
      await port.waitForApplied(2);
    } finally {
      clearInterval(advance);
    }
    expect(applied).toBeGreaterThanOrEqual(2);

    // A watermark that never arrives fails with a message naming the stalled index.
    applied = 0;
    await expect(port.waitForApplied(9)).rejects.toThrow('audit entry 9 committed but this replica stopped applying');
  });

  it('uses the default deadline when no timeout is supplied', async () => {
    const adapter = {
      propose: vi.fn(),
      getAppliedIndex: async () => 1,
      isLeader: async () => false,
      getLeader: async () => null,
      readBarrier: async (): Promise<ReadProof> => ({ proven: false, reason: 'not-leader' }),
    } as unknown as RaftAdapter;
    const port = raftAdapterAuditPort(adapter);
    expect(await port.isLeader()).toBe(false);
    expect(await port.leaderId()).toBeNull();
    await port.waitForApplied(1);
  });

  it('publishes the refusal code constants', () => {
    expect(AUDIT_NOT_ORDERED).toBe('E_AUDIT_NOT_ORDERED');
    expect(AUDIT_KEY_CONFLICT).toBe('E_AUDIT_KEY_CONFLICT');
    expect(AUDIT_EPOCH_STALE).toBe('E_AUDIT_EPOCH_STALE');
    expect(AUDIT_CAUSAL_MISSING).toBe('E_AUDIT_CAUSAL_MISSING');
    expect(new AuditKeyConflictError('k', 'w').message).toContain("key 'k'");
    expect(new AuditEpochStaleError(1, 2).message).toContain('epoch 1 is stale');
    expect(new AuditCausalParentError('a'.repeat(64)).message).toContain('not an earlier committed entry');
    expect(new AuditNotOrderedByMemberError('w', 3).message).toContain('leader is 3');
  });
});
