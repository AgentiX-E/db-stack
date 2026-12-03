/**
 * IT-164 RED: the deadlock victim must be the oldest transaction in the cycle.
 *
 * Written contract (docs/monitor/architecture.md:47 and README.md:166):
 *   "3. Choose victim: oldest transaction in cycle"
 *   "selects oldest transaction as victim"
 *
 * The implementation chose `cycle[0]`, the first node on the DFS path, and
 * documented that it had no timestamp so it used a deterministic DFS node.
 * "Oldest" is observable without adding a public timestamp: the transaction
 * that reported a lock first is the oldest participant. This test builds a
 * two-transaction cycle where the DFS head is the younger transaction so the
 * victim choice is observable, with no mocks.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryDeadlockDetector } from '../impl/InMemoryDeadlockDetector.js';

describe('IT-164 deadlock victim is the oldest transaction', () => {
  it('selects the transaction that acquired a lock first as victim', () => {
    const detector = new InMemoryDeadlockDetector();
    const victims: string[] = [];
    detector.onDeadlock((info) => victims.push(info.victimTransaction));

    // tx-old is the oldest participant: it takes its lock first.
    detector.reportLockAcquired('tx-old', 'r1');
    // tx-young joins later.
    detector.reportLockAcquired('tx-young', 'r2');

    // Close the cycle: old waits on young's resource, young waits on old's.
    detector.reportLockWait('tx-young', 'r1');
    detector.reportLockWait('tx-old', 'r2');

    detector.detectDeadlocks();

    expect(victims).toHaveLength(1);
    expect(victims[0]).toBe('tx-old');
  });
});
