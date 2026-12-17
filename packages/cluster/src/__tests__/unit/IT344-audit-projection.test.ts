/**
 * IT-344 — the deterministic audit read-model projection.
 *
 * The projection is a pure fold over committed envelopes: closed-set label counts,
 * per-writer heads and a domain-separated digest. These cases drive it over a real
 * register loop, an empty trail, a prefix cut at an LSN, and deliberately malformed
 * input so every refusal names its reason.
 */

import { describe, expect, it } from 'vitest';

import { canonicalJson, chainDigest } from '@agentix-e/db-node/audit';
import type { ReadProof } from '../../consensus/core/RaftAdapter';
import {
  AUDIT_PROJECTION_DOMAIN,
  AUDIT_PROJECTION_VERSION,
  AuditProjectionError,
  ClusterAuditTrail,
  DEFAULT_PROJECTION_VOCABULARY,
  PROJECTION_REJECT_CODES,
  PROJECTION_RESULTS,
  projectAudit,
  type AuditProjection,
  type AuditProjectionVocabulary,
  type AuditProposal,
  type AuditReplicationPort,
} from '../../index';
import { AuditRegister } from '../../audit/AuditRegister';
import type { AuditEntryDraft } from '../../audit/AuditCommand';
import type { AuditEnvelope } from '../../audit/AuditRegister';

function draft(overrides: Partial<AuditEntryDraft> = {}): AuditEntryDraft {
  return {
    id: 'entry-1',
    timestamp: '2026-12-17T00:00:00.000Z',
    operation: 'record.create',
    actor: 'control-plane',
    resource: 'record/r-1',
    result: 'success',
    severity: 'info',
    ...overrides,
  };
}

/** One member's loop: proposing applies at the next index, like the IT-342 suite. */
class Loop implements AuditReplicationPort {
  readonly register = new AuditRegister();
  #index = 0;
  #barrier: ReadProof | undefined;
  barrierCalls = 0;

  async proposeAt(entry: AuditProposal): Promise<{ index: number; term: number }> {
    const index = ++this.#index;
    this.register.absorbProposed(
      JSON.stringify({ msgId: entry.msgId, command: entry.command, type: entry.type, data: entry.data }),
      index,
    );
    return { index, term: 1 };
  }

  async waitForApplied(): Promise<void> {}
  async isLeader(): Promise<boolean> {
    return true;
  }
  async leaderId(): Promise<number | null> {
    return 0;
  }

  arm(proof: ReadProof): void {
    this.barrierCalls = 0;
    this.#barrier = proof;
  }

  async readBarrier(): Promise<ReadProof> {
    this.barrierCalls += 1;
    return this.#barrier!;
  }
}

/** A caller vocabulary: neutral record labels and one numeric selector. */
const RECORD_VOCABULARY: AuditProjectionVocabulary = {
  id: 'records',
  operations: ['record.create', 'record.approve', 'record.execute', 'record.retire'],
  numericFields: [{ name: 'generation', path: 'details.generation' }],
};

async function trailWithEntries(): Promise<{
  trail: ClusterAuditTrail;
  loop: Loop;
  envelopes: AuditEnvelope[];
}> {
  const loop = new Loop();
  loop.arm({ proven: true, index: 0 } as ReadProof);
  const trail = new ClusterAuditTrail({ port: loop, register: loop.register });
  await trail.append({
    writer: 'platform',
    idempotencyKey: 'k-1',
    entry: draft({ id: 'a', operation: 'record.create', result: 'success', details: { generation: 1 } }),
  });
  await trail.append({
    writer: 'platform',
    idempotencyKey: 'k-2',
    entry: draft({
      id: 'b',
      operation: 'record.approve',
      result: 'denied',
      details: { generation: 1, rejectCode: 'E_AUDIT_EPOCH_STALE' },
    }),
  });
  await trail.append({
    writer: 'tenant/t-1',
    idempotencyKey: 'k-3',
    entry: draft({ id: 'c', operation: 'record.execute', result: 'failure', details: { rejectCode: 'CUSTOM_CODE' } }),
  });
  await trail.append({
    writer: 'platform',
    idempotencyKey: 'k-4',
    entry: draft({ id: 'd', operation: 'record.retire', result: 'success', details: { generation: 2 } }),
  });
  await trail.append({
    writer: 'platform',
    idempotencyKey: 'k-5',
    entry: draft({ id: 'e', operation: 'mystery-op', result: 'success', details: { generation: 0 } }),
  });
  const envelopes = await trail.range(1);
  return { trail, loop, envelopes };
}

describe('projectAudit', () => {
  it('projects an empty trail at LSN 0 with the domain-neutral vocabulary and a stable digest', () => {
    const projection = projectAudit([]);
    expect(projection.version).toBe(AUDIT_PROJECTION_VERSION);
    expect(projection.vocabulary).toMatchObject({ id: DEFAULT_PROJECTION_VOCABULARY.id });
    expect(projection.vocabulary.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(projection.operations).toEqual({ other: 0 });
    expect(projection.results).toEqual({ success: 0, failure: 0, denied: 0, other: 0 });
    expect(projection.rejectCodes).toEqual({
      E_AUDIT_KEY_CONFLICT: 0,
      E_AUDIT_EPOCH_STALE: 0,
      E_AUDIT_CAUSAL_MISSING: 0,
      E_AUDIT_NOT_ORDERED: 0,
      E_AUDIT_TIMEOUT: 0,
      other: 0,
    });
    expect(projection.numeric).toEqual([]);
    expect(projection.lsn).toBe(0);
    expect(projection.entries).toBe(0);
    expect(projection.heads).toEqual([]);
    expect(projection.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(projection.digest).toBe(projectAudit([], { upTo: 0 }).digest);
  });

  it('counts the supplied vocabulary, numeric selectors, heads and refuses wall-clock drift in the digest', async () => {
    const { envelopes } = await trailWithEntries();
    const projection = projectAudit(envelopes, { vocabulary: RECORD_VOCABULARY });
    expect(projection.lsn).toBe(5);
    expect(projection.entries).toBe(5);
    expect(projection.vocabulary).toMatchObject({ id: 'records' });
    expect(projection.operations).toEqual({
      'record.create': 1,
      'record.approve': 1,
      'record.execute': 1,
      'record.retire': 1,
      other: 1,
    });
    expect(projection.results).toEqual({ success: 3, failure: 1, denied: 1, other: 0 });
    expect(projection.rejectCodes).toEqual({
      E_AUDIT_KEY_CONFLICT: 0,
      E_AUDIT_EPOCH_STALE: 1,
      E_AUDIT_CAUSAL_MISSING: 0,
      E_AUDIT_NOT_ORDERED: 0,
      E_AUDIT_TIMEOUT: 0,
      other: 1,
    });
    expect(projection.numeric).toEqual([
      {
        name: 'generation',
        rows: [
          { value: 0, count: 1 },
          { value: 1, count: 2 },
          { value: 2, count: 1 },
        ],
      },
    ]);
    expect(projection.heads.map((head) => ({ writer: head.writer, seq: head.seq }))).toEqual([
      { writer: 'platform', seq: 4 },
      { writer: 'tenant/t-1', seq: 1 },
    ]);
    const { digest: _digest, ...body } = projection;
    expect(projection.digest).toBe(chainDigest(`${AUDIT_PROJECTION_DOMAIN}\n${canonicalJson(body)}`));
    expect(projectAudit(envelopes, { vocabulary: RECORD_VOCABULARY }).digest).toBe(projection.digest);
  });

  it('folds an unexpected runtime result into other and ignores a malformed code and numeric value', async () => {
    const { envelopes } = await trailWithEntries();
    const base = envelopes[0]!;
    const weird: AuditEnvelope = {
      ...base,
      lsn: 1,
      entry: {
        ...base.entry,
        result: 'unknown' as AuditEntryDraft['result'],
        details: { generation: 'two', rejectCode: 7 },
      },
    };
    const projection = projectAudit([weird], { vocabulary: RECORD_VOCABULARY });
    expect(projection.results.other).toBe(1);
    expect(projection.rejectCodes.other).toBe(0);
    expect(projection.numeric).toEqual([{ name: 'generation', rows: [] }]);

    for (const generation of ['two', null]) {
      const bad = projectAudit([{ ...base, lsn: 1, entry: { ...base.entry, details: { generation } } }], {
        vocabulary: RECORD_VOCABULARY,
      });
      expect(bad.numeric).toEqual([{ name: 'generation', rows: [] }]);
    }
    const bare = projectAudit([{ ...base, lsn: 1, entry: { ...base.entry, details: undefined } }], {
      vocabulary: RECORD_VOCABULARY,
    });
    expect(bare.numeric).toEqual([{ name: 'generation', rows: [] }]);
    expect(bare.rejectCodes.other).toBe(0);
  });

  it('cuts at upTo and matches projecting the prefix alone', async () => {
    const { envelopes } = await trailWithEntries();
    const atThree = projectAudit(envelopes, { upTo: 3, vocabulary: RECORD_VOCABULARY });
    expect(atThree.lsn).toBe(3);
    expect(atThree.entries).toBe(3);
    expect(atThree.operations['record.execute']).toBe(1);
    expect(atThree.operations['record.retire']).toBe(0);
    expect(atThree.heads.map((head) => head.writer)).toEqual(['platform', 'tenant/t-1']);
    expect(atThree.heads[0]!.seq).toBe(2);
    const prefix = projectAudit(envelopes.slice(0, 3), { vocabulary: RECORD_VOCABULARY });
    expect(atThree.digest).toBe(prefix.digest);
    const atOne = projectAudit(envelopes, { upTo: 1 });
    expect(atOne.digest).not.toBe(atThree.digest);
  });

  it('refuses an invalid upTo, an out-of-order trail and an entry without a valid link', async () => {
    const { envelopes } = await trailWithEntries();
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => projectAudit(envelopes, { upTo: bad })).toThrowError(AuditProjectionError);
      try {
        projectAudit(envelopes, { upTo: bad });
      } catch (error) {
        expect(error).toMatchObject({ code: 'E_AUDIT_PROJECTION_RANGE', reason: 'range' });
      }
    }
    expect(() => projectAudit(envelopes, { upTo: 6 })).toThrowError(/past the supplied trail/);
    const outOfOrder = [{ ...envelopes[0]!, lsn: 2 }, envelopes[1]!];
    try {
      projectAudit(outOfOrder);
      throw new Error('expected an order refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: 'E_AUDIT_PROJECTION_ORDER', reason: 'order' });
    }
    const unchained: AuditEnvelope = {
      ...envelopes[0]!,
      entry: { ...envelopes[0]!.entry, chain: undefined },
    };
    try {
      projectAudit([unchained]);
      throw new Error('expected an entry refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: 'E_AUDIT_PROJECTION_ENTRY', reason: 'entry' });
    }
    const links: unknown[] = [
      { ...envelopes[0]!.entry.chain!, writer: '' },
      { ...envelopes[0]!.entry.chain!, writer: 7 },
      { ...envelopes[0]!.entry.chain!, seq: 0 },
      { ...envelopes[0]!.entry.chain!, seq: '1' },
      { ...envelopes[0]!.entry.chain!, seq: 1.5 },
      { ...envelopes[0]!.entry.chain!, hash: 'XYZ' },
      { ...envelopes[0]!.entry.chain!, hash: 5 },
    ];
    for (const link of links) {
      const broken: AuditEnvelope = {
        ...envelopes[0]!,
        entry: { ...envelopes[0]!.entry, chain: link as never },
      };
      expect(() => projectAudit([broken])).toThrowError(AuditProjectionError);
    }
  });

  it('answers through the carrier after the read barrier and at a requested LSN', async () => {
    const { trail, loop } = await trailWithEntries();
    loop.arm({ proven: true, index: 5 } as ReadProof);
    const projection: AuditProjection = await trail.project({ vocabulary: RECORD_VOCABULARY });
    expect(loop.barrierCalls).toBe(1);
    expect(projection.lsn).toBe(5);
    expect(projection.operations['record.create']).toBe(1);
    const atTwo = await trail.project({ upTo: 2, vocabulary: RECORD_VOCABULARY });
    expect(atTwo.lsn).toBe(2);
    expect(atTwo.results.denied).toBe(1);
    expect(atTwo.operations['record.execute']).toBe(0);
  });
});
