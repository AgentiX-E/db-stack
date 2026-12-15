/**
 * IT-329 — the decision layer and the idempotency coordinator, judged by the
 * mutants that survived their first mutation runs.
 *
 * Each case here exists because a mutant of one of these four files produced a
 * behaviour the suite did not distinguish:
 *
 *   - `DecisionCommand.ts` — canonical text for arrays and objects was only
 *     compared with itself, so a canonical form that changed every value alike
 *     survived; the payload envelope was never asked about a wrong command or
 *     an absent id; `decodeDecision` never met `null`.
 *   - `DecisionRegister.ts` — the replay guard's *return value* was unasserted
 *     and its test replayed a command that would have failed anyway; index 0
 *     was never applied; shape envelopes were never absorbed; the timeout was
 *     never checked for its code, name or message; a settled waiter and a
 *     cleared timeout were unobserved.
 *   - `DecisionReplica.ts` — the wrapper's watermark was only asserted when a
 *     decision entry raised it, never on an engine entry alone or on a replay
 *     that must not lower it; a short buffer that began with the magic reached
 *     `readUInt32BE` instead of returning `null`; the truncation message was
 *     only matched by its prefix.
 *   - `Idempotency.ts` — a non-string `msgId` was never passed to the table,
 *     the coordinator's own guard was shadowed by the table's, `sweep()`
 *     removed everything when only some entries had expired, and eviction's
 *     empty-map branch kept a dead guard.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  DECISION_MARKER,
  DecisionRegister,
  DecisionTimeoutError,
  canonical,
  decodeDecision,
  decisionPayload,
  encodeDecision,
  frameDecisions,
  unframeDecisions,
  withDecisions,
  type DecisionCommand,
} from '../../consensus/decisions';
import { IdempotencyTable, IdempotentWriteCoordinator } from '../../consensus/idempotency/Idempotency';
import type { IShardReplica } from '../../interfaces/IShardReplica';

let index = 1;

function entry(command: DecisionCommand, at = index++): { index: number; data: string } {
  return { index: at, data: encodeDecision(command) };
}

function cas(id: string, key: string, next: unknown, expect?: unknown): DecisionCommand {
  return {
    id,
    op: 'cas',
    key,
    expectPresent: expect !== undefined,
    ...(expect === undefined ? {} : { expect }),
    next,
  };
}

function engine(overrides: Partial<IShardReplica> = {}): IShardReplica & { applied: string[] } {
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
    ...overrides,
  };
}

describe('IT-329 · DecisionCommand: canonical text and the payload envelope', () => {
  it('renders arrays and objects as exact canonical text, not only equal to themselves', () => {
    expect(canonical([])).toBe('[]');
    expect(canonical([1, 'two', true, null])).toBe('[1,"two",true,null]');
    expect(canonical([{ b: 2, a: 1 }])).toBe('[{"a":1,"b":2}]');
    expect(canonical({ b: 2, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":2}');
    expect(canonical({})).toBe('{}');
  });

  it('answers null for a payload that names neither a command nor a type', () => {
    const inner = encodeDecision(cas('a', 'quota', 60));
    expect(decisionPayload(JSON.stringify({ data: inner }))).toBeNull();
    expect(decisionPayload(JSON.stringify({ command: 'kv', data: inner }))).toBeNull();
    expect(decisionPayload(JSON.stringify({ command: 'extension-decision' }))).toBeNull();
    expect(decisionPayload(JSON.stringify({ command: 'extension-decision', data: 42 }))).toBeNull();
  });

  it('accepts the envelope under command alone, type alone, or both', () => {
    const inner = encodeDecision(cas('a', 'quota', 60));
    expect(decisionPayload(JSON.stringify({ command: 'extension-decision', data: inner }))).toBe(inner);
    expect(decisionPayload(JSON.stringify({ type: 'extension-decision', data: inner }))).toBe(inner);
    expect(
      decisionPayload(JSON.stringify({ command: 'extension-decision', type: 'extension-decision', data: inner })),
    ).toBe(inner);
  });

  it('answers null for a payload that is not an object at all', () => {
    expect(decisionPayload('not json')).toBeNull();
    expect(decisionPayload('null')).toBeNull();
    expect(decisionPayload('[]')).toBeNull();
    expect(decisionPayload('42')).toBeNull();
    expect(decisionPayload('"text"')).toBeNull();
  });

  it('answers marker for JSON that is not an object or carries no marker', () => {
    expect(decodeDecision('null')).toBe('marker');
    expect(decodeDecision('true')).toBe('marker');
    expect(decodeDecision('42')).toBe('marker');
    expect(decodeDecision('"text"')).toBe('marker');
    expect(decodeDecision('[1,2]')).toBe('marker');
    expect(decodeDecision('{}')).toBe('marker');
  });

  it('refuses a shape when any required field has the wrong type', () => {
    const shape = (record: Record<string, unknown>): unknown =>
      decodeDecision(JSON.stringify({ [DECISION_MARKER]: 1, ...record }));
    expect(shape({ op: 'read', key: 'k' })).toBe('shape');
    expect(shape({ id: 42, op: 'read', key: 'k' })).toBe('shape');
    expect(shape({ id: 'a', key: 'k' })).toBe('shape');
    expect(shape({ id: 'a', op: 'read', key: 7 })).toBe('shape');
    expect(shape({ id: 'a', op: 'read', key: 'k', expectPresent: true })).toBe('shape');
    expect(shape({ id: 'a', op: 'cas', key: 'k', expectPresent: false })).toBe('shape');
  });

  it('keeps a read without an expectation and a cas with a null expectation decodable', () => {
    expect(decodeDecision(JSON.stringify({ [DECISION_MARKER]: 1, id: 'r', op: 'read', key: 'k' }))).toEqual({
      id: 'r',
      op: 'read',
      key: 'k',
      expectPresent: false,
      expect: undefined,
      next: undefined,
    });
    expect(
      decodeDecision(
        JSON.stringify({
          [DECISION_MARKER]: 1,
          id: 'c',
          op: 'cas',
          key: 'k',
          expectPresent: true,
          expect: null,
          next: 5,
        }),
      ),
    ).toMatchObject({ expectPresent: true, expect: null, next: 5 });
  });
});

describe('IT-329 · DecisionRegister: replay, index zero, shape envelopes and timers', () => {
  it('reports the timeout through its code, name, identifier and message', async () => {
    const register = new DecisionRegister();
    const error = await register.expect('slow', 15).outcome.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(DecisionTimeoutError);
    const timeout = error as DecisionTimeoutError;
    expect(timeout.code).toBe('E_DECISION_TIMEOUT');
    expect(timeout.name).toBe('DecisionTimeoutError');
    expect(timeout.decisionId).toBe('slow');
    expect(timeout.timeoutMs).toBe(15);
    expect(timeout.message).toBe('no outcome for decision slow within 15ms — the entry may not have been applied here');
  });

  it('answers a replayed decision with true so the engine never sees it', () => {
    const register = new DecisionRegister();
    const first = entry(cas('a', 'quota', 60), 10);
    expect(register.absorb(first)).toBe(true);
    expect(register.absorb(first)).toBe(true);
    expect(register.state()).toMatchObject({ appliedIndex: 10, discarded: 0 });
  });

  it('does not re-decide a position even when the second command would succeed', () => {
    const register = new DecisionRegister();
    register.absorb(entry(cas('a', 'quota', 60), 12));
    const stronger = entry({ id: 'b', op: 'cas', key: 'quota', expectPresent: true, expect: 60, next: 999 }, 12);
    expect(register.absorb(stronger)).toBe(true);
    expect(register.value('quota')).toBe(60);
  });

  it('applies an entry at index zero without moving the applied watermark', () => {
    const register = new DecisionRegister();
    expect(register.absorb(entry(cas('a', 'quota', 60), 0))).toBe(true);
    expect(register.value('quota')).toBe(60);
    expect(register.state().appliedIndex).toBe(0);
  });

  it('consumes both version and shape envelopes, counting each once across a replay', () => {
    const register = new DecisionRegister();
    const version = JSON.stringify({ [DECISION_MARKER]: 2, id: 'a', op: 'read', key: 'k' });
    const shape = JSON.stringify({ [DECISION_MARKER]: 1, id: 'a', op: 'read' });
    expect(register.absorb({ index: 5, data: version })).toBe(true);
    expect(register.absorb({ index: 5, data: version })).toBe(true);
    expect(register.absorb({ index: 6, data: shape })).toBe(true);
    expect(register.absorb({ index: 6, data: shape })).toBe(true);
    expect(register.state()).toMatchObject({ appliedIndex: 6, discarded: 2, keys: 0 });
  });

  it('refuses a cas whose expectPresent is false even when expect equals the stored value', () => {
    const register = new DecisionRegister();
    register.absorb(entry(cas('a', 'quota', 60), 20));
    const contradictory = JSON.stringify({
      [DECISION_MARKER]: 1,
      id: 'b',
      op: 'cas',
      key: 'quota',
      expectPresent: false,
      expect: 60,
      next: 99,
    });
    register.absorb({ index: 21, data: contradictory });
    expect(register.value('quota')).toBe(60);
  });

  it('clears the timer when a decision settles and when a waiter abandons', async () => {
    vi.useFakeTimers();
    try {
      const register = new DecisionRegister();
      const pending = register.expect<number>('settled', 60_000);
      register.absorb(entry({ id: 'settled', op: 'read', key: 'k', expectPresent: false }, 30));
      await expect(pending.outcome).resolves.toEqual({ applied: true, value: undefined, attempts: 1 });
      expect(register.state().waiting).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      const abandoned = register.expect('abandoned', 60_000);
      abandoned.abandon();
      expect(register.state().waiting).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unrefs the waiter timer so a pending decision never holds the process open', () => {
    const timer = { unref: vi.fn() } as unknown as ReturnType<typeof setTimeout>;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockReturnValueOnce(timer);
    try {
      const register = new DecisionRegister();
      const pending = register.expect('detached', 60_000);
      expect(timer.unref).toHaveBeenCalledTimes(1);
      pending.abandon();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a snapshot whose top level is not an object', () => {
    const register = new DecisionRegister();
    expect(() => register.decode('null')).toThrow(/not an object/);
    expect(() => register.decode('"text"')).toThrow(/not an object/);
    expect(() => register.decode('5')).toThrow(/not an object/);
    expect(() => register.decode('true')).toThrow(/not an object/);
  });

  it('refuses every malformed pair shape in a snapshot', () => {
    const register = new DecisionRegister();
    const bad =
      (values: unknown): (() => void) =>
      () =>
        register.decode(JSON.stringify({ version: 1, values }));
    expect(bad('not-an-array')).toThrow(/not an array/);
    expect(bad([1])).toThrow(/not \[key, value\]/);
    expect(bad([['key']])).toThrow(/not \[key, value\]/);
    expect(bad([['key', 1, 'extra']])).toThrow(/not \[key, value\]/);
    expect(bad([[42, 1]])).toThrow(/not \[key, value\]/);
    expect(() => register.decode(JSON.stringify({ version: 1, values: [['key', 1]] }))).not.toThrow();
    expect(register.value('key')).toBe(1);
  });
});

describe('IT-329 · DecisionReplica: watermark and frame boundaries', () => {
  it('advances its own watermark for an engine entry the inner replica under-reports', async () => {
    const inner = engine({
      getAppliedIndex: vi.fn(async () => 0),
      lastAppliedIndex: () => 0,
    });
    const { replica } = withDecisions(inner);
    await replica.apply({ index: 7, term: 1, command: 'kv', data: 'write' });
    expect(replica.lastAppliedIndex()).toBe(7);
    expect(await replica.getAppliedIndex()).toBe(7);
    // A replayed older entry must not lower the watermark the decorator reports.
    await replica.apply({ index: 3, term: 1, command: 'kv', data: 'older' });
    expect(replica.lastAppliedIndex()).toBe(7);
    expect(await replica.getAppliedIndex()).toBe(7);
  });

  it('does not lower the watermark for an older decision or an older engine entry', async () => {
    const inner = engine({
      getAppliedIndex: vi.fn(async () => 0),
      lastAppliedIndex: () => 0,
    });
    const { replica } = withDecisions(inner);
    const command = encodeDecision(cas('a', 'quota', 1));
    await replica.apply({ index: 9, term: 1, command: 'decide', data: command });
    await replica.apply({ index: 4, term: 1, command: 'decide', data: command });
    expect(replica.lastAppliedIndex()).toBe(9);
    expect(await replica.getAppliedIndex()).toBe(9);
    await replica.apply({ index: 10, term: 1, command: 'kv', data: 'write' });
    await replica.apply({ index: 6, term: 1, command: 'kv', data: 'older' });
    expect(replica.lastAppliedIndex()).toBe(10);
    expect(await replica.getAppliedIndex()).toBe(10);
  });

  it('reads a short buffer that happens to start with the magic as unframed, not corrupt', () => {
    expect(unframeDecisions(Buffer.from('DBDQ', 'utf8'))).toBeNull();
    expect(unframeDecisions(Buffer.concat([Buffer.from('DBDQ', 'utf8'), Buffer.alloc(7)]))).toBeNull();
    expect(unframeDecisions(frameDecisions('', Buffer.alloc(0)))).toEqual({
      decisions: '',
      engine: Buffer.alloc(0),
    });
  });

  it('states exactly how many bytes remained when a header claims more', () => {
    const header = Buffer.alloc(12);
    Buffer.from('DBDQ', 'utf8').copy(header, 0);
    header.writeUInt32BE(1, 4);
    header.writeUInt32BE(10, 8);
    expect(() => unframeDecisions(header)).toThrow(
      'decision snapshot: header claims 10 bytes of register state but only 0 remain',
    );
  });
});

describe('IT-329 · Idempotency: validation before execution and selective sweep', () => {
  it('refuses a non-string msgId in the table with its own message', () => {
    const table = new IdempotencyTable<string>({ windowMs: 1_000, now: () => 0 });
    expect(() => table.put(42 as never, 'a', 1)).toThrow('msgId must be a non-empty string');
    expect(() => table.put('' as never, 'a', 1)).toThrow('msgId must be a non-empty string');
  });

  it('sweeps only the entries whose window has elapsed', () => {
    let now = 0;
    const table = new IdempotencyTable<string>({ windowMs: 100, now: () => now });
    table.put('old-1', 'a', 1);
    now = 50;
    table.put('fresh', 'b', 2);
    now = 100;
    expect(table.sweep()).toBe(1);
    expect(table.get('old-1')).toBeUndefined();
    expect(table.get('fresh')?.result).toBe('b');
    expect(table.size).toBe(1);
  });

  it('evicts the oldest entry without an unreachable guard when capacity is reached', () => {
    const table = new IdempotencyTable<string>({ windowMs: 1_000, maxEntries: 1, now: () => 0 });
    table.put('first', 'a', 1);
    table.put('second', 'b', 2);
    expect(table.has('first')).toBe(false);
    expect(table.get('second')?.result).toBe('b');
    expect(table.stats()).toMatchObject({ size: 1, evicted: 1, capacity: 1 });
  });

  it('refuses an empty or whitespace msgId in the coordinator before running the write', async () => {
    const table = new IdempotencyTable<string>({ windowMs: 1_000, now: () => 0 });
    const coordinator = new IdempotentWriteCoordinator<string>({ table });
    for (const bad of ['', '   ', '\t']) {
      const write = vi.fn(async () => 'never');
      await expect(coordinator.execute(bad, write, 1)).rejects.toThrow('msgId must be a non-empty string');
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('refuses a non-string msgId in the coordinator before running the write', async () => {
    const table = new IdempotencyTable<string>({ windowMs: 1_000, now: () => 0 });
    const coordinator = new IdempotentWriteCoordinator<string>({ table });
    const write = vi.fn(async () => 'never');
    await expect(coordinator.execute(42 as never, write, 1)).rejects.toThrow('msgId must be a non-empty string');
    expect(write).not.toHaveBeenCalled();
    expect(table.size).toBe(0);
  });
});
