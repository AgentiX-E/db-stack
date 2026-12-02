/**
 * IT-146 — eager deadlock notification contract.
 *
 * IDeadlockDetector.start() is documented as "Start monitoring for deadlocks"
 * and onDeadlock() as "Callback invoked when a deadlock is detected". A consumer
 * that starts the detector and registers a callback must be notified as soon as
 * a wait-for cycle closes — without reaching for the manual detectDeadlocks()
 * probe. The manual model stays intact when start() was never called.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryDeadlockDetector } from '../impl/InMemoryDeadlockDetector.js';
import type { IDeadlockInfo } from '../interfaces/index.js';

describe('IT-146: eager deadlock notification', () => {
  it('notifies onDeadlock when a cycle closes after start(), with no manual probe', async () => {
    const detector = new InMemoryDeadlockDetector();
    const seen: IDeadlockInfo[] = [];
    detector.onDeadlock((info) => seen.push(info));
    await detector.start();

    detector.reportLockAcquired('txA', 'res-1');
    detector.reportLockAcquired('txB', 'res-2');
    detector.reportLockWait('txA', 'res-2');
    // The cycle closes on this report; no explicit detectDeadlocks() follows.
    detector.reportLockWait('txB', 'res-1');

    expect(seen).toHaveLength(1);
    expect(seen[0]!.cycle).toContain('txA');
    expect(seen[0]!.cycle).toContain('txB');
    expect(detector.getDeadlockCount()).toBe(1);
  });

  it('keeps the manual detectDeadlocks model when start() was never called', () => {
    const detector = new InMemoryDeadlockDetector();
    let calls = 0;
    detector.onDeadlock(() => {
      calls += 1;
    });

    detector.reportLockAcquired('txA', 'res-1');
    detector.reportLockAcquired('txB', 'res-2');
    detector.reportLockWait('txA', 'res-2');
    detector.reportLockWait('txB', 'res-1');

    // No start(): eager detection is off, so no automatic notification.
    expect(calls).toBe(0);
    // The manual probe still detects and notifies exactly once.
    expect(detector.detectDeadlocks()).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it('stop() disables eager detection', async () => {
    const detector = new InMemoryDeadlockDetector();
    let calls = 0;
    detector.onDeadlock(() => {
      calls += 1;
    });
    await detector.start();
    await detector.stop();

    detector.reportLockAcquired('txA', 'res-1');
    detector.reportLockAcquired('txB', 'res-2');
    detector.reportLockWait('txA', 'res-2');
    detector.reportLockWait('txB', 'res-1');

    expect(calls).toBe(0);
  });
});
