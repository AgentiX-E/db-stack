/**
 * DCSplitBrainDetector — `stop()` and the timer it may not own.
 *
 * IT-228. The detector's `stop()` guards `clearInterval` with the handle it
 * holds. Dropping the guard calls `clearInterval(null)`, which Node ignores —
 * and which a timer seam that keeps books does not. The same guard was killed in
 * `HeartbeatProtocol.ts` (IT-223) by recording `clearInterval` through that seam;
 * the detector is the other class in this package that owns one.
 *
 * Its remaining eleven survivors are argued in `docs/maturity.md`: a chain guard
 * the divergence heuristic implies, an array literal that is overwritten before
 * anything reads it, a loop bound whose extra iteration starts an inner loop that
 * ends immediately, and a splice that removes nothing at the boundary.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { HLC } from '../hlc/HLC';
import { DCSplitBrainDetector } from './DCSplitBrainDetector';

afterEach(() => {
  vi.useRealTimers();
});

describe('DCSplitBrainDetector — what stop() touches', () => {
  it('does not clear a timer it never set', () => {
    const real = globalThis.clearInterval;
    const cleared: unknown[] = [];
    globalThis.clearInterval = ((handle: unknown) => {
      cleared.push(handle);
    }) as unknown as typeof clearInterval;

    try {
      const detector = new DCSplitBrainDetector({ nodeId: 'node-a', dcId: 'dc-a', hlc: new HLC('node-a') });
      detector.stop();

      // A stopped-before-started detector holds no handle. Clearing `null` is
      // invisible in Node and not invisible to a caller-supplied timer, and this
      // class is handed one by every host that injects a clock.
      expect(cleared).toEqual([]);
    } finally {
      globalThis.clearInterval = real;
    }
  });

  it('clears the timer it did set, once, and stops reporting itself as running', () => {
    vi.useFakeTimers();
    const real = globalThis.clearInterval;
    const cleared: unknown[] = [];
    globalThis.clearInterval = ((handle: unknown) => {
      cleared.push(handle);
      real(handle as ReturnType<typeof setInterval>);
    }) as unknown as typeof clearInterval;

    try {
      const detector = new DCSplitBrainDetector({
        nodeId: 'node-a',
        dcId: 'dc-a',
        hlc: new HLC('node-a'),
        heartbeatIntervalMs: 1_000,
      });
      detector.start();
      expect(detector.isRunning).toBe(true);

      detector.stop();
      detector.stop();

      // One handle, and a second stop does not invent a second one.
      expect(cleared).toHaveLength(1);
      expect(cleared[0]).not.toBeNull();
      expect(detector.isRunning).toBe(false);
    } finally {
      globalThis.clearInterval = real;
    }
  });
});
