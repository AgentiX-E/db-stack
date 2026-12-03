/**
 * IT-161 — getDeadLetterEntries() returns entries newest last.
 *
 * Contract (IOutboxStore.ts:59): "Every dead lettered entry, newest last."
 * The implementation iterated the `dlq:<id>` keys in LMDB key order, so ids
 * entry:10/11/12 sorted before entry:2 — the last element was entry:9, not the
 * most recently dead-lettered entry.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutboxStore } from '../OutboxStore';
import type { OutboxEntryInput } from '../../interfaces/outbox/OutboxEntry';
import { makeHLC } from '../../hlc/HLC';

const T0 = Date.parse('2026-03-01T00:00:00.000Z');
let dir: string;
let store: OutboxStore | undefined;
let clock = T0;

function input(): OutboxEntryInput {
  return {
    msgId: `msg-${Math.random().toString(36).slice(2)}`,
    targetPeerIds: ['peer-b'],
    payload: new TextEncoder().encode('{}'),
    timestamp: makeHLC(BigInt(T0), 0, 'node-a'),
    type: 'replicate',
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outbox-it161-'));
  clock = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  store = new OutboxStore({ dataDir: dir, retryWindowMs: 0 });
});

afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('IT-161: dead letter entries are ordered newest last', () => {
  it('the last entry is the most recently dead-lettered one', async () => {
    const s = store!;
    // Dead-letter 12 entries in sequence, advancing the clock so deadAt increases.
    for (let i = 1; i <= 12; i++) {
      clock = T0 + i * 1000;
      const added = await s.add(input());
      s.markFailed(added.id, 'link down');
    }

    const dead = s.getDeadLetterEntries();
    expect(dead).toHaveLength(12);
    // Lexicographic LMDB order would end at entry:9; contract requires newest.
    expect(dead.at(-1)!.id).toBe('entry:12');
  });
});
