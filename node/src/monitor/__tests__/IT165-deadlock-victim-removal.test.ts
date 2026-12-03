/**
 * IT-165 RED: deadlock resolution must remove the chosen victim, not the DFS head.
 *
 * Written contract (docs/monitor/architecture.md:47-48):
 *   "3. Choose victim: oldest transaction in cycle"
 *   "4. Remove victim from wait-for graph"
 *
 * IT-164 fixed the victim choice (oldest by first-report order) but resolution
 * still deleted cycle[0] — the node where DFS happened to start — leaving the
 * chosen victim in the graph. A second cycle that only the victim could close
 * was therefore missed. Real detector, no mocks.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryDeadlockDetector } from '../impl/InMemoryDeadlockDetector.js';

describe('IT-165 deadlock removes the chosen victim', () => {
  it('removes the oldest victim so a later cycle it closes is detected', () => {
    const detector = new InMemoryDeadlockDetector();

    // tx-old arrives first and holds r1.
    detector.reportLockAcquired('tx-old', 'r1');
    // tx-young arrives later and holds r2 and r3.
    detector.reportLockAcquired('tx-young', 'r2');
    detector.reportLockAcquired('tx-young', 'r3');

    // Cycle 1: old waits on young's r2; young waits on old's r1.
    detector.reportLockWait('tx-young', 'r1');
    detector.reportLockWait('tx-old', 'r2');

    const first = detector.detectDeadlocks();
    expect(first).toHaveLength(1);
    // The oldest participant is the victim.
    expect(first[0]!.resolvedBy).toBe('tx-old');

    // Resolution should have removed tx-old's wait edge. Now tx-old waits on
    // r3 as well: only the victim (tx-old) can close this second cycle. If the
    // detector wrongly removed the DFS head (tx-young), no cycle is found.
    detector.reportLockWait('tx-old', 'r3');
    const second = detector.detectDeadlocks();
    expect(second).toHaveLength(1);
  });
});
