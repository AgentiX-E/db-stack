/**
 * IT-151 — topology backoff reaches the retry timer.
 *
 * IMultiLeaderReplication documents `maxBackoffSeconds` as the per-target
 * backoff strategy: intra-dc=3s, cross-dc=60s, edge=300s. doTick computes the
 * exponential backoff from that base (capped at 300s) and hands it to
 * scheduleTick, but scheduleTick used to clamp every delay to 5000 ms — so a
 * cross-DC target retried every 5s instead of 60s, defeating the topology
 * policy. These cases pin that a topology backoff is honoured while the normal
 * short tick still fires promptly.
 */

import { describe, it, expect, vi } from 'vitest';
import { MultiLeaderReplication } from './MultiLeaderReplication';
import { HLC } from '../hlc/HLC';
import type { ReplicationConfig } from '../interfaces/replication/IMultiLeaderReplication';
import type { IOutboxStore } from '../interfaces/outbox/IOutboxStore';
import type { ITransport } from '../interfaces/transport/ITransport';

function makeConfig(targets: ReplicationConfig['targets']): ReplicationConfig {
  return {
    nodeId: 'local',
    dc: 'dc-east',
    curveDir: '/tmp/test',
    acknowledgement: 'none',
    tickMs: 10,
    batchSize: 100,
    targets,
  };
}

function bareMlr() {
  const store = { fetchOldestPending: vi.fn().mockResolvedValue([]) } as unknown as IOutboxStore;
  const transport = {} as ITransport;
  return new MultiLeaderReplication({ transport, outbox: store, config: makeConfig([]) });
}

function worker(backoffMs = 60_000) {
  return {
    nodeId: 't2',
    backoffMs,
    tickMs: 10,
    lastAttemptAt: 0,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastErrorMessage: null,
    consecutiveFailures: 1,
    running: true,
    connected: true,
    stopRequested: false,
    tickTimer: null,
  };
}

describe('IT-151 — topology backoff', () => {
  it('does not retry a cross-DC target before its 60s backoff elapses', () => {
    vi.useFakeTimers();
    try {
      const mlr = bareMlr();
      const w = worker(60_000);
      const doTick = vi.spyOn(mlr as any, 'doTick').mockResolvedValue(undefined);

      mlr['scheduleTick'](w, 60_000);

      vi.advanceTimersByTime(5_000);
      expect(doTick).not.toHaveBeenCalled(); // the old 5s cap retried here

      vi.advanceTimersByTime(54_999);
      expect(doTick).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(doTick).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('CONTROL: a short normal tick still fires promptly', () => {
    vi.useFakeTimers();
    try {
      const mlr = bareMlr();
      const w = worker();
      const doTick = vi.spyOn(mlr as any, 'doTick').mockResolvedValue(undefined);

      mlr['scheduleTick'](w, 10);
      vi.advanceTimersByTime(10);
      expect(doTick).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('CONTROL: stopRequested suppresses the scheduled tick', () => {
    vi.useFakeTimers();
    try {
      const mlr = bareMlr();
      const w = worker();
      w.stopRequested = true;
      const doTick = vi.spyOn(mlr as any, 'doTick').mockResolvedValue(undefined);

      mlr['scheduleTick'](w, 10);
      vi.advanceTimersByTime(100);
      expect(doTick).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
