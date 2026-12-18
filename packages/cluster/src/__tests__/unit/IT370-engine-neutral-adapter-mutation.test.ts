/**
 * IT-370 — what the engine-neutral adapter's mutants ask of the suite.
 *
 * `EngineBackedReplica` is the only wiring between an arbitrary `IStorageEngine` and
 * Raft's replica contract: it validates the envelope, deduplicates replays, decodes
 * proposeBatch envelopes, keeps the applied watermark monotonic and refuses applies
 * after a failed restore. A surviving mutant here is a double-applied write, a
 * watermark that moves backwards, a snapshot that captures a state the envelope's
 * index does not describe, or a batch whose shape is guessed instead of validated.
 *
 * Every case drives a real replica over a small recording engine (or the reference
 * memory engine); nothing is mocked. The cases are written against the survivors of
 * the first mutation run of the file, so each one names the decision it pins.
 */

import { describe, expect, it } from 'vitest';
import { EngineBackedReplica, decodeSnapshotEnvelope, encodeSnapshotEnvelope } from '../../engines/EngineBackedReplica';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine';
import { ClusterErrorCode } from '../../interfaces/types';
import type { EngineApplyContext, IStorageEngine } from '../../interfaces/IStorageEngine';
import type { ApplyEntry } from '../../interfaces/IShardReplica';

function put(key: string, value: string): string {
  return JSON.stringify({ op: 'put', key, value });
}

function entry(index: number, term: number, data: string | Buffer, extra: Partial<ApplyEntry> = {}): ApplyEntry {
  return { index, term, command: 'exec', data, ...extra };
}

function batch(index: number, term: number, subs: Array<Record<string, unknown>>): ApplyEntry {
  return {
    index,
    term,
    command: 'exec',
    data: JSON.stringify({ __batch: true, batchMsgId: `batch-${index}`, entries: subs }),
    msgId: `batch-${index}`,
    type: 'exec',
  };
}

/**
 * A minimal engine that records every apply, can hold one apply open to model a
 * slow write, and keeps a small key/value state so snapshot payloads can be read.
 * It never decodes a batch: decoding belongs to the adapter, and that separation is
 * what lets these cases tell an ordinary payload from a decoded one.
 */
class RecordingEngine implements IStorageEngine {
  readonly name = 'recording';
  readonly calls: EngineApplyContext[] = [];
  readonly payloads: Buffer[] = [];
  private readonly state = new Map<string, string>();
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  onApply: (() => Promise<void>) | null = null;

  hold(): void {
    this.gate = new Promise((resolve) => {
      this.releaseGate = resolve;
    });
  }

  release(): void {
    this.releaseGate?.();
    this.gate = null;
    this.releaseGate = null;
  }

  async apply(context: EngineApplyContext, payload: Buffer): Promise<void> {
    this.calls.push(context);
    this.payloads.push(Buffer.from(payload));
    if (this.onApply) await this.onApply();
    const pending = this.gate;
    if (pending) await pending;
    try {
      const parsed = JSON.parse(payload.toString('utf8')) as {
        op?: unknown;
        key?: unknown;
        value?: unknown;
      };
      if (parsed && parsed.op === 'put' && typeof parsed.key === 'string' && typeof parsed.value === 'string') {
        this.state.set(parsed.key, parsed.value);
      }
    } catch {
      // An opaque payload is valid for the adapter; the recording engine records it
      // and leaves its key/value state alone.
    }
  }

  async query(_request: Buffer): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  async snapshot(): Promise<Buffer> {
    return Buffer.from(JSON.stringify({ entries: [...this.state.entries()] }), 'utf8');
  }

  async restore(snapshot: Buffer): Promise<void> {
    const parsed = JSON.parse(snapshot.toString('utf8')) as { entries: Array<[string, string]> };
    this.state.clear();
    for (const [key, value] of parsed.entries) this.state.set(key, value);
  }

  async sizeInBytes(): Promise<number> {
    return 0;
  }

  async close(): Promise<void> {
    this.state.clear();
  }
}

describe('IT-370 — EngineBackedReplica mutation survivors', () => {
  it('refuses a negative boundary index when framing a snapshot', () => {
    expect(() => encodeSnapshotEnvelope({ shardId: 1, index: -1, term: 1, payload: Buffer.alloc(0) })).toThrow(
      /non-negative/,
    );
    expect(() => encodeSnapshotEnvelope({ shardId: 1, index: Number.NaN, term: 1, payload: Buffer.alloc(0) })).toThrow(
      /non-negative/,
    );
  });

  it('treats index 0 as a valid already-applied position and skips it', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });

    await expect(replica.apply(entry(0, 1, put('a', '1')))).resolves.toBeUndefined();

    expect(replica.skippedReplays).toBe(1);
    expect(replica.lastAppliedIndex()).toBe(0);
    expect(engine.calls).toHaveLength(0);
  });

  it('names the hole applying past a failed snapshot install would leave', async () => {
    const replica = new EngineBackedReplica({ shardId: 1, engine: new RecordingEngine() });
    await replica.restore(Buffer.alloc(0)).catch(() => undefined);

    const error = await replica.apply(entry(1, 1, put('a', '1'))).then(
      () => undefined,
      (err: unknown) => err as Error & { code?: string },
    );

    expect(error?.code).toBe(ClusterErrorCode.INTERNAL_ERROR);
    expect(error?.message).toContain(
      'Applying past it would leave this replica with a current applied index and a hole in its state.',
    );
  });

  it('counts a forward jump only when the index skips past the next expected one', async () => {
    const replica = new EngineBackedReplica({ shardId: 1, engine: new RecordingEngine() });

    await replica.apply(entry(1, 1, put('a', '1')));
    await replica.apply(entry(2, 1, put('b', '2')));
    expect(replica.forwardJumps).toBe(0);

    await replica.apply(entry(5, 1, put('c', '3')));
    expect(replica.forwardJumps).toBe(1);
  });

  it('does not wait on its own tail when snapshot is requested from inside an apply', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });
    let taken: Buffer | null = null;
    engine.onApply = async () => {
      taken = await replica.snapshot(1);
    };

    await replica.apply(entry(1, 1, put('a', '1')));

    expect(taken).not.toBeNull();
    expect(decodeSnapshotEnvelope(taken!, 1)).toMatchObject({ shardId: 1, index: 1 });
  });

  it('waits for a queued apply before capturing a snapshot at the top level', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });
    await replica.apply(entry(1, 1, put('a', '1')));

    engine.hold();
    const slow = replica.apply(entry(2, 1, put('b', '2')));
    const pending = replica.snapshot();
    const timer = setTimeout(() => engine.release(), 25);
    const envelope = decodeSnapshotEnvelope(await pending, 1);
    clearTimeout(timer);
    await slow;

    expect(envelope.index).toBe(2);
    expect(JSON.parse(envelope.payload.toString('utf8'))).toEqual({
      entries: [
        ['a', '1'],
        ['b', '2'],
      ],
    });
    expect(replica.lastAppliedIndex()).toBe(2);
  });

  it('waits for a queued apply after a batch apply as well', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });
    await replica.apply(batch(1, 1, [{ msgId: 'm1', data: put('a', '1') }]));

    engine.hold();
    const slow = replica.apply(entry(2, 1, put('b', '2')));
    const pending = replica.snapshot();
    const timer = setTimeout(() => engine.release(), 25);
    const envelope = decodeSnapshotEnvelope(await pending, 1);
    clearTimeout(timer);
    await slow;

    expect(envelope.index).toBe(2);
    expect(JSON.parse(envelope.payload.toString('utf8'))).toEqual({
      entries: [
        ['a', '1'],
        ['b', '2'],
      ],
    });
  });

  it('treats a Buffer payload that looks like a batch envelope as opaque bytes', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });
    const opaque = Buffer.from(
      JSON.stringify({ __batch: true, entries: [{ msgId: 'm1', data: put('a', '1') }] }),
      'utf8',
    );

    await replica.apply(entry(1, 1, opaque));

    expect(engine.calls).toHaveLength(1);
    expect(engine.payloads[0]).toEqual(opaque);
    expect(replica.skippedReplays).toBe(0);
  });

  it.each([
    ['invalid json', 'not-json'],
    ['null', 'null'],
    ['a number', '42'],
    ['a string', '"text"'],
    ['an array', '[1,2]'],
    ['an object without __batch', '{"key":"value"}'],
    ['__batch false with entries', '{"__batch":false,"entries":[]}'],
    ['__batch true with non-array entries', '{"__batch":true,"entries":{}}'],
  ])('applies %s as one ordinary entry', async (_name, data) => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });

    await replica.apply(entry(1, 1, data));

    expect(engine.calls).toHaveLength(1);
    expect(engine.payloads[0]?.toString('utf8')).toBe(data);
    expect(replica.skippedReplays).toBe(0);
    expect(replica.lastAppliedIndex()).toBe(1);
  });

  it.each([
    ['null', 'null'],
    ['a number', '5'],
  ])('refuses a %s batch sub-entry with ClusterError', async (_name, raw) => {
    const replica = new EngineBackedReplica({ shardId: 1, engine: new RecordingEngine() });
    const malformed = {
      index: 1,
      term: 1,
      command: 'exec',
      data: JSON.stringify({ __batch: true, entries: [JSON.parse(raw)] }),
      msgId: 'batch-1',
      type: 'exec',
    } satisfies ApplyEntry;

    await expect(replica.apply(malformed)).rejects.toMatchObject({
      code: ClusterErrorCode.INVALID_ARGUMENT,
      message: expect.stringContaining('non-object sub-entry'),
    });
  });

  it('includes the type operand on a batch sub-entry only when the sub-entry names one', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });

    await replica.apply(
      batch(1, 1, [
        { msgId: 'm1', type: 'exec', data: put('a', '1') },
        { msgId: 'm2', data: put('b', '2') },
        { msgId: 'm3', type: 5, data: put('c', '3') },
      ]),
    );

    expect(engine.calls).toHaveLength(3);
    expect(engine.calls[0]).toMatchObject({ msgId: 'm1', operation: 'exec', index: 1, applyTerm: 1 });
    expect(engine.calls[1]).toMatchObject({ msgId: 'm2', index: 1, applyTerm: 1 });
    expect(Object.hasOwn(engine.calls[1]!, 'operation')).toBe(false);
    // A non-string type operand is ignored rather than passed to the engine.
    expect(engine.calls[2]).toMatchObject({ msgId: 'm3', index: 1, applyTerm: 1 });
    expect(Object.hasOwn(engine.calls[2]!, 'operation')).toBe(false);
  });

  it('clears applied batch message ids on a successful restore', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });
    await replica.apply(batch(1, 1, [{ msgId: 'm1', data: put('a', '1') }]));
    expect(engine.calls).toHaveLength(1);

    const empty = encodeSnapshotEnvelope({
      shardId: 1,
      index: 10,
      term: 1,
      payload: Buffer.from(JSON.stringify({ entries: [] }), 'utf8'),
    });
    await replica.restore(empty);

    await replica.apply(batch(11, 1, [{ msgId: 'm1', data: put('a', '1') }]));
    expect(engine.calls).toHaveLength(2);
    expect(engine.calls[1]?.msgId).toBe('m1');
    expect(replica.lastAppliedIndex()).toBe(11);
  });

  it('advances the watermark for a boundary snapshot only when the boundary is ahead', async () => {
    const engine = new RecordingEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });
    await replica.apply(entry(3, 1, put('a', '1')));

    const plain = decodeSnapshotEnvelope(await replica.snapshot(), 1);
    expect(plain.index).toBe(3);
    expect(replica.lastAppliedIndex()).toBe(3);

    const ahead = decodeSnapshotEnvelope(await replica.snapshot(10), 1);
    expect(ahead.index).toBe(10);
    expect(replica.lastAppliedIndex()).toBe(10);

    const behind = decodeSnapshotEnvelope(await replica.snapshot(4), 1);
    expect(behind.index).toBe(4);
    expect(replica.lastAppliedIndex()).toBe(10);
  });

  it('keeps the watermark monotonic when an older batch replay carries a new msgId', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 1, engine });
    await replica.apply(batch(5, 3, [{ msgId: 'm1', data: put('a', '1') }]));

    await replica.apply(
      batch(4, 2, [
        { msgId: 'm1', data: put('a', '1') },
        { msgId: 'm2', data: put('b', '2') },
      ]),
    );

    expect(replica.lastAppliedIndex()).toBe(5);
    const envelope = decodeSnapshotEnvelope(await replica.snapshot(), 1);
    expect(envelope.term).toBe(3);
    expect(engine.appliedContexts.map((context) => context.msgId)).toEqual(['m1', 'm2']);
  });
});
