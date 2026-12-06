/**
 * IT-175 — proposeBatch receive-side sub-entry apply.
 *
 * The written contract says a batch is decoded on the receiver and every
 * sub-entry is applied individually, keyed by its own msgId, with the whole
 * batch id used only as a fast path. The old apply path handed the opaque
 * `{__batch, entries}` blob to the engine as one command, which cannot decode,
 * and the index-based replica dedup would have swallowed sub-entries sharing
 * the batch's single Raft index anyway.
 *
 * These tests drive a real EngineBackedReplica over a real MemoryStorageEngine:
 * no mocks. They pin the four semantic cases from the deferred research ruling.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { EngineBackedReplica } from '../../engines/EngineBackedReplica';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine';
import type { ApplyEntry } from '../../interfaces/IShardReplica';

function put(key: string, value: string): string {
  return JSON.stringify({ op: 'put', key, value });
}

async function readValue(engine: MemoryStorageEngine, key: string): Promise<string | null> {
  const reply = await engine.query(Buffer.from(JSON.stringify({ op: 'get', key }), 'utf8'));
  return JSON.parse(reply.toString('utf8')).value ?? null;
}

/** Build the same wire envelope proposeBatch produces on the leader. */
function makeBatch(index: number, batchMsgId: string, subs: Array<{ msgId: string; data: string }>): ApplyEntry {
  return {
    index,
    term: 1,
    command: 'exec',
    data: JSON.stringify({
      __batch: true,
      batchMsgId,
      entries: subs.map((s) => ({ msgId: s.msgId, type: 'exec', data: s.data })),
    }),
    msgId: batchMsgId,
    type: 'exec',
  };
}

describe('IT-175 — batch sub-entry apply', () => {
  let engine: MemoryStorageEngine;
  let replica: EngineBackedReplica;

  beforeEach(() => {
    engine = new MemoryStorageEngine();
    replica = new EngineBackedReplica({ shardId: 1, engine });
  });

  it('applies every sub-entry in order with its own msgId', async () => {
    await replica.apply(
      makeBatch(1, 'batch-1', [
        { msgId: 'm1', data: put('a', '1') },
        { msgId: 'm2', data: put('b', '2') },
      ]),
    );
    expect(await readValue(engine, 'a')).toBe('1');
    expect(await readValue(engine, 'b')).toBe('2');
    expect(engine.appliedContexts.map((c) => c.msgId)).toEqual(['m1', 'm2']);
    expect(replica.lastAppliedIndex()).toBe(1);
  });

  it('replaying the same batch produces no ghost writes', async () => {
    const batch = makeBatch(1, 'batch-1', [
      { msgId: 'm1', data: put('a', '1') },
      { msgId: 'm2', data: put('b', '2') },
    ]);
    await replica.apply(batch);
    await replica.apply(batch);
    // Two distinct sub-msgs applied once each, not four times on replay.
    expect(engine.appliedContexts).toHaveLength(2);
    expect(await readValue(engine, 'a')).toBe('1');
  });

  it('a batch-id hit with a new sub-msgId still applies the new sub-entry', async () => {
    await replica.apply(makeBatch(1, 'batch-1', [{ msgId: 'm1', data: put('a', '1') }]));
    // Same batch id and index, but a second sub-entry with a fresh msgId.
    await replica.apply(
      makeBatch(1, 'batch-1', [
        { msgId: 'm1', data: put('a', '1') },
        { msgId: 'm2', data: put('b', '2') },
      ]),
    );
    expect(await readValue(engine, 'b')).toBe('2');
    expect(engine.appliedContexts.map((c) => c.msgId)).toEqual(['m1', 'm2']);
  });

  it('uses the sub-msgId as the idempotency key across different batch ids', async () => {
    await replica.apply(makeBatch(1, 'batch-A', [{ msgId: 'm1', data: put('a', '1') }]));
    // Different batch id and index, but the same sub-msgId with a new value.
    await replica.apply(makeBatch(2, 'batch-B', [{ msgId: 'm1', data: put('a', '999') }]));
    expect(await readValue(engine, 'a')).toBe('1');
    expect(engine.appliedContexts).toHaveLength(1);
  });

  it('does not misclassify a plain (non-batch) entry as a batch', async () => {
    const plain: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'exec',
      data: put('plain', 'yes'),
      msgId: 'p1',
      type: 'exec',
    };
    await replica.apply(plain);
    expect(await readValue(engine, 'plain')).toBe('yes');
    expect(engine.appliedContexts).toHaveLength(1);
  });

  it('treats a non-JSON data payload as a plain entry, not a batch', async () => {
    // Buffer data short-circuits batch detection; a non-JSON string falls out
    // of JSON.parse and is likewise handed to the engine as an ordinary command.
    const bufferEntry: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'exec',
      data: Buffer.from(put('buf', 'ok')),
      msgId: 'b1',
    };
    await replica.apply(bufferEntry);
    expect(await readValue(engine, 'buf')).toBe('ok');

    const badJson: ApplyEntry = {
      index: 2,
      term: 1,
      command: 'exec',
      data: '{"__batch":',
      msgId: 'b2',
    };
    await expect(replica.apply(badJson)).rejects.toThrow(/not valid JSON/);
  });

  it('treats a JSON primitive payload as a plain entry', async () => {
    const primitive: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'exec',
      data: '42',
      msgId: 'p2',
    };
    await expect(replica.apply(primitive)).rejects.toThrow(/must be a JSON object/);
  });

  it('rejects a malformed batch envelope with an explicit error', async () => {
    const nonObjectSub: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'exec',
      data: JSON.stringify({ __batch: true, entries: [42] }),
      msgId: 'bad-1',
    };
    await expect(replica.apply(nonObjectSub)).rejects.toThrow(/non-object sub-entry/);

    const missingMsgId: ApplyEntry = {
      index: 2,
      term: 2,
      command: 'exec',
      data: JSON.stringify({ __batch: true, entries: [{ data: put('x', '1') }] }),
      msgId: 'bad-2',
    };
    await expect(replica.apply(missingMsgId)).rejects.toThrow(/non-empty msgId/);

    const nonStringData: ApplyEntry = {
      index: 3,
      term: 3,
      command: 'exec',
      data: JSON.stringify({ __batch: true, entries: [{ msgId: 'm1', data: 5 }] }),
      msgId: 'bad-3',
    };
    await expect(replica.apply(nonStringData)).rejects.toThrow(/data must be a string/);
  });

  it('applies a sub-entry with no type field (optional operation omitted)', async () => {
    const entry: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'exec',
      data: JSON.stringify({ __batch: true, entries: [{ msgId: 'noType', data: put('t', 'v') }] }),
      msgId: 'batch-no-type',
    };
    await replica.apply(entry);
    expect(await readValue(engine, 't')).toBe('v');
    expect(engine.appliedContexts[0]?.operation).toBeUndefined();
  });
});
