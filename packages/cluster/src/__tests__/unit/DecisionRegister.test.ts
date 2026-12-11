/**
 * IT-276 — a decision is an entry, and the entry decides.
 *
 * The unit-level claim is narrow and worth stating: the register computes the answer from
 * its own state, so two registers fed the same entries produce the same answers without
 * agreeing on anything separately. Everything else here is the boundary around that claim
 * — what happens to a corrupted envelope, a replayed entry, a reader that stopped waiting,
 * and a snapshot that has to carry the register past the log's own truncation.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  DECISION_MARKER,
  DecisionRegister,
  DecisionTimeoutError,
  DecisionReplica,
  canonical,
  decodeDecision,
  encodeDecision,
  frameDecisions,
  sameValue,
  unframeDecisions,
  withDecisions,
} from '../../consensus/decisions';
import type { IShardReplica } from '../../interfaces/IShardReplica';

let nextIndex = 1;

/**
 * One decision as the log would carry it.
 *
 * `expectPresent` is filled rather than required: a `read` has nothing to expect, and a
 * literal `false` at every call site would be noise around the value that matters.
 */
function entry(
  command: Omit<Parameters<typeof encodeDecision>[0], 'expectPresent'> & { expectPresent?: boolean },
  index = nextIndex++,
): { index: number; data: string } {
  return { index, data: encodeDecision({ ...command, expectPresent: command.expectPresent ?? false }) };
}

function cas(id: string, key: string, next: unknown, expect?: unknown) {
  return {
    id,
    op: 'cas' as const,
    key,
    expectPresent: expect !== undefined,
    expect,
    next,
  };
}

describe('the wire form', () => {
  it('leaves an engine command to the engine', () => {
    expect(decodeDecision(JSON.stringify({ sql: 'select 1' }))).toBe('marker');
    expect(decodeDecision('not json at all')).toBe('marker');
    expect(decodeDecision('[]')).toBe('marker');
  });

  it('names an envelope from another version rather than guessing at it', () => {
    const future = JSON.stringify({ [DECISION_MARKER]: 99, id: 'a', op: 'read', key: 'k' });
    expect(decodeDecision(future)).toBe('version');
  });

  it('refuses an envelope that cannot be read as a decision', () => {
    const missingKey = JSON.stringify({ [DECISION_MARKER]: 1, id: 'a', op: 'read' });
    const unknownOp = JSON.stringify({ [DECISION_MARKER]: 1, id: 'a', op: 'swap', key: 'k' });
    expect(decodeDecision(missingKey)).toBe('shape');
    expect(decodeDecision(unknownOp)).toBe('shape');
  });

  it('refuses an expectation that was declared present but not written', () => {
    const contradiction = JSON.stringify({
      [DECISION_MARKER]: 1,
      id: 'a',
      op: 'cas',
      key: 'k',
      expectPresent: true,
      next: 1,
    });
    expect(decodeDecision(contradiction)).toBe('shape');
  });

  it('refuses a cas with nothing to write', () => {
    const empty = JSON.stringify({ [DECISION_MARKER]: 1, id: 'a', op: 'cas', key: 'k', expectPresent: false });
    expect(decodeDecision(empty)).toBe('shape');
  });

  it('round-trips an expectation of null, which is not an absent expectation', () => {
    const decoded = decodeDecision(
      encodeDecision({ id: 'a', op: 'cas', key: 'k', expectPresent: true, expect: null, next: 1 }),
    );
    expect(decoded).toMatchObject({ expectPresent: true, expect: null, next: 1 });
  });

  it('compares values by content, at every depth', () => {
    expect(sameValue({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(sameValue([{ a: 1, b: 2 }], [{ b: 2, a: 1 }])).toBe(true);
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameValue(null, undefined)).toBe(false);
    expect(canonical(undefined)).toBe('undefined');
  });
});

describe('the register', () => {
  it('lets an engine command through and consumes a decision', () => {
    const register = new DecisionRegister();
    expect(register.absorb({ index: 1, data: JSON.stringify({ sql: 'select 1' }) })).toBe(false);
    expect(register.absorb(entry(cas('a', 'quota', 60)))).toBe(true);
    expect(register.value('quota')).toBe(60);
  });

  it('takes the buffer form the apply path may hand it', () => {
    const register = new DecisionRegister();
    const command = cas('a', 'quota', 60);
    expect(register.absorb({ index: 1, data: Buffer.from(encodeDecision(command), 'utf8') })).toBe(true);
    expect(register.value('quota')).toBe(60);
  });

  it('consumes an envelope it cannot read, and counts it, rather than handing it to the engine', () => {
    const register = new DecisionRegister();
    const future = JSON.stringify({ [DECISION_MARKER]: 2, id: 'a', op: 'read', key: 'quota' });
    expect(register.absorb({ index: 1, data: future })).toBe(true);
    expect(register.state()).toMatchObject({ discarded: 1, keys: 0 });
  });

  it('counts a refusal once when the log replays it', () => {
    const register = new DecisionRegister();
    const first = entry(cas('a', 'quota', 1));
    register.absorb(first);
    register.absorb(first);
    register.absorb({ ...first, index: first.index });
    expect(register.state()).toMatchObject({ appliedIndex: first.index, discarded: 0 });
  });

  it('does not re-decide an entry the log hands it twice', () => {
    const register = new DecisionRegister();
    const write = entry(cas('a', 'quota', 60));
    register.absorb(write);
    // The same position, a different command: a register that re-evaluated would answer
    // `applied` for a second write at a position that already has one.
    register.absorb({ index: write.index, data: encodeDecision(cas('b', 'quota', 999)) });
    expect(register.value('quota')).toBe(60);
  });

  it('applies the first decision on a key, which compares against absence', () => {
    const register = new DecisionRegister();
    register.absorb(entry(cas('a', 'quota', 60)));
    expect(register.value('quota')).toBe(60);
  });

  it('does not read an expectation of null as an expectation of absence', () => {
    const register = new DecisionRegister();
    const outcome = new Promise((resolve) => register.expect('b', 1_000).outcome.then(resolve));
    register.absorb(entry({ id: 'b', op: 'cas', key: 'quota', expectPresent: true, expect: null, next: 1 }));
    return expect(outcome).resolves.toEqual({ applied: false, value: undefined, attempts: 1 });
  });

  it('refuses a stale expectation with the value that won, and keeps that value', async () => {
    const register = new DecisionRegister();
    register.absorb(entry(cas('a', 'quota', 60)));
    const pending = register.expect<number>('b', 1_000);
    register.absorb(entry(cas('b', 'quota', 120, 0)));
    await expect(pending.outcome).resolves.toEqual({ applied: false, value: 60, attempts: 1 });
    expect(register.value('quota')).toBe(60);
  });

  it('answers a read with what the log has ordered', async () => {
    const register = new DecisionRegister();
    register.absorb(entry(cas('a', 'quota', 60)));
    const pending = register.expect<number>('b', 1_000);
    register.absorb(entry({ id: 'b', op: 'read', key: 'quota' }));
    await expect(pending.outcome).resolves.toEqual({ applied: true, value: 60, attempts: 1 });
  });

  it('unwraps the payload a host driving the adapter is handed', () => {
    const register = new DecisionRegister();
    const inner = encodeDecision(cas('a', 'quota', 60));
    const proposed = JSON.stringify({
      msgId: 'a',
      command: 'extension-decision',
      type: 'extension-decision',
      data: inner,
    });
    expect(register.absorbProposed(proposed, 1)).toBe(true);
    expect(register.value('quota')).toBe(60);
  });

  it('leaves an engine command with a data field alone', () => {
    const register = new DecisionRegister();
    const engineCommand = JSON.stringify({ msgId: 'a', command: 'kv', data: 'select 1' });
    expect(register.absorbProposed(engineCommand, 1)).toBe(false);
    expect(register.absorbProposed('not json', 2)).toBe(false);
    expect(register.absorbProposed('[]', 5)).toBe(false);
    expect(register.absorbProposed('null', 6)).toBe(false);
    expect(register.absorbProposed(JSON.stringify({ command: 'extension-decision' }), 3)).toBe(false);
    // A host that proposed under `type` alone is the same entry; the envelope is what
    // decides, not which of the two fields carries the name.
    const byType = { type: 'extension-decision', data: encodeDecision(cas('b', 'quota', 7)) };
    expect(register.absorbProposed(JSON.stringify(byType), 4)).toBe(true);
    expect(register.value('quota')).toBe(7);
  });

  it('reports a decision that was never answered, and stops holding the process open', async () => {
    const register = new DecisionRegister();
    const pending = register.expect('never', 20);
    await expect(pending.outcome).rejects.toBeInstanceOf(DecisionTimeoutError);
    expect(register.state().waiting).toBe(0);
  });

  it('lets a caller that gave up stop waiting without a second failure report', () => {
    const register = new DecisionRegister();
    const pending = register.expect('abandoned', 10);
    pending.abandon();
    expect(register.state().waiting).toBe(0);
    // The promise is intentionally unsettled; touching it must not produce an unhandled
    // rejection in the handler of the error that made the caller give up.
    expect(pending.outcome).toBeInstanceOf(Promise);
  });

  it('carries the register through a snapshot and back', () => {
    const register = new DecisionRegister();
    register.absorb(entry(cas('a', 'quota', 60)));
    register.absorb(entry(cas('b', 'other', { nested: [1, 2] })));

    const restored = new DecisionRegister();
    restored.decode(register.encode());
    expect(restored.value('quota')).toBe(60);
    expect(restored.value('other')).toEqual({ nested: [1, 2] });
  });

  it('refuses a snapshot it cannot read instead of restoring an empty register', () => {
    const register = new DecisionRegister();
    expect(() => register.decode(JSON.stringify({ version: 7, values: [] }))).toThrow(/unsupported version/);
    expect(() => register.decode(JSON.stringify({ version: 1 }))).toThrow(/not an array/);
    expect(() => register.decode(JSON.stringify({ version: 1, values: [['only-a-key']] }))).toThrow(
      /not \[key, value\]/,
    );
    expect(() => register.decode(JSON.stringify(null))).toThrow(/not an object/);
  });

  it('replaces rather than merges when it restores', () => {
    const register = new DecisionRegister();
    register.absorb(entry(cas('a', 'gone', 1)));
    register.decode(JSON.stringify({ version: 1, values: [['kept', 2]] }));
    expect(register.value('gone')).toBeUndefined();
    expect(register.value('kept')).toBe(2);
  });
});

describe('the decorator', () => {
  function engine(): IShardReplica & { applied: string[] } {
    const applied: string[] = [];
    return {
      applied,
      apply: vi.fn(async (applyEntry) => {
        applied.push(String(applyEntry.data));
      }),
      getAppliedIndex: vi.fn(async () => applied.length),
      lastAppliedIndex: () => applied.length,
      shardId: () => 1,
      snapshot: vi.fn(async () => Buffer.from('engine-state', 'utf8')),
      restore: vi.fn(async () => undefined),
      dataSize: vi.fn(async () => 12),
    };
  }

  it('keeps a decision away from the engine', async () => {
    const inner = engine();
    const { replica } = withDecisions(inner);
    await replica.apply({ index: 1, term: 1, command: 'kv', data: encodeDecision(cas('a', 'quota', 60)) });
    expect(inner.applied).toEqual([]);
    expect(replica.register.value('quota')).toBe(60);
  });

  it('passes an engine command through', async () => {
    const inner = engine();
    const { replica } = withDecisions(inner);
    await replica.apply({ index: 1, term: 1, command: 'kv', data: 'select 1' });
    expect(inner.applied).toEqual(['select 1']);
  });

  it('advances the watermark over an entry the engine never saw', async () => {
    const inner = engine();
    const { replica } = withDecisions(inner);
    await replica.apply({ index: 1, term: 1, command: 'kv', data: 'select 1' });
    await replica.apply({ index: 2, term: 1, command: 'decide', data: encodeDecision(cas('a', 'quota', 60)) });
    // The engine is at 1; the log is at 2. A group that waited on the engine's number
    // would wait forever for an index that has already been applied.
    expect(await inner.getAppliedIndex()).toBe(1);
    expect(replica.lastAppliedIndex()).toBe(2);
    expect(await replica.getAppliedIndex()).toBe(2);
  });

  it("delegates the identity and the size, and adds the register's own bytes", async () => {
    const inner = engine();
    const { replica } = withDecisions(inner);
    await replica.apply({ index: 1, term: 1, command: 'decide', data: encodeDecision(cas('a', 'quota', 60)) });
    expect(replica.shardId()).toBe(1);
    expect(await replica.dataSize()).toBe(12 + Buffer.byteLength(replica.register.encode(), 'utf8'));
  });

  it("frames its snapshot in front of the engine's bytes and restores both", async () => {
    const inner = engine();
    const { replica } = withDecisions(inner);
    await replica.apply({ index: 1, term: 1, command: 'decide', data: encodeDecision(cas('a', 'quota', 60)) });
    const snapshot = await replica.snapshot(7);

    const other = engine();
    const restored = withDecisions(other);
    await restored.replica.restore(snapshot);
    expect(restored.register.value('quota')).toBe(60);
    expect(other.restore).toHaveBeenCalledWith(Buffer.from('engine-state', 'utf8'));
  });

  it('restores a snapshot written before this layer existed, engine only', async () => {
    const inner = engine();
    const { replica } = withDecisions(inner);
    const legacy = Buffer.from('a snapshot with no frame', 'utf8');
    await replica.restore(legacy);
    expect(inner.restore).toHaveBeenCalledWith(legacy);
    expect(replica.register.state().keys).toBe(0);
  });

  it('refuses a frame it cannot trust', () => {
    const header = Buffer.alloc(12);
    Buffer.from('DBDQ', 'utf8').copy(header, 0);
    header.writeUInt32BE(9, 4);
    expect(() => unframeDecisions(header)).toThrow(/unsupported frame version/);
    header.writeUInt32BE(1, 4);
    header.writeUInt32BE(1_000, 8);
    expect(() => unframeDecisions(header)).toThrow(/header claims/);
  });

  it('reads an empty buffer as not framed rather than as an empty register', () => {
    expect(unframeDecisions(Buffer.alloc(0))).toBeNull();
    expect(unframeDecisions(frameDecisions('{}', Buffer.alloc(0)))).toEqual({
      decisions: '{}',
      engine: Buffer.alloc(0),
    });
  });
});
