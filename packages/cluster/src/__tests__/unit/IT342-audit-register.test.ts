/**
 * IT-342 — the replicated audit wire, register, verifier and replica decorator.
 *
 * Every assertion here is about one property of the cluster audit carrier: the entry's
 * bytes and its 13-element pre-image stay exactly what the node-side stores seal, the
 * register derives LSN, chain link, duplicate answers, epoch and causal checks from the
 * log alone, a damaged trail is reported rather than accepted, and the decorator keeps
 * audit entries away from the engine while carrying the register through snapshots.
 */

import { describe, expect, it, vi } from 'vitest';

import { GENESIS_DIGEST, chainPreimage, sealEntry, verifyTrail } from '@agentix-e/db-node/audit';
import type { AuditEntry } from '@agentix-e/db-node/core/types';

import {
  AUDIT_ENTRY_TYPE,
  AUDIT_MARKER,
  AUDIT_VERSION,
  auditPayload,
  decodeAudit,
  encodeAudit,
  type AuditCommand,
  type AuditEntryDraft,
} from '../../audit/AuditCommand';
import { AuditRegister, AuditTimeoutError, verifyAuditEnvelopes, type AuditEnvelope } from '../../audit/AuditRegister';
import { AuditReplica, frameAudits, unframeAudits, withAudits } from '../../audit/AuditReplica';
import type { ApplyEntry, IShardReplica } from '../../interfaces/IShardReplica';

function draft(overrides: Partial<AuditEntryDraft> = {}): AuditEntryDraft {
  return {
    id: 'entry-1',
    timestamp: '2026-12-17T00:00:00.000Z',
    operation: 'record.store',
    actor: 'control-plane',
    resource: 'record/k-1',
    result: 'success',
    severity: 'info',
    ...overrides,
  };
}

function command(overrides: Partial<AuditCommand> = {}): AuditCommand {
  return {
    id: 'req-1',
    op: 'append',
    writer: 'platform',
    idempotencyKey: 'key-1',
    causalParentHash: null,
    epoch: 0,
    entry: draft(),
    ...overrides,
  };
}

function proposed(cmd: AuditCommand, type = AUDIT_ENTRY_TYPE): string {
  return JSON.stringify({ msgId: cmd.id, command: type, type, data: encodeAudit(cmd) });
}

function absorb(register: AuditRegister, cmd: AuditCommand, index: number): boolean {
  return register.absorbProposed(proposed(cmd), index);
}

describe('audit wire form', () => {
  it('round-trips a command and preserves optional fields', () => {
    const cmd = command({
      idempotencyKey: 'k-2',
      entry: draft({ details: { generation: 3, tags: ['a', 'b'] }, traceId: 'trace-9' }),
      epoch: 4,
    });
    const decoded = decodeAudit(encodeAudit(cmd));
    expect(decoded).toEqual(cmd);
    expect(cmd.entry.details).toEqual({ generation: 3, tags: ['a', 'b'] });
  });

  it('treats non-audit payloads as engine entries', () => {
    expect(decodeAudit('{"key":"value"}')).toBe('marker');
    expect(decodeAudit('not json')).toBe('marker');
    expect(decodeAudit('null')).toBe('marker');
    expect(decodeAudit('["array"]')).toBe('marker');
    expect(decodeAudit('"text"')).toBe('marker');
    expect(decodeAudit('5')).toBe('marker');
    expect(decodeAudit('true')).toBe('marker');
    expect(auditPayload('{"key":"value"}')).toBeNull();
    expect(auditPayload('"text"')).toBeNull();
    expect(auditPayload('5')).toBeNull();
    expect(auditPayload('true')).toBeNull();
    expect(auditPayload('not json')).toBeNull();
    expect(auditPayload('null')).toBeNull();
    expect(auditPayload('{"command":"other","type":"other","data":"x"}')).toBeNull();
    expect(auditPayload('{"command":"cluster-audit","type":"cluster-audit","data":42}')).toBeNull();
    expect(auditPayload('{"command":"cluster-audit","type":"cluster-audit","data":"inner"}')).toBe('inner');
    expect(auditPayload('{"type":"cluster-audit","data":"inner"}')).toBe('inner');
  });

  it('reports an unknown envelope version separately from a malformed one', () => {
    const base = command();
    expect(decodeAudit(JSON.stringify({ ...JSON.parse(encodeAudit(base)), [AUDIT_MARKER]: 2 }))).toBe('version');
  });

  it('refuses every malformed shape by name', () => {
    const raw = JSON.parse(encodeAudit(command())) as Record<string, unknown>;
    const shapeCases: Array<Record<string, unknown>> = [
      { ...raw, id: '' },
      { ...raw, id: 7 },
      { ...raw, op: 'delete' },
      { ...raw, writer: '' },
      { ...raw, idempotencyKey: '' },
      { ...raw, causalParentHash: 'not-a-digest' },
      { ...raw, causalParentHash: 12 },
      { ...raw, causalParentHash: {} },
      { ...raw, causalParentHash: true },
      { ...raw, epoch: -1 },
      { ...raw, epoch: 1.5 },
      { ...raw, epoch: '1' },
      { ...raw, epoch: null },
      { ...raw, entry: null },
      { ...raw, entry: { ...draft(), id: '' } },
      { ...raw, entry: { ...draft(), timestamp: '' } },
      { ...raw, entry: { ...draft(), operation: 3 } },
      { ...raw, entry: { ...draft(), actor: '' } },
      { ...raw, entry: { ...draft(), resource: [] } },
      { ...raw, entry: { ...draft(), result: 'maybe' } },
      { ...raw, entry: { ...draft(), severity: 'trace' } },
      { ...raw, entry: { ...draft(), details: [] } },
      { ...raw, entry: { ...draft(), traceId: 5 } },
      { ...raw, entry: { ...draft(), chain: { writer: 'platform', seq: 1, prev: GENESIS_DIGEST, hash: 'x' } } },
    ];
    for (const candidate of shapeCases) {
      expect(decodeAudit(JSON.stringify(candidate))).toBe('shape');
    }
    expect(decodeAudit(JSON.stringify({ ...raw, causalParentHash: null }))).toMatchObject({ causalParentHash: null });
  });
});

describe('audit register', () => {
  it('seals an entry with the node chain primitives, byte for byte', () => {
    const register = new AuditRegister();
    const cmd = command();
    expect(absorb(register, cmd, 1)).toBe(true);
    const stored = register.envelope(1)!;
    const expected = sealEntry(draft(), 'platform', 1, GENESIS_DIGEST);
    expect(stored.entry.chain).toEqual(expected);
    expect(stored.entry.chain!.hash).toBe(sealEntry(draft(), 'platform', 1, GENESIS_DIGEST).hash);
    expect(chainPreimage(stored.entry, 'platform', 1, GENESIS_DIGEST)).toContain('db-node/audit/chain/v1');
    expect(verifyTrail(register.entries())).toMatchObject({ ok: true, entries: 1, writers: 1, anchored: 1 });
    expect(stored).toMatchObject({ lsn: 1, epoch: 0, idempotencyKey: 'key-1', causalParentHash: null });

    // Optional fields survive the round trip and are copied, not aliased.
    absorb(
      register,
      command({
        id: 'req-2',
        idempotencyKey: 'key-2',
        entry: draft({ id: 'entry-2', operation: 'record.execute', traceId: 'trace-7' }),
      }),
      2,
    );
    const withTrace = register.envelope(2)!;
    expect(withTrace.entry.traceId).toBe('trace-7');
    expect(withTrace.entry.details).toBeUndefined();
    expect(register.entries()[1]!.traceId).toBe('trace-7');
  });

  it('ignores engine entries and consumes damaged audit entries', () => {
    const register = new AuditRegister();
    expect(register.absorb({ index: 1, data: '{"key":"v"}' })).toBe(false);
    expect(register.absorb({ index: 2, data: JSON.stringify({ [AUDIT_MARKER]: 2 }) })).toBe(true);
    expect(register.absorb({ index: 3, data: JSON.stringify({ [AUDIT_MARKER]: 1, id: '' }) })).toBe(true);
    expect(register.state()).toMatchObject({ entries: 0, discarded: 2, appliedIndex: 3, writers: 0 });
    expect(register.absorbProposed('{"key":"v"}', 4)).toBe(false);
    expect(register.absorbProposed('not json', 5)).toBe(false);
  });

  it('assigns independent chains per writer and sorted heads', () => {
    const register = new AuditRegister();
    absorb(register, command({ id: 'r1', writer: 'tenant/z', idempotencyKey: 'k1' }), 1);
    absorb(register, command({ id: 'r2', writer: 'platform', idempotencyKey: 'k2' }), 2);
    absorb(
      register,
      command({ id: 'r3', writer: 'tenant/z', idempotencyKey: 'k3', entry: draft({ id: 'entry-2' }) }),
      3,
    );
    const heads = register.heads();
    expect(heads.map((head) => [head.writer, head.seq])).toEqual([
      ['platform', 1],
      ['tenant/z', 2],
    ]);
    expect(register.head('tenant/z')!.seq).toBe(2);
    expect(register.head('missing')).toBeUndefined();
    expect(register.lastLsn()).toBe(3);
    expect(register.state()).toMatchObject({ entries: 3, writers: 2, epoch: 0 });
    expect(verifyTrail(register.entries())).toMatchObject({ ok: true, entries: 3, writers: 2 });
  });

  it('answers an idempotent retry with the original envelope and refuses a conflicting draft', () => {
    const register = new AuditRegister();
    const cmd = command({ epoch: 1 });
    absorb(register, cmd, 1);
    const retry = command({ id: 'req-retry', epoch: 1 });
    absorb(register, retry, 2);
    expect(register.state().entries).toBe(1);
    expect(register.envelope(1)!.entry.id).toBe('entry-1');

    // Same key, different entry content: named refusal and state untouched.
    const conflict = command({ id: 'req-conflict', entry: draft({ id: 'entry-other' }) });
    absorb(register, conflict, 3);
    expect(register.state().entries).toBe(1);
    expect(register.envelope(1)!.entry.id).toBe('entry-1');
    expect(register.state().discarded).toBe(0);
  });

  it('resolves waiters with duplicate, conflict and causal answers', async () => {
    const register = new AuditRegister();
    const first = register.expect('w1', 500);
    absorb(register, command({ id: 'w1', epoch: 1 }), 1);
    expect(await first.answer).toMatchObject({ ok: true, duplicate: false });

    const duplicate = register.expect('w2', 500);
    absorb(register, command({ id: 'w2' }), 2);
    expect(await duplicate.answer).toMatchObject({ ok: true, duplicate: true });

    const conflict = register.expect('w3', 500);
    absorb(register, command({ id: 'w3', entry: draft({ operation: 'other' }) }), 3);
    expect(await conflict.answer).toMatchObject({ ok: false, code: 'E_AUDIT_KEY_CONFLICT' });

    const epoch = register.expect('w4', 500);
    absorb(register, command({ id: 'w4', idempotencyKey: 'new-key', epoch: 0 }), 4);
    expect(await epoch.answer).toMatchObject({ ok: false, code: 'E_AUDIT_EPOCH_STALE' });

    const causal = register.expect('w5', 500);
    absorb(register, command({ id: 'w5', idempotencyKey: 'new-key-2', epoch: 1, causalParentHash: 'f'.repeat(64) }), 5);
    expect(await causal.answer).toMatchObject({ ok: false, code: 'E_AUDIT_CAUSAL_MISSING' });
  });

  it('advances the epoch watermark and accepts a causal parent that already committed', async () => {
    const register = new AuditRegister();
    absorb(register, command({ id: 'e1', epoch: 2 }), 1);
    const parent = register.envelope(1)!.entry.chain!.hash;
    const second = register.expect('e2', 500);
    absorb(
      register,
      command({
        id: 'e2',
        idempotencyKey: 'key-2',
        epoch: 3,
        causalParentHash: parent,
        entry: draft({ id: 'entry-2', operation: 'record.execute' }),
      }),
      2,
    );
    const answer = await second.answer;
    expect(answer).toMatchObject({ ok: true, duplicate: false });
    if (answer.ok) {
      expect(answer.envelope.lsn).toBe(2);
      expect(answer.envelope.causalParentHash).toBe(parent);
      expect(answer.envelope.epoch).toBe(3);
    }
    expect(register.state().epoch).toBe(3);
    const stale = register.expect('e3', 500);
    absorb(register, command({ id: 'e3', idempotencyKey: 'key-3', epoch: 2 }), 3);
    expect(await stale.answer).toMatchObject({ ok: false, code: 'E_AUDIT_EPOCH_STALE', currentEpoch: 3 });
    // A lower epoch that arrives after a higher one leaves the register unchanged.
    absorb(register, command({ id: 'e4', idempotencyKey: 'key-4', epoch: 1 }), 4);
    expect(register.state()).toMatchObject({ entries: 2, epoch: 3 });
  });

  it('acknowledges replayed indexes without applying them twice', () => {
    const register = new AuditRegister();
    absorb(register, command({ id: 'x1' }), 5);
    expect(register.state()).toMatchObject({ entries: 1, appliedIndex: 5 });
    expect(register.absorb({ index: 5, data: encodeAudit(command({ id: 'x2', idempotencyKey: 'k2' })) })).toBe(true);
    expect(register.state().entries).toBe(1);
    // Index 0 marks a register that has no log position: it is still applied once.
    expect(register.absorb({ index: 0, data: encodeAudit(command({ id: 'x3', idempotencyKey: 'k3' })) })).toBe(true);
    expect(register.state().entries).toBe(2);
  });

  it('copies everything it hands out and everything it takes in', () => {
    const register = new AuditRegister();
    const inputDetails = { nested: { n: 1 } };
    absorb(register, command({ entry: draft({ details: inputDetails, traceId: undefined }) }), 1);
    inputDetails.nested.n = 99;
    const first = register.envelope(1)!;
    first.entry.details!.nested = { n: 42 };
    first.entry.chain!.hash = 'tampered';
    const stored = register.envelope(1)!;
    expect(stored.entry.details).toEqual({ nested: { n: 1 } });
    expect(stored.entry.chain!.hash).toMatch(/^[0-9a-f]{64}$/);
    const entries = register.entries();
    entries[0]!.details!.nested = { n: 7 };
    expect(register.entries()[0]!.details).toEqual({ nested: { n: 1 } });
    const range = register.range(1);
    range[0]!.entry.id = 'mutated';
    expect(register.envelope(1)!.entry.id).toBe('entry-1');
    expect(register.head('platform')!.hash).toBe(stored.entry.chain!.hash);
    // Optional keys that were absent stay absent on the copies handed out.
    expect(Object.keys(register.envelope(1)!.entry)).not.toContain('traceId');
    expect(Object.keys(register.envelope(1)!.entry)).toContain('chain');
    expect(Object.keys(register.entries()[0]!)).not.toContain('traceId');
  });

  it('skips the register entirely for a proposed payload that is not an audit command', () => {
    const register = new AuditRegister();
    const absorbSpy = vi.spyOn(register, 'absorb');
    expect(register.absorbProposed('{"key":"v"}', 1)).toBe(false);
    expect(register.absorbProposed('{"command":"cluster-audit","type":"cluster-audit","data":7}', 2)).toBe(false);
    expect(absorbSpy).not.toHaveBeenCalled();
    expect(register.absorbProposed(proposed(command({ id: 'p1' })), 3)).toBe(true);
    expect(absorbSpy).toHaveBeenCalledTimes(1);
  });

  it('unrefs the waiter timer so a pending expectation cannot hold a process open', () => {
    const register = new AuditRegister();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: any[]) => void,
      ms?: number,
      ...args: any[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...args) as any;
      const original = handle.unref.bind(handle);
      handle.unref = () => {
        unref();
        return original();
      };
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const pending = register.expect('waiter', 25);
      expect(unref).toHaveBeenCalledTimes(1);
      pending.abandon();
    } finally {
      spy.mockRestore();
    }
  });

  it('reads envelopes and ranges by LSN with boundary answers', () => {
    const register = new AuditRegister();
    expect(register.envelope(1)).toBeUndefined();
    expect(register.range(1)).toEqual([]);
    absorb(register, command({ id: 'r1', idempotencyKey: 'k1' }), 1);
    absorb(register, command({ id: 'r2', idempotencyKey: 'k2', entry: draft({ id: 'entry-2' }) }), 2);
    absorb(register, command({ id: 'r3', idempotencyKey: 'k3', entry: draft({ id: 'entry-3' }) }), 3);
    expect(register.envelope(0)).toBeUndefined();
    expect(register.envelope(4)).toBeUndefined();
    expect(register.range(2).map((envelope) => envelope.lsn)).toEqual([2, 3]);
    expect(register.range(2, 2).map((envelope) => envelope.lsn)).toEqual([2]);
    expect(register.range(1, 99).map((envelope) => envelope.lsn)).toEqual([1, 2, 3]);
    expect(register.range(4)).toEqual([]);
    expect(register.range(3, 1)).toEqual([]);
    expect(register.range(2, 1)).toEqual([]);
    expect(register.range(1, -1)).toEqual([]);
  });

  it('fails a waiter that is never answered and drops an abandoned waiter', async () => {
    const register = new AuditRegister();
    const pending = register.expect('never', 5);
    expect(register.state().waiting).toBe(1);
    await expect(pending.answer).rejects.toBeInstanceOf(AuditTimeoutError);
    expect(register.state().waiting).toBe(0);
    const abandoned = register.expect('abandoned', 5_000);
    abandoned.abandon();
    expect(register.state().waiting).toBe(0);
    abandoned.abandon();

    const answer = register.expect('answered', 500);
    absorb(register, command({ id: 'answered' }), 1);
    expect(await answer.answer).toMatchObject({ ok: true });
    expect(await new AuditTimeoutError('x', 5).message).toContain('within 5ms');
  });
});

describe('audit verification over stored and damaged trails', () => {
  function populated(): AuditRegister {
    const register = new AuditRegister();
    absorb(register, command({ id: 'v1', writer: 'platform', idempotencyKey: 'k1' }), 1);
    absorb(
      register,
      command({
        id: 'v2',
        writer: 'platform',
        idempotencyKey: 'k2',
        entry: draft({ id: 'entry-2', operation: 'record.execute' }),
      }),
      2,
    );
    absorb(
      register,
      command({
        id: 'v3',
        writer: 'tenant/acme',
        idempotencyKey: 'k3',
        entry: draft({ id: 'entry-3', actor: 'tenant' }),
      }),
      3,
    );
    return register;
  }

  it('reports a clean trail with chains, heads and an empty anchor verdict', () => {
    const report = populated().verify();
    expect(report).toMatchObject({
      ok: true,
      entries: 3,
      firstLsn: 1,
      lastLsn: 3,
      globalOrder: true,
      epochOk: true,
      causalGaps: 0,
      duplicateKeys: 0,
      anchorFloor: [],
    });
    expect(report.trail.ok).toBe(true);
    expect(report.chains.map((head) => head.writer)).toEqual(['platform', 'tenant/acme']);
    expect(report.external).toEqual({
      provided: 0,
      matched: 0,
      unanchored: 0,
      mismatched: [],
      headAnchored: [],
      headUnanchored: ['platform', 'tenant/acme'],
      anchored: false,
    });
    expect(populated().verify({ requireAnchors: true }).ok).toBe(false);
    expect(new AuditRegister().verify()).toMatchObject({ ok: true, entries: 0, firstLsn: 0, lastLsn: 0 });
  });

  it('agrees with a supplied anchor floor, sorted by writer', () => {
    const register = populated();
    const floor = new Map([
      ['platform', { writer: 'platform', seq: 1, hash: register.range(1, 1)[0]!.entry.chain!.hash }],
    ]);
    const report = register.verify({ anchor: floor });
    expect(report.ok).toBe(true);
    expect(report.trail).toMatchObject({ anchored: 2, unanchored: 0 });
    expect(report.anchorFloor).toEqual([{ writer: 'platform', seq: 1, hash: floor.get('platform')!.hash }]);
  });

  it('checks external anchors against positions and writer heads', () => {
    const register = populated();
    const head = register.head('platform')!;
    const older = register.range(1, 1)[0]!.entry.chain!;
    const tenantHead = register.head('tenant/acme')!;
    const anchoredReport = register.verify({
      anchors: [head, { ...tenantHead }],
      requireAnchors: true,
    });
    expect(anchoredReport.ok).toBe(true);
    expect(anchoredReport.external).toMatchObject({
      provided: 2,
      matched: 2,
      unanchored: 0,
      mismatched: [],
      headAnchored: ['platform', 'tenant/acme'],
      headUnanchored: [],
      anchored: true,
    });

    const partial = register.verify({ anchors: [older] });
    expect(partial.ok).toBe(true);
    expect(partial.external).toMatchObject({
      provided: 1,
      matched: 1,
      headAnchored: [],
      headUnanchored: ['platform', 'tenant/acme'],
      anchored: false,
    });
    expect(register.verify({ anchors: [older], requireAnchors: true }).ok).toBe(false);

    const missing = register.verify({ anchors: [{ writer: 'platform', seq: 9, hash: 'a'.repeat(64) }] });
    expect(missing.ok).toBe(false);
    expect(missing.external).toMatchObject({ provided: 1, matched: 0, unanchored: 1, anchored: false });

    const wrong = register.verify({ anchors: [{ writer: 'platform', seq: 2, hash: 'b'.repeat(64) }] });
    expect(wrong.ok).toBe(false);
    expect(wrong.external.mismatched).toEqual([
      { writer: 'platform', seq: 2, hash: 'b'.repeat(64), reason: 'hash-mismatch' },
    ]);

    const unknownWriter = register.verify({ anchors: [{ writer: 'ghost', seq: 1, hash: 'c'.repeat(64) }] });
    expect(unknownWriter.external.unanchored).toBe(1);
  });

  it('reports global-order, epoch, key and causal damage in a hand-built trail', () => {
    const good = populated().range(1, 3);
    expect(verifyAuditEnvelopes(good).ok).toBe(true);

    const wrongLsn = good.map((envelope, i) => (i === 2 ? { ...envelope, lsn: 7 } : envelope));
    const lsnReport = verifyAuditEnvelopes(wrongLsn);
    expect(lsnReport).toMatchObject({ ok: false, globalOrder: false });
    expect(lsnReport.lastLsn).toBe(7);

    const duplicateKey = good.map((envelope, i) => (i === 2 ? { ...envelope, idempotencyKey: 'k1' } : envelope));
    expect(verifyAuditEnvelopes(duplicateKey)).toMatchObject({ ok: false, duplicateKeys: 1 });

    const epochRegressed = good.map((envelope, i) => (i === 1 ? { ...envelope, epoch: 5 } : envelope));
    expect(verifyAuditEnvelopes(epochRegressed)).toMatchObject({ ok: false, epochOk: false });

    const causalGap = good.map((envelope, i) =>
      i === 1 ? { ...envelope, causalParentHash: 'e'.repeat(64) } : envelope,
    );
    expect(verifyAuditEnvelopes(causalGap)).toMatchObject({ ok: false, causalGaps: 1 });

    const tampered = good.map((envelope, i) =>
      i === 0
        ? {
            ...envelope,
            entry: { ...envelope.entry, operation: 'record.tampered' } as AuditEntry,
          }
        : envelope,
    );
    const tamperedReport = verifyAuditEnvelopes(tampered);
    expect(tamperedReport.ok).toBe(false);
    expect(tamperedReport.trail.ok).toBe(false);
    expect(tamperedReport.trail.firstFailure?.reason).toBe('content');

    const swapped: AuditEnvelope[] = [good[1]!, good[0]!, good[2]!].map((envelope, i) => ({
      ...envelope,
      lsn: i + 1,
    }));
    const swappedReport = verifyAuditEnvelopes(swapped);
    expect(swappedReport.ok).toBe(false);
    expect(swappedReport.globalOrder).toBe(true);
    expect(swappedReport.trail.ok).toBe(false);
  });
});

describe('audit snapshot encoding', () => {
  function populated(): AuditRegister {
    const register = new AuditRegister();
    absorb(
      register,
      command({
        id: 's1',
        epoch: 2,
        entry: draft({ details: { generation: 1 } }),
      }),
      1,
    );
    absorb(
      register,
      command({
        id: 's2',
        idempotencyKey: 'key-2',
        epoch: 3,
        causalParentHash: register.envelope(1)!.entry.chain!.hash,
        entry: draft({ id: 'entry-2', operation: 'record.execute' }),
      }),
      2,
    );
    return register;
  }

  it('round-trips a trail, its epoch watermark and its idempotency answers', () => {
    const source = populated();
    const encoded = source.encode();
    const restored = new AuditRegister();
    restored.decode(encoded);
    expect(restored.state()).toEqual({
      entries: 2,
      appliedIndex: 0,
      discarded: 0,
      waiting: 0,
      epoch: 3,
      writers: 1,
    });
    expect(restored.entries()).toEqual(source.entries());
    expect(restored.heads()).toEqual(source.heads());
    expect(restored.verify().ok).toBe(true);

    // After a restore, a retry of a known key is still a duplicate and a conflict still refused.
    absorb(restored, command({ id: 's3', idempotencyKey: 'key-1', epoch: 2 }), 3);
    expect(restored.state().entries).toBe(2);
    absorb(restored, command({ id: 's4', idempotencyKey: 'key-1', epoch: 2, entry: draft({ id: 'other' }) }), 4);
    expect(restored.state().entries).toBe(2);
    const stale = restored.expect('s5', 500);
    absorb(restored, command({ id: 's5', idempotencyKey: 'key-3', epoch: 1 }), 5);
    return expect(stale.answer).resolves.toMatchObject({ ok: false, code: 'E_AUDIT_EPOCH_STALE' });
  });

  it('refuses a snapshot that does not verify, field by field', () => {
    const source = populated();
    const parsed = JSON.parse(source.encode()) as {
      version: number;
      epoch: number;
      envelopes: Array<Record<string, unknown>>;
    };
    const clone = (): typeof parsed => JSON.parse(JSON.stringify(parsed)) as typeof parsed;

    const cases: Array<(value: typeof parsed) => void> = [
      (value) => (value.version = 2),
      (value) => (value.epoch = -1),
      (value) => (value.epoch = 'two' as unknown as number),
      (value) => (value.epoch = 1.5),
      (value) => ((value as unknown as Record<string, unknown>)['envelopes'] = {}),
      (value) => (value.epoch = 1),
      (value) => (value.envelopes[0] = null as unknown as Record<string, unknown>),
      (value) => (value.envelopes[0]!['entry'] = null),
      (value) => (value.envelopes[1]!['lsn'] = 5),
      (value) => (value.envelopes[0]!['epoch'] = -1),
      (value) => (value.envelopes[0]!['epoch'] = 1.5),
      (value) => (value.envelopes[0]!['epoch'] = '0' as unknown as number),
      (value) => (value.envelopes[1]!['epoch'] = 1),
      (value) => (value.envelopes[1]!['idempotencyKey'] = ''),
      (value) => (value.envelopes[1]!['causalParentHash'] = 'bad'),
      (value) => (value.envelopes[1]!['causalParentHash'] = 42 as unknown as string),
      (value) => (value.envelopes[1]!['causalParentHash'] = 'f'.repeat(64)),
      (value) => (value.envelopes[1]!['idempotencyKey'] = 'key-1'),
      (value) => ((value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] = 'broken'),
      (value) => {
        const entry = value.envelopes[0]!['entry'] as Record<string, unknown>;
        entry['operation'] = 'rewritten';
      },
      (value) => {
        const entry = value.envelopes[0]!['entry'] as Record<string, unknown>;
        entry['result'] = 'maybe';
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['writer'] = '';
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['seq'] = 0;
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['seq'] = 1.5;
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['seq'] = '1' as unknown as number;
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['prev'] = 'short';
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['prev'] = 7 as unknown as string;
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['hash'] = 'short';
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['hash'] = 7 as unknown as string;
      },
      (value) => {
        const link = (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] as Record<string, unknown>;
        link['seq'] = 2;
        link['prev'] = 'a'.repeat(64);
      },
      (value) => {
        const entry = value.envelopes[1]!['entry'] as Record<string, unknown>;
        const link = entry['chain'] as Record<string, unknown>;
        link['seq'] = 3;
        link['prev'] = 'b'.repeat(64);
        link['hash'] = 'c'.repeat(64);
        entry['operation'] = 'rewritten';
      },
    ];
    // A resealed entry is internally valid; only chain continuity can reject it.
    const reseal = (value: typeof parsed, at: number, writer: string, seq: number, prev: string): void => {
      const entry = value.envelopes[at]!['entry'] as Record<string, unknown>;
      const { chain: _chain, ...fields } = entry;
      entry['chain'] = sealEntry(fields as unknown as AuditEntryDraft, writer, seq, prev);
    };
    cases.push((value) => reseal(value, 0, 'solo', 2, GENESIS_DIGEST));
    cases.push((value) => reseal(value, 1, 'platform', 5, 'd'.repeat(64)));
    cases.push((value) => reseal(value, 1, 'platform', 3, 'd'.repeat(64)));
    cases.push((value) => reseal(value, 1, 'platform', 2, GENESIS_DIGEST));
    for (const mutate of cases) {
      const candidate = clone();
      mutate(candidate);
      const target = new AuditRegister();
      expect(() => target.decode(JSON.stringify(candidate))).toThrow(/audit snapshot: /);
      expect(target.state().entries).toBe(0);
    }
    expect(() => new AuditRegister().decode('not json')).toThrow('audit snapshot: not JSON');
    expect(() => new AuditRegister().decode('[]')).toThrow('audit snapshot: not an object');
    expect(() => new AuditRegister().decode('{"version":1,"epoch":0,"envelopes":{}}')).toThrow(
      'audit snapshot: envelopes is not an array',
    );
  });

  it('accepts a snapshot with an epoch watermark ahead of its envelopes', () => {
    const parsed = JSON.parse(populated().encode()) as { version: number; epoch: number; envelopes: unknown[] };
    parsed.epoch = 9;
    const target = new AuditRegister();
    target.decode(JSON.stringify(parsed));
    expect(target.state().epoch).toBe(9);
    const stale = target.expect('s', 500);
    absorb(target, command({ id: 's', idempotencyKey: 'fresh', epoch: 3 }), 3);
    return expect(stale.answer).resolves.toMatchObject({ ok: false, code: 'E_AUDIT_EPOCH_STALE', currentEpoch: 9 });
  });
});

describe('audit replica decorator', () => {
  class FakeInner implements IShardReplica {
    applied: ApplyEntry[] = [];
    restored: Buffer | null = null;
    innerApplied = 0;
    snapshotBytes = Buffer.from('engine-snapshot');

    async apply(entry: ApplyEntry): Promise<void> {
      this.applied.push(entry);
      this.innerApplied = Math.max(this.innerApplied, entry.index);
    }

    async getAppliedIndex(): Promise<number> {
      return this.innerApplied;
    }

    lastAppliedIndex(): number {
      return this.innerApplied;
    }

    shardId(): number {
      return 3;
    }

    async snapshot(boundaryIndex?: number): Promise<Buffer> {
      return Buffer.concat([this.snapshotBytes, Buffer.from(`:${boundaryIndex ?? 0}`)]);
    }

    async restore(snapshot: Buffer): Promise<void> {
      this.restored = snapshot;
    }

    async dataSize(): Promise<number> {
      return 12;
    }
  }

  it('consumes audit entries before the engine and reports the higher watermark', async () => {
    const inner = new FakeInner();
    const { replica, register } = withAudits(inner);
    const entry: ApplyEntry = { index: 1, term: 1, command: AUDIT_ENTRY_TYPE, data: encodeAudit(command()) };
    await replica.apply(entry);
    expect(inner.applied).toEqual([]);
    expect(register.state().entries).toBe(1);
    expect(replica.lastAppliedIndex()).toBe(1);
    expect(await replica.getAppliedIndex()).toBe(1);
    expect(replica.register).toBe(register);

    await replica.apply({ index: 2, term: 1, command: 'kv', data: '{"key":"v"}' });
    expect(inner.applied).toHaveLength(1);
    expect(replica.lastAppliedIndex()).toBe(2);
    expect(inner.innerApplied).toBe(2);
    expect(replica.shardId()).toBe(3);
  });

  it('keeps a lower inner watermark when audit entries are ahead or behind', async () => {
    const inner = new FakeInner();
    inner.innerApplied = 10;
    const register = new AuditRegister();
    const replica = new AuditReplica(inner, register);
    await replica.apply({ index: 4, term: 1, command: AUDIT_ENTRY_TYPE, data: encodeAudit(command()) });
    expect(replica.lastAppliedIndex()).toBe(10);
    expect(await replica.getAppliedIndex()).toBe(10);
    await replica.apply({ index: 3, term: 1, command: 'kv', data: '{"key":"v"}' });
    expect(inner.innerApplied).toBe(10);
  });

  it('frames the register in front of the engine snapshot and passes unframed snapshots through', async () => {
    const inner = new FakeInner();
    const { replica, register } = withAudits(inner);
    await replica.apply({ index: 1, term: 1, command: AUDIT_ENTRY_TYPE, data: encodeAudit(command()) });
    const snap = await replica.snapshot(7);
    const unframed = unframeAudits(snap)!;
    expect(unframed.audits).toBe(register.encode());
    expect(unframed.inner.toString()).toBe('engine-snapshot:7');

    const restoredInner = new FakeInner();
    const target = new AuditReplica(restoredInner, new AuditRegister());
    await target.restore(snap);
    expect(restoredInner.restored!.toString()).toBe('engine-snapshot:7');
    expect(target.register.entries()).toEqual(register.entries());

    const raw = Buffer.from('plain-engine-bytes');
    await target.restore(raw);
    expect(restoredInner.restored).toBe(raw);

    expect(await replica.dataSize()).toBe(12 + Buffer.byteLength(register.encode()));
  });

  it('refuses a snapshot frame with an unknown version or a truncated body', () => {
    expect(unframeAudits(Buffer.from('short'))).toBeNull();
    expect(unframeAudits(Buffer.from('XXXX0000000000000000'))).toBeNull();
    const framed = frameAudits('{}', Buffer.from('inner'));
    const badVersion = Buffer.from(framed);
    badVersion.writeUInt32BE(9, 4);
    expect(() => unframeAudits(badVersion)).toThrow('unsupported frame version 9');
    const truncated = framed.subarray(0, 13);
    expect(() => unframeAudits(truncated)).toThrow(/header claims/);
  });
});
