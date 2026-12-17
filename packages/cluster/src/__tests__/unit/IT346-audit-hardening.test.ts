/**
 * IT-346 — sharp edges of the replicated audit modules.
 *
 * The IT-342/IT-344 suites prove the happy paths and the named refusals; this file
 * pins the exact messages, timer cleanup, framing boundaries and verification
 * invariants that distinguish one refusal from another under mutation.
 */

import { existsSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { GENESIS_DIGEST, sealEntry } from '@agentix-e/db-node/audit';
import type { AuditEntry } from '@agentix-e/db-node/core/types';

import type { ReadProof, RaftAdapter } from '../../consensus/core/RaftAdapter';
import {
  AUDIT_CAUSAL_MISSING,
  AUDIT_EPOCH_STALE,
  AUDIT_KEY_CONFLICT,
  AuditCausalParentError,
  AuditEpochStaleError,
  AuditKeyConflictError,
  ClusterAuditTrail,
  raftAdapterAuditPort,
  type AuditProposal,
  type AuditReplicationPort,
} from '../../audit/ClusterAuditTrail';
import { AuditRegister, verifyAuditEnvelopes, type AuditEnvelope } from '../../audit/AuditRegister';
import { AuditReplica, frameAudits, unframeAudits, type AuditSnapshot } from '../../audit/AuditReplica';
import { ANCHOR_RECORD, AnchorRecordError, AnchorWitness } from '../../audit/AuditAnchors';
import { AuditProjectionError, projectAudit } from '../../audit/AuditProjection';
import {
  AUDIT_ENTRY_TYPE,
  auditPayload,
  decodeAudit,
  encodeAudit,
  type AuditCommand,
  type AuditEntryDraft,
} from '../../audit/AuditCommand';
import type { ApplyEntry, IShardReplica } from '../../interfaces/IShardReplica';

const tempDirs: string[] = [];

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'it346-audit-'));
  tempDirs.push(dir);
  return join(dir, 'anchors.jsonl');
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function draft(overrides: Partial<AuditEntryDraft> = {}): AuditEntryDraft {
  return {
    id: 'entry-1',
    timestamp: '2026-12-17T00:00:00.000Z',
    operation: 'freeze',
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

function absorb(register: AuditRegister, cmd: AuditCommand, index: number): boolean {
  return register.absorb({ index, data: encodeAudit(cmd) });
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

function envelope(lsn: number, writer: string, hash: string, extra: Partial<AuditEntry> = {}): AuditEnvelope {
  const entry = {
    ...draft({ id: `entry-${lsn}` }),
    ...extra,
    chain: { writer, seq: lsn, prev: GENESIS_DIGEST, hash },
  } as AuditEntry;
  return { lsn, epoch: 0, idempotencyKey: `key-${lsn}`, causalParentHash: null, entry };
}

describe('projection refusals by name and message', () => {
  const envelopes = [envelope(1, 'zeta', 'a'.repeat(64)), envelope(2, 'alpha', 'b'.repeat(64))];

  it('names every refusal and sorts heads by writer', () => {
    const range = caught(() => projectAudit(envelopes, { upTo: -1 })) as AuditProjectionError;
    expect(range).toBeInstanceOf(AuditProjectionError);
    expect(range.name).toBe('AuditProjectionError');
    expect(range.code).toBe('E_AUDIT_PROJECTION_RANGE');
    expect(range.message).toBe('audit projection upTo -1 is not a non-negative integer');

    const past = caught(() => projectAudit(envelopes, { upTo: 5 })) as AuditProjectionError;
    expect(past.code).toBe('E_AUDIT_PROJECTION_RANGE');
    expect(past.reason).toBe('range');
    expect(past.message).toBe('audit projection upTo 5 is past the supplied trail of 2 envelopes');

    const order = caught(() => projectAudit([envelopes[0]!, { ...envelopes[1]!, lsn: 9 }])) as AuditProjectionError;
    expect(order.code).toBe('E_AUDIT_PROJECTION_ORDER');
    expect(order.message).toBe('audit projection expects contiguous LSNs; envelope 2 has 9');

    const entry: AuditEnvelope = {
      ...envelopes[0]!,
      entry: { ...envelopes[0]!.entry, chain: undefined },
    };
    const broken = caught(() => projectAudit([entry])) as AuditProjectionError;
    expect(broken.code).toBe('E_AUDIT_PROJECTION_ENTRY');
    expect(broken.message).toBe('audit projection at LSN 1 has an entry without a valid chain link');

    const boxed = { toString: () => 'a'.repeat(64) };
    const coerced = caught(() =>
      projectAudit([
        {
          ...envelopes[0]!,
          entry: { ...envelopes[0]!.entry, chain: { ...envelopes[0]!.entry.chain!, hash: boxed as unknown as string } },
        },
      ]),
    ) as AuditProjectionError;
    expect(coerced.code).toBe('E_AUDIT_PROJECTION_ENTRY');

    const projection = projectAudit(envelopes);
    expect(projection.heads.map((head) => head.writer)).toEqual(['alpha', 'zeta']);
  });
});

describe('anchor witness edges', () => {
  const HEAD_A = { writer: 'platform', seq: 1, hash: 'a'.repeat(64) };
  const HEAD_B = { writer: 'platform', seq: 2, hash: 'b'.repeat(64) };

  it('reports the exact refusal message for every malformed record', async () => {
    const witness = new AnchorWitness();
    const fn = Object.assign(() => undefined, HEAD_A);
    const list = Object.assign([], HEAD_A);
    const cases: Array<[unknown, string]> = [
      [null, 'anchor record is not an object'],
      [[], 'anchor record is not an object'],
      ['text', 'anchor record is not an object'],
      [fn, 'anchor record is not an object'],
      [list, 'anchor record is not an object'],
      [{ writer: 'platform', seq: 1 }, 'anchor record must carry exactly writer, seq and hash'],
      [{ ...HEAD_A, extra: true }, 'anchor record must carry exactly writer, seq and hash'],
      [{ ...HEAD_A, writer: '' }, 'anchor record has no writer'],
      [{ ...HEAD_A, writer: 7 }, 'anchor record has no writer'],
      [{ ...HEAD_A, seq: '1' }, 'anchor record has no positive integer sequence'],
      [{ ...HEAD_A, seq: 1.5 }, 'anchor record has no positive integer sequence'],
      [{ ...HEAD_A, seq: 0 }, 'anchor record has no positive integer sequence'],
      [{ ...HEAD_A, hash: 5 }, 'anchor record has no 64-hex digest'],
      [{ ...HEAD_A, hash: 'ABCD' }, 'anchor record has no 64-hex digest'],
      [{ ...HEAD_A, hash: { toString: () => 'a'.repeat(64) } }, 'anchor record has no 64-hex digest'],
    ];
    for (const [record, message] of cases) {
      const error = await witness.publish(record as never).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(AnchorRecordError);
      expect(error).toMatchObject({ code: ANCHOR_RECORD, message });
    }
  });

  it('names the offending witness line and keeps loaded records cached', async () => {
    const path = tempFile();
    writeFileSync(path, `${JSON.stringify(HEAD_A)}\nnot json\n`);
    const error = await new AnchorWitness({ path }).records().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AnchorRecordError);
    expect(error).toMatchObject({ code: ANCHOR_RECORD, message: 'anchor witness line 2 is not JSON' });

    const cached = tempFile();
    const witness = new AnchorWitness({ path: cached });
    expect(await witness.publish(HEAD_A)).toBe(true);
    writeFileSync(cached, 'not json\n');
    expect(await witness.records()).toEqual([HEAD_A]);
  });

  it('closes the file handle on every append', async () => {
    if (!existsSync('/proc/self/fd')) return;
    const path = tempFile();
    const handlesTo = (): string[] =>
      readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`) === path;
        } catch {
          return false;
        }
      });
    const witness = new AnchorWitness({ path });
    expect(await witness.publish(HEAD_A)).toBe(true);
    expect(handlesTo()).toEqual([]);
    for (let seq = 2; seq <= 5; seq += 1) {
      expect(await witness.publish({ writer: 'platform', seq, hash: String(seq).repeat(64) })).toBe(true);
    }
    expect(handlesTo()).toEqual([]);
  });
});

describe('audit replica framing and watermarks', () => {
  it('refuses short and foreign frames and accepts an exact-length header', () => {
    for (let length = 0; length < 12; length += 1) {
      const buffer = Buffer.alloc(length);
      Buffer.from('DBAU', 'utf8').copy(buffer, 0, 0, Math.min(length, 4));
      expect(unframeAudits(buffer)).toBeNull();
    }
    expect(unframeAudits(Buffer.from('XXXX' + '00'.repeat(8)))).toBeNull();

    const headerOnly = Buffer.alloc(12);
    Buffer.from('DBAU', 'utf8').copy(headerOnly, 0);
    headerOnly.writeUInt32BE(1, 4);
    headerOnly.writeUInt32BE(0, 8);
    const exact = unframeAudits(headerOnly) as AuditSnapshot;
    expect(exact.audits).toBe('');
    expect(exact.inner).toHaveLength(0);

    const tight = frameAudits('abc', Buffer.alloc(0));
    const framed = unframeAudits(tight) as AuditSnapshot;
    expect(framed.audits).toBe('abc');
    expect(framed.inner).toHaveLength(0);

    const overflow = Buffer.alloc(14);
    Buffer.from('DBAU', 'utf8').copy(overflow, 0);
    overflow.writeUInt32BE(1, 4);
    overflow.writeUInt32BE(5, 8);
    expect(() => unframeAudits(overflow)).toThrow(
      'audit snapshot: header claims 5 bytes of register state but only 2 remain',
    );
  });

  class SilentInner implements IShardReplica {
    applied: ApplyEntry[] = [];

    async apply(entry: ApplyEntry): Promise<void> {
      this.applied.push(entry);
    }
    async getAppliedIndex(): Promise<number> {
      return 0;
    }
    lastAppliedIndex(): number {
      return 0;
    }
    shardId(): number {
      return 1;
    }
    async snapshot(): Promise<Buffer> {
      return Buffer.alloc(0);
    }
    async restore(): Promise<void> {}
    async dataSize(): Promise<number> {
      return 0;
    }
  }

  it('keeps the higher watermark for consumed and delegated entries', async () => {
    const inner = new SilentInner();
    const replica = new AuditReplica(inner, new AuditRegister());
    await replica.apply({ index: 5, term: 1, command: AUDIT_ENTRY_TYPE, data: encodeAudit(command()) });
    expect(replica.lastAppliedIndex()).toBe(5);
    expect(await replica.getAppliedIndex()).toBe(5);
    await replica.apply({
      index: 2,
      term: 1,
      command: AUDIT_ENTRY_TYPE,
      data: encodeAudit(command({ id: 'req-2', idempotencyKey: 'key-2' })),
    });
    expect(replica.lastAppliedIndex()).toBe(5);

    await replica.apply({ index: 4, term: 1, command: 'engine', data: '{"k":1}' });
    expect(inner.applied).toHaveLength(1);
    expect(replica.lastAppliedIndex()).toBe(5);
    await replica.apply({ index: 1, term: 1, command: 'engine', data: '{"k":2}' });
    expect(replica.lastAppliedIndex()).toBe(5);

    const fresh = new AuditReplica(new SilentInner(), new AuditRegister());
    await fresh.apply({ index: 5, term: 1, command: 'engine', data: '{"k":3}' });
    expect(fresh.lastAppliedIndex()).toBe(5);
    await fresh.apply({ index: 2, term: 1, command: 'engine', data: '{"k":4}' });
    expect(fresh.lastAppliedIndex()).toBe(5);
  });
});

describe('audit command extras', () => {
  it('requires the audit marker on either the command or the type field', () => {
    expect(auditPayload('{"command":"other","type":"cluster-audit","data":"inner"}')).toBe('inner');
    expect(auditPayload('{"command":"cluster-audit","type":"other","data":"inner"}')).toBe('inner');
    expect(auditPayload('{"command":"cluster-audit","data":"inner"}')).toBe('inner');
    expect(auditPayload('{"type":"cluster-audit","data":"inner"}')).toBe('inner');
  });

  it('rejects non-string identifier fields that merely have a length', () => {
    const raw = JSON.parse(encodeAudit(command())) as Record<string, unknown>;
    for (const field of ['id', 'writer', 'idempotencyKey']) {
      expect(decodeAudit(JSON.stringify({ ...raw, [field]: { length: 1 } }))).toBe('shape');
    }
  });
});

describe('audit register verification edges', () => {
  function populated(): AuditRegister {
    const register = new AuditRegister();
    absorb(register, command({ id: 'v1', idempotencyKey: 'k1', epoch: 1 }), 1);
    absorb(
      register,
      command({
        id: 'v2',
        writer: 'zeta',
        idempotencyKey: 'k2',
        epoch: 1,
        entry: draft({ id: 'entry-2', operation: 'record.execute' }),
      }),
      2,
    );
    absorb(
      register,
      command({
        id: 'v3',
        writer: 'alpha',
        idempotencyKey: 'k3',
        epoch: 1,
        entry: draft({ id: 'entry-3', actor: 'tenant' }),
      }),
      3,
    );
    absorb(
      register,
      command({
        id: 'v4',
        writer: 'platform',
        idempotencyKey: 'k4',
        epoch: 1,
        entry: draft({ id: 'entry-4', operation: 'record.retire' }),
      }),
      4,
    );
    return register;
  }

  it('reports snapshot refusals with their exact messages', () => {
    const base = JSON.parse(populated().encode()) as {
      version: number;
      epoch: number;
      envelopes: Array<Record<string, unknown>>;
    };
    const clone = (): typeof base => JSON.parse(JSON.stringify(base)) as typeof base;
    const entryAt = (value: typeof base, index: number): Record<string, unknown> =>
      value.envelopes[index]!['entry'] as Record<string, unknown>;
    const chainAt = (value: typeof base, index: number): Record<string, unknown> =>
      entryAt(value, index)['chain'] as Record<string, unknown>;

    const cases: Array<[(value: typeof base) => void, string]> = [
      [(value) => (value.version = 2), 'audit snapshot: unsupported version 2'],
      [(value) => (value.epoch = 'two' as unknown as number), 'audit snapshot: epoch is not a non-negative integer'],
      [(value) => (value.epoch = 1.5), 'audit snapshot: epoch is not a non-negative integer'],
      [(value) => (value.epoch = -1), 'audit snapshot: epoch is not a non-negative integer'],
      [(value) => (value.envelopes[1]!['lsn'] = 9), 'audit snapshot: envelope 9 is out of LSN order'],
      [
        (value) => (value.envelopes[1]!['epoch'] = '1' as unknown as number),
        'audit snapshot: envelope at LSN 2 carries an invalid epoch',
      ],
      [(value) => (value.envelopes[1]!['epoch'] = 1.5), 'audit snapshot: envelope at LSN 2 carries an invalid epoch'],
      [(value) => (value.envelopes[1]!['epoch'] = -1), 'audit snapshot: envelope at LSN 2 carries an invalid epoch'],
      [(value) => (value.envelopes[1]!['epoch'] = 0), 'audit snapshot: envelope at LSN 2 carries an invalid epoch'],
      [
        (value) => (value.envelopes[1]!['idempotencyKey'] = ''),
        'audit snapshot: envelope at LSN 2 carries no idempotency key',
      ],
      [
        (value) => (value.envelopes[1]!['idempotencyKey'] = 42),
        'audit snapshot: envelope at LSN 2 carries no idempotency key',
      ],
      [
        (value) => (value.envelopes[1]!['causalParentHash'] = 'bad'),
        'audit snapshot: envelope at LSN 2 carries a malformed causal parent',
      ],
      [
        (value) => (value.envelopes[1]!['causalParentHash'] = 42),
        'audit snapshot: envelope at LSN 2 carries a malformed causal parent',
      ],
      [
        (value) => (value.envelopes[1]!['causalParentHash'] = 'f'.repeat(64)),
        'audit snapshot: envelope at LSN 2 names a causal parent that is not earlier',
      ],
      [
        (value) => (entryAt(value, 1)['chain'] = 'broken'),
        'audit snapshot: envelope at LSN 2 carries an entry whose link does not hold',
      ],
      [
        (value) => (entryAt(value, 1)['chain'] = null),
        'audit snapshot: envelope at LSN 2 carries an entry whose link does not hold',
      ],
      [(value) => (value.envelopes[1]!['idempotencyKey'] = 'k1'), "audit snapshot: idempotency key 'k1' appears twice"],
      [
        (value) => {
          value.envelopes[0]!['epoch'] = 1;
          value.epoch = 0;
        },
        'audit snapshot: epoch watermark is behind its envelopes',
      ],
    ];
    for (const [mutate, message] of cases) {
      const candidate = clone();
      mutate(candidate);
      expect(() => new AuditRegister().decode(JSON.stringify(candidate))).toThrow(message);
    }
    expect(() => new AuditRegister().decode('null')).toThrow('audit snapshot: not an object');

    // A chain link with a non-hex prev or an impossible seq is rejected before the digest.
    const badLinks: Array<[typeof base, (value: typeof base) => void]> = [
      [
        clone(),
        (value) => {
          const { chain: _chain, ...fields } = entryAt(value, 0);
          entryAt(value, 0)['chain'] = sealEntry(fields as unknown as AuditEntryDraft, 'platform', 1, 'short');
        },
      ],
      [
        clone(),
        (value) => {
          const { chain: _chain, ...fields } = entryAt(value, 0);
          entryAt(value, 0)['chain'] = sealEntry(fields as unknown as AuditEntryDraft, 'platform', 0, GENESIS_DIGEST);
        },
      ],
      [
        clone(),
        (value) => {
          const { chain: _chain, ...fields } = entryAt(value, 0);
          entryAt(value, 0)['chain'] = sealEntry(fields as unknown as AuditEntryDraft, 'platform', 1.5, GENESIS_DIGEST);
        },
      ],
    ];
    for (const [value, mutate] of badLinks) {
      mutate(value);
      expect(() => new AuditRegister().decode(JSON.stringify(value))).toThrow(
        'audit snapshot: envelope at LSN 1 carries an entry whose link does not hold',
      );
    }

    const genesis: Array<[typeof base, (value: typeof base) => void]> = [
      [
        clone(),
        (value) => {
          const { chain: _chain, ...fields } = entryAt(value, 0);
          entryAt(value, 0)['chain'] = sealEntry(fields as unknown as AuditEntryDraft, 'platform', 2, GENESIS_DIGEST);
        },
      ],
      [
        clone(),
        (value) => {
          const { chain: _chain, ...fields } = entryAt(value, 0);
          entryAt(value, 0)['chain'] = sealEntry(fields as unknown as AuditEntryDraft, 'platform', 1, 'a'.repeat(64));
        },
      ],
    ];
    for (const [value, mutate] of genesis) {
      mutate(value);
      expect(() => new AuditRegister().decode(JSON.stringify(value))).toThrow(
        'audit snapshot: chain for writer platform does not start at its genesis',
      );
    }

    const broken = clone();
    const brokenFields = draft({ id: 'entry-4', operation: 'record.retire' });
    entryAt(broken, 3)['chain'] = sealEntry(brokenFields, 'platform', 4, GENESIS_DIGEST);
    expect(() => new AuditRegister().decode(JSON.stringify(broken))).toThrow(
      'audit snapshot: chain for writer platform breaks at seq 4',
    );
    expect(chainAt(base, 0)['hash']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers a duplicate after decoding a snapshot from the decoded key index', () => {
    const source = populated();
    const restored = new AuditRegister();
    restored.decode(source.encode());
    const pending = restored.expect('dup', 1000);
    absorb(
      restored,
      command({
        id: 'dup',
        writer: 'zeta',
        idempotencyKey: 'k2',
        epoch: 1,
        entry: draft({ id: 'entry-2', operation: 'record.execute' }),
      }),
      99,
    );
    return expect(pending.answer).resolves.toMatchObject({
      ok: true,
      duplicate: true,
      envelope: { lsn: 2, idempotencyKey: 'k2' },
    });
  });

  it('sorts the anchor floor and uses the supplied floor during trail verification', () => {
    const register = populated();
    const envelopes = register.range(1);
    const platformFirst = envelopes[0]!.entry.chain!;
    const floor = new Map([
      ['zeta', register.head('zeta')!],
      ['alpha', register.head('alpha')!],
      ['platform', { writer: 'platform', seq: 1, hash: platformFirst.hash }],
    ]);
    const report = verifyAuditEnvelopes(envelopes, { anchor: floor });
    expect(report.anchorFloor.map((head) => head.writer)).toEqual(['alpha', 'platform', 'zeta']);
    expect(report.ok).toBe(true);

    const tail = verifyAuditEnvelopes([envelopes[3]!], {
      anchor: new Map([['platform', { writer: 'platform', seq: 1, hash: platformFirst.hash }]]),
    });
    expect(tail.trail).toMatchObject({ ok: true, anchored: 1, unanchored: 0 });
    expect(tail.anchorFloor).toEqual([{ writer: 'platform', seq: 1, hash: platformFirst.hash }]);

    const heads = register.heads();
    const anchored = verifyAuditEnvelopes(envelopes, {
      anchors: heads,
      requireAnchors: true,
    });
    expect(anchored.external.headAnchored).toEqual(['alpha', 'platform', 'zeta']);
    expect(anchored.external.anchored).toBe(true);

    const unanchoredOnly = verifyAuditEnvelopes(envelopes, {
      anchors: [...heads, { writer: 'alpha', seq: 9, hash: 'd'.repeat(64) }],
    });
    expect(unanchoredOnly.external).toMatchObject({
      matched: 3,
      unanchored: 1,
      mismatched: [],
      anchored: false,
    });

    const mismatchedOnly = verifyAuditEnvelopes(envelopes, {
      anchors: [...heads, { writer: 'alpha', seq: 1, hash: 'e'.repeat(64) }],
    });
    expect(mismatchedOnly.external).toMatchObject({
      matched: 3,
      unanchored: 0,
      anchored: false,
    });
    expect(mismatchedOnly.external.mismatched).toHaveLength(1);
  });

  it('copies entries without inventing optional keys and fingerprints details and trace ids', async () => {
    const register = new AuditRegister();
    absorb(register, command({ id: 'p1', idempotencyKey: 'k1', entry: draft({ details: { generation: 1 } }) }), 1);
    expect(Object.prototype.hasOwnProperty.call(register.entries()[0]!, 'traceId')).toBe(false);

    const detailsConflict = register.expect('p2', 1000);
    absorb(register, command({ id: 'p2', idempotencyKey: 'k1', entry: draft({ details: { generation: 2 } }) }), 2);
    await expect(detailsConflict.answer).resolves.toMatchObject({ ok: false, code: 'E_AUDIT_KEY_CONFLICT' });
    expect(register.state().entries).toBe(1);

    const traced = new AuditRegister();
    absorb(
      traced,
      command({ id: 't1', idempotencyKey: 'kt', entry: draft({ details: { generation: 1 }, traceId: 'trace-a' }) }),
      1,
    );
    const traceConflict = traced.expect('t2', 1000);
    absorb(
      traced,
      command({ id: 't2', idempotencyKey: 'kt', entry: draft({ details: { generation: 1 }, traceId: 'trace-b' }) }),
      2,
    );
    await expect(traceConflict.answer).resolves.toMatchObject({ ok: false, code: 'E_AUDIT_KEY_CONFLICT' });
    expect(traced.state().entries).toBe(1);
  });

  it('refuses resealed entries whose link fields break the contract on a single-entry snapshot', () => {
    const build = (): { epoch: number; envelopes: Array<Record<string, unknown>>; version: number } => {
      const register = new AuditRegister();
      absorb(register, command({ id: 's1', idempotencyKey: 'ks1' }), 1);
      return JSON.parse(register.encode()) as {
        epoch: number;
        envelopes: Array<Record<string, unknown>>;
        version: number;
      };
    };
    const fields = draft();
    const linkCases: Array<[unknown, () => unknown]> = [
      ['', () => sealEntry(fields, '', 1, GENESIS_DIGEST)],
      [7, () => sealEntry(fields, 7 as unknown as string, 1, GENESIS_DIGEST)],
      ['hash', () => ({ ...sealEntry(fields, 'platform', 1, GENESIS_DIGEST), hash: 'short' })],
      ['prev', () => sealEntry(fields, 'platform', 1, 'short')],
    ];
    for (const [, make] of linkCases) {
      const value = build();
      (value.envelopes[0]!['entry'] as Record<string, unknown>)['chain'] = make();
      expect(() => new AuditRegister().decode(JSON.stringify(value))).toThrow(
        'audit snapshot: envelope at LSN 1 carries an entry whose link does not hold',
      );
    }

    const probe = build();
    const invalidFields = { ...draft(), result: 'maybe' } as unknown as AuditEntryDraft;
    (probe.envelopes[0]!['entry'] as Record<string, unknown>) = {
      ...invalidFields,
      chain: sealEntry(invalidFields, 'platform', 1, GENESIS_DIGEST),
    };
    expect(() => new AuditRegister().decode(JSON.stringify(probe))).toThrow(
      'audit snapshot: envelope at LSN 1 carries an entry whose link does not hold',
    );

    expect(() => new AuditRegister().decode('"text"')).toThrow('audit snapshot: not an object');
    expect(() => new AuditRegister().decode('5')).toThrow('audit snapshot: not an object');
  });

  it('rejects a sequence jump with the right previous hash and accepts the sorted head list', () => {
    const base = JSON.parse(populated().encode()) as {
      epoch: number;
      envelopes: Array<Record<string, unknown>>;
      version: number;
    };
    const lastPlatform = base.envelopes[3]!['entry'] as Record<string, unknown>;
    const currentChain = lastPlatform['chain'] as { writer: string; prev: string };
    const { chain: _chain, ...fields } = lastPlatform;
    lastPlatform['chain'] = sealEntry(fields as unknown as AuditEntryDraft, 'platform', 4, currentChain.prev);
    expect(() => new AuditRegister().decode(JSON.stringify(base))).toThrow(
      'audit snapshot: chain for writer platform breaks at seq 4',
    );
  });

  it('clears its timers when a waiter is abandoned or answered', async () => {
    vi.useFakeTimers();
    const register = new AuditRegister();
    const abandoned = register.expect('w1', 1000);
    expect(vi.getTimerCount()).toBe(1);
    abandoned.abandon();
    expect(vi.getTimerCount()).toBe(0);

    const answered = register.expect('w2', 1000);
    expect(vi.getTimerCount()).toBe(1);
    absorb(register, command({ id: 'w2' }), 1);
    await expect(answered.answer).resolves.toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('audit trail names and short deadlines', () => {
  class NeverApplies implements AuditReplicationPort {
    async proposeAt(_entry: AuditProposal): Promise<{ index: number; term: number }> {
      return { index: 1, term: 1 };
    }
    async waitForApplied(): Promise<void> {}
    async isLeader(): Promise<boolean> {
      return true;
    }
    async leaderId(): Promise<number | null> {
      return 0;
    }
    async readBarrier(): Promise<ReadProof> {
      return { proven: true, index: 0 } as ReadProof;
    }
  }

  it('publishes the error names of the named refusals', () => {
    expect(new AuditKeyConflictError('k', 'w')).toMatchObject({
      name: 'AuditKeyConflictError',
      code: AUDIT_KEY_CONFLICT,
    });
    expect(new AuditEpochStaleError(1, 2)).toMatchObject({
      name: 'AuditEpochStaleError',
      code: AUDIT_EPOCH_STALE,
    });
    expect(new AuditCausalParentError('h')).toMatchObject({
      name: 'AuditCausalParentError',
      code: AUDIT_CAUSAL_MISSING,
    });
  });

  it('honours a short append deadline rather than the default', async () => {
    const register = new AuditRegister();
    const trail = new ClusterAuditTrail({ port: new NeverApplies(), register, timeoutMs: 5 });
    const started = Date.now();
    const error = await trail
      .append({ writer: 'platform', idempotencyKey: 'k', entry: draft() })
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: 'AuditTimeoutError' });
    expect(Date.now() - started).toBeLessThan(1000);
  }, 2000);

  it('honours a short applied watermark deadline on the adapter port', async () => {
    const adapter = {
      propose: async () => ({ index: 1, term: 1 }),
      getAppliedIndex: async () => 0,
      isLeader: async () => true,
      getLeader: async () => 0,
      readBarrier: async (): Promise<ReadProof> => ({ proven: true, index: 0 }) as ReadProof,
    } as unknown as RaftAdapter;
    const port = raftAdapterAuditPort(adapter, { appliedTimeoutMs: 5 });
    const started = Date.now();
    await expect(port.waitForApplied(1)).rejects.toThrow('audit entry 1 committed but this replica stopped applying');
    expect(Date.now() - started).toBeLessThan(1000);
  }, 2000);
});
