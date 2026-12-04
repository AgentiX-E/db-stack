/**
 * IT-176 — WatchApi history replay through an injected, cluster-agnostic port.
 *
 * The contract declares `includeHistory` and `startIndex` on WatchOptions, but
 * the old watch() implementation never read either: a consumer that reconnect-ed
 * permanently lost every event between its checkpoint and now. These tests pin
 * the ruling — replay is opt-in via an injected IWatchHistorySource, a bounded
 * window whose start was compacted away raises an explicit error, and asking to
 * replay without a source is itself an error (never a silent future-only watch).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus, type ProposalCommittedEvent } from '../../../consensus/events/EventBus';
import {
  WatchApi,
  InMemoryWatchHistorySource,
  type WatchEvent,
  type WatchHistoryEntry,
} from '../../../consensus/watch/WatchApi';

function committed(index: number, data: string): ProposalCommittedEvent {
  return {
    type: 'proposal.committed',
    timestamp: 1000 + index,
    nodeId: 1,
    index,
    term: 5,
    data,
  };
}

function history(index: number, key: string, value: string): WatchHistoryEntry {
  return { index, key, value, term: 5, timestamp: 1000 + index };
}

describe('IT-176 — WatchApi history replay', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('replays retained history with the original index and prefix-filters it', () => {
    const source = new InMemoryWatchHistorySource([
      history(1, 'users:1', 'Alice'),
      history(2, 'orders:1', 'widget'),
      history(3, 'users:2', 'Bob'),
    ]);
    const api = new WatchApi(bus, undefined, source);
    const seen: WatchEvent[] = [];
    api.watch('users:', (event) => void seen.push(event), { startIndex: 1 });

    expect(seen.map((e) => e.index)).toEqual([1, 3]);
    expect(seen.map((e) => e.key)).toEqual(['users:1', 'users:2']);
    expect(seen[0]).toMatchObject({ value: 'Alice', term: 5, timestamp: 1001 });
  });

  it('resumes from a lastIndex checkpoint without replaying earlier entries', () => {
    const source = new InMemoryWatchHistorySource([
      history(1, 'k:1', 'a'),
      history(2, 'k:2', 'b'),
      history(3, 'k:3', 'c'),
    ]);
    const api = new WatchApi(bus, undefined, source);
    const seen: WatchEvent[] = [];
    api.watch('k:', (event) => void seen.push(event), { startIndex: 3 });
    expect(seen.map((e) => e.index)).toEqual([3]);

    // Events committed after the replay snapshot still arrive on the live path.
    bus.emit(committed(4, JSON.stringify({ key: 'k:4', value: 'd' })));
    expect(seen.map((e) => e.index)).toEqual([3, 4]);
  });

  it('includeHistory without a startIndex replays the whole retained window', () => {
    const source = new InMemoryWatchHistorySource([history(7, 'a:1', 'x'), history(8, 'a:2', 'y')]);
    const api = new WatchApi(bus, undefined, source);
    const seen: WatchEvent[] = [];
    api.watch('a:', (event) => void seen.push(event), { includeHistory: true });
    expect(seen.map((e) => e.index)).toEqual([7, 8]);
  });

  it('raises an explicit error when the requested start was compacted away', () => {
    const source = new InMemoryWatchHistorySource([history(5, 'a:1', 'x')]);
    const api = new WatchApi(bus, undefined, source);
    expect(() => api.watch('a:', () => {}, { startIndex: 2 })).toThrow(/compacted|retention|retained/i);
  });

  it('raises an explicit error when the requested start is beyond committed history', () => {
    const source = new InMemoryWatchHistorySource([history(1, 'a:1', 'x')]);
    const api = new WatchApi(bus, undefined, source);
    expect(() => api.watch('a:', () => {}, { startIndex: 99 })).toThrow(/beyond|ahead|committed|next/i);
  });

  it('rejects a replay request when no history source was injected', () => {
    const api = new WatchApi(bus);
    expect(() => api.watch('a:', () => {}, { startIndex: 1 })).toThrow(/history source|inject/i);
  });

  it('stays future-only (backward compatible) when replay is not requested', () => {
    const source = new InMemoryWatchHistorySource([history(1, 'a:1', 'old')]);
    const api = new WatchApi(bus, undefined, source);
    const seen: WatchEvent[] = [];
    api.watch('a:', (event) => void seen.push(event));
    // Injected source alone must not change the default: no replay.
    expect(seen).toHaveLength(0);
    bus.emit(committed(2, JSON.stringify({ key: 'a:2', value: 'new' })));
    expect(seen.map((e) => e.index)).toEqual([2]);
  });
});
