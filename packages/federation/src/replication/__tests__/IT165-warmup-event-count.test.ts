/**
 * IT-165 RED: warmup must emit exactly warmupEvents, not batchSize multiples.
 *
 * Written contract (src/replication/CDCBenchRunner.ts:21):
 *   "Number of warmup events before measurement. Default: 100"
 *
 * _emitWarmup sent `batchSize` events per batch and used ceil(warmupEvents /
 * batchSize) batches, so the real warmup count was
 * ceil(warmupEvents/batchSize) * batchSize. With batchSize 1000 and
 * warmupEvents 100 it emitted 1000 — ten times the promised number. Real
 * recording sink, no mocks.
 */

import { describe, it, expect } from 'vitest';
import { CDCBenchRunner } from '../CDCBenchRunner';
import type { ICDCSink, CDCSinkEvent } from '../../interfaces/replication/ICDCSink';

class RecordingSink implements ICDCSink {
  readonly name = 'recording';
  readonly batches: number[][] = [];

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async emit(events: CDCSinkEvent[]): Promise<void> {
    this.batches.push(events.map((e) => Number(e.id.replace('evt-', ''))));
  }
}

describe('IT-165 warmup emits exactly warmupEvents', () => {
  it('does not multiply warmup by a larger batch size', async () => {
    const sink = new RecordingSink();
    const runner = new CDCBenchRunner({
      totalEvents: 10,
      batchSizes: [1000],
      warmupEvents: 100,
      concurrency: 1,
    });

    await runner.run(sink);

    // The first batch is the warmup. It must contain exactly ids evt-0..evt-99.
    // The old code emitted evt-0..evt-999 (1000 events) in one batch.
    const warmup = sink.batches[0]!;
    expect(warmup).toHaveLength(100);
    expect(warmup[0]).toBe(0);
    expect(warmup[99]).toBe(99);
  });
});
