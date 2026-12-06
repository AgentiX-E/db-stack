/**
 * IT-163 — CDCBenchConfig.concurrency is documented but never consumed.
 *
 * Contract (CDCBenchRunner.ts:23): "Concurrent emit parallelism. Default: 1
 * (serial)". The measurement loop awaited each sink.emit() serially, so a
 * concurrency greater than 1 never overlapped two emits.
 */

import { describe, it, expect } from 'vitest';
import { CDCBenchRunner } from '../CDCBenchRunner';
import type { ICDCSink } from '../../interfaces/replication/ICDCSink';
import type { CDCSinkEvent } from '../../interfaces/replication/ICDCSink';

class ObservingSink implements ICDCSink {
  readonly name = 'observing';
  active = 0;
  maxActive = 0;

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async emit(_events: CDCSinkEvent[]): Promise<void> {
    this.active++;
    if (this.active > this.maxActive) this.maxActive = this.active;
    await new Promise((r) => setTimeout(r, 5));
    this.active--;
  }
}

describe('IT-163: benchmark concurrency overlaps emits', () => {
  it('overlaps emits when concurrency is greater than one', async () => {
    const sink = new ObservingSink();
    const runner = new CDCBenchRunner({
      totalEvents: 8,
      batchSizes: [2],
      warmupEvents: 0,
      concurrency: 4,
    });

    await runner.run(sink);

    expect(sink.maxActive).toBeGreaterThan(1);
  });

  it('keeps emits serial at the default concurrency of one (CONTROL)', async () => {
    const sink = new ObservingSink();
    const runner = new CDCBenchRunner({
      totalEvents: 8,
      batchSizes: [2],
      warmupEvents: 0,
      concurrency: 1,
    });

    await runner.run(sink);

    expect(sink.maxActive).toBe(1);
  });
});
