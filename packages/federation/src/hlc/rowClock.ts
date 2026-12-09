/**
 * G6 at the scope federation actually operates in: the store's order is the DC's clock.
 *
 * `MirroredStore` decides which of two rows for one key survives, and it asks a
 * `RowClock` what "later" means. A datacenter already has an answer to that question —
 * the hybrid logical clock every replicated operation is stamped with — and using a
 * second one would be two orders for one log: a row could be newer for the store and
 * older for the replication stream, and no test would notice.
 *
 * This adapter is the whole of the bridge, and it is deliberately tiny. `next()` reads
 * the clock the DC already maintains; `observe()` feeds a peer's stamp back into it, so
 * the next local write is ordered after everything this store has applied. That second
 * half is the part that cannot be skipped: without it a node whose wall clock is behind
 * issues stamps lower than the rows it just accepted, and loses its own writes.
 *
 * @module @agentix-e/db-federation/hlc/rowClock
 */

import type { RowClock, RowStamp } from '@agentix-e/db-node/extension';
import { rowStamp } from '@agentix-e/db-node/extension';

import type { IHLCTimestamp } from '../interfaces/hlc/IHLCTimestamp';
import type { HLC } from './HLC';
import { makeHLC } from './HLC';

/**
 * Present an `HLC` as the clock a shared store orders its rows with.
 *
 * `writer` defaults to the clock's own node id, which is what a replication stream
 * already uses to identify the writer — one identity, one place.
 */
export function hlcRowClock(clock: HLC, writer: string = clock.nodeId): RowClock {
  return {
    next(): RowStamp {
      const tick = clock.now();
      return rowStamp(tick.wallTime, tick.logical, writer);
    },
    observe(stamp: RowStamp): void {
      // Rebuilt as a timestamp rather than compared field by field: `observe` is the
      // clock's own rule for how far ahead a peer can put it, and duplicating that rule
      // here would be a second implementation of the thing this adapter exists to reuse.
      const remote: IHLCTimestamp = makeHLC(stamp.wall, stamp.logical, stamp.by);
      clock.observe(remote);
    },
  };
}
