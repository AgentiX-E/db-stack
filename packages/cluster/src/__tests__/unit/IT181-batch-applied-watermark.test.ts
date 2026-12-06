/**
 * IT-181 lane B, defect 1: a batch replay must not rewind the applied watermark.
 *
 * Written contract (src/engines/EngineBackedReplica.ts): "Monotonic position."
 * and "the indexes an engine sees are increasing but not necessarily
 * consecutive". The batch fast path already guards the watermark when every
 * sub-msgId was seen; the path that applies an unseen sub-msgId must keep the
 * same invariant. A replay of an older batch may carry a new sub-msgId, and
 * applying that sub-write must not move appliedIndex or appliedTerm backwards.
 *
 * Real state: MemoryStorageEngine plus its real in-memory Map, no mocks.
 */

import { describe, it, expect } from 'vitest';
import { EngineBackedReplica, decodeSnapshotEnvelope } from '../../engines/EngineBackedReplica';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine';
import type { ApplyEntry } from '../../interfaces/IShardReplica';

function batch(index: number, term: number, msgId: string, key: string, value: string): ApplyEntry {
  return {
    index,
    term,
    command: 'proposeBatch',
    data: JSON.stringify({
      __batch: true,
      entries: [{ msgId, data: JSON.stringify({ op: 'put', key, value }) }],
    }),
  };
}

async function keysOf(replica: EngineBackedReplica): Promise<string[]> {
  const answer = await replica.query(Buffer.from(JSON.stringify({ op: 'keys' }), 'utf8'));
  return JSON.parse(answer.toString('utf8')).keys as string[];
}

describe('IT-181 batch replay preserves the monotonic applied watermark', () => {
  it('does not rewind appliedIndex when an older batch carries a new sub-msgId', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });

    await replica.apply(batch(5, 3, 'sub-a', 'alpha', '1'));
    expect(replica.lastAppliedIndex()).toBe(5);

    // A late delivery of an older batch with a sub-write never seen before: the
    // sub-write must be applied, but the committed watermark must stay at 5.
    await replica.apply(batch(2, 1, 'sub-b', 'beta', '2'));

    expect(await keysOf(replica)).toContain('beta');
    expect(replica.lastAppliedIndex()).toBe(5);
  });

  // CONTROL: the guards must still let a genuinely newer batch advance both
  // positions; the fix is a monotonic clamp, not a freeze.
  it('advances the watermark for a newer batch', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });

    await replica.apply(batch(5, 3, 'sub-a', 'alpha', '1'));
    await replica.apply(batch(9, 4, 'sub-b', 'beta', '2'));

    expect(replica.lastAppliedIndex()).toBe(9);
    const frame = decodeSnapshotEnvelope(await replica.snapshot(), 0);
    expect(frame.term).toBe(4);
  });

  it('keeps the fast replay path from rewinding the watermark either', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });

    await replica.apply(batch(5, 3, 'sub-a', 'alpha', '1'));
    // Same sub-msgId at an older position: every sub-write is known, so the
    // replay is dropped and neither position may move backwards.
    await replica.apply(batch(2, 1, 'sub-a', 'alpha', '1'));

    expect(replica.skippedReplays).toBe(1);
    expect(replica.lastAppliedIndex()).toBe(5);
    expect(decodeSnapshotEnvelope(await replica.snapshot(), 0).term).toBe(3);
  });

  it('rejects a batch whose sub-entry data is not a string', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });
    const malformed: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'proposeBatch',
      data: JSON.stringify({ __batch: true, entries: [{ msgId: 'bad', data: 7 }] }),
    };
    await expect(replica.apply(malformed)).rejects.toThrow('data must be a string');
    expect(replica.lastAppliedIndex()).toBe(0);
  });

  it('lets a fully replayed batch advance to a newer committed position', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });

    await replica.apply(batch(5, 3, 'sub-a', 'alpha', '1'));
    // All sub-msgIds are known, but the entry is a newer committed position.
    await replica.apply(batch(9, 4, 'sub-a', 'alpha', '1'));

    expect(replica.skippedReplays).toBe(1);
    expect(replica.lastAppliedIndex()).toBe(9);
    expect(decodeSnapshotEnvelope(await replica.snapshot(), 0).term).toBe(4);
  });

  it('applies only unseen sub-msgIds when a partial batch replays', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });
    const mixed: ApplyEntry = {
      index: 6,
      term: 4,
      command: 'proposeBatch',
      data: JSON.stringify({
        __batch: true,
        entries: [
          { msgId: 'sub-a', data: JSON.stringify({ op: 'put', key: 'alpha', value: '1' }) },
          { msgId: 'sub-b', data: JSON.stringify({ op: 'put', key: 'beta', value: '2' }), type: 'put' },
        ],
      }),
    };

    await replica.apply(batch(5, 3, 'sub-a', 'alpha', '1'));
    await replica.apply(mixed);

    expect(await keysOf(replica)).toEqual(['alpha', 'beta']);
    expect(replica.lastAppliedIndex()).toBe(6);
    expect(engine.appliedContexts.filter((c) => c.msgId === 'sub-a')).toHaveLength(1);
    expect(engine.appliedContexts.find((c) => c.msgId === 'sub-b')?.operation).toBe('put');
  });

  it('rejects a batch with a non-object sub-entry', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });
    const malformed: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'proposeBatch',
      data: JSON.stringify({ __batch: true, entries: [7] }),
    };
    await expect(replica.apply(malformed)).rejects.toThrow('non-object sub-entry');
  });

  it('rejects a batch with a blank sub-msgId', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });
    const malformed: ApplyEntry = {
      index: 1,
      term: 1,
      command: 'proposeBatch',
      data: JSON.stringify({ __batch: true, entries: [{ msgId: '   ', data: '{}' }] }),
    };
    await expect(replica.apply(malformed)).rejects.toThrow('non-empty msgId');
  });

  it('does not rewind appliedTerm when an older batch carries a new sub-msgId', async () => {
    const engine = new MemoryStorageEngine();
    const replica = new EngineBackedReplica({ shardId: 0, engine });

    await replica.apply(batch(5, 3, 'sub-a', 'alpha', '1'));
    await replica.apply(batch(2, 1, 'sub-b', 'beta', '2'));

    // The snapshot frame is where a stale appliedTerm becomes externally
    // visible: a frame stamped in an already-left term tells Raft to resume
    // from a position the group has passed.
    const frame = decodeSnapshotEnvelope(await replica.snapshot(), 0);
    expect(frame.term).toBe(3);
  });
});
