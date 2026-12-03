/**
 * IT-165 RED: a frame older by sentAt is counted as outOfOrder.
 *
 * Written contract (src/core/HeartbeatProtocol.ts:69):
 *   "Frames at or below the last accepted sequence, or older by `sentAt`."
 *
 * The implementation incremented outOfOrder only in the seq<=previous.seq
 * branch. A higher sequence whose sentAt went backwards set lastError but left
 * outOfOrder at 0, understating clock-step / late-frame incidence to operators.
 * Real protocol + detector + in-process transport, no mocks.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { InProcessTransport } from '../transport/InProcessTransport';
import { HLC } from '../hlc/HLC';
import { DCSplitBrainDetector } from './DCSplitBrainDetector';
import { HeartbeatProtocol } from './HeartbeatProtocol';
import { buildHeartbeatFrame, type HeartbeatBody } from './heartbeatFrame';

const INTERVAL = 20;

function body(overrides: Partial<HeartbeatBody> = {}): HeartbeatBody {
  return {
    dcId: 'dc-b',
    nodeId: 'node-b',
    seq: 1,
    sentAt: 2_000,
    hlc: { wallTime: 2_000, logical: 1, nodeId: 'node-b' },
    appliedCount: 0,
    ...overrides,
  };
}

function frame(b: HeartbeatBody) {
  return buildHeartbeatFrame(`hb-${b.seq}-node-b`, 'node-b', 'node-a', b, new HLC('node-b').now());
}

describe('IT-165 sentAt regressions count as outOfOrder', () => {
  let protocol: HeartbeatProtocol;
  let detector: DCSplitBrainDetector;

  beforeEach(() => {
    const key = `it165-${Math.random().toString(36).slice(2)}`;
    const transport = new InProcessTransport({ nodeId: 'node-a', registryKey: key });
    detector = new DCSplitBrainDetector({
      nodeId: 'node-a',
      dcId: 'dc-a',
      hlc: new HLC('node-a'),
      heartbeatIntervalMs: INTERVAL,
    });
    detector.start();
    protocol = new HeartbeatProtocol(transport, new HLC('node-a'), detector, {
      nodeId: 'node-a',
      dcId: 'dc-a',
      targets: ['node-b'],
      intervalMs: INTERVAL,
    });
  });

  afterEach(() => {
    protocol.stop();
    detector.stop();
  });

  it('counts a higher-sequence frame whose sentAt went backwards', () => {
    protocol.handle({ ...frame(body({ seq: 1, sentAt: 2_000 })), receivedAt: Date.now() });
    protocol.handle({ ...frame(body({ seq: 2, sentAt: 1_000 })), receivedAt: Date.now() });

    const status = protocol.getStatus();
    expect(status.received).toBe(2);
    // Both frames are accepted, but the second is older by sentAt and must be
    // counted as outOfOrder alongside the seq-based branch.
    expect(status.outOfOrder).toBe(1);
  });

  it('still counts a reordered sequence (CONTROL)', () => {
    protocol.handle({ ...frame(body({ seq: 5, sentAt: 2_000 })), receivedAt: Date.now() });
    protocol.handle({ ...frame(body({ seq: 2, sentAt: 3_000 })), receivedAt: Date.now() });

    expect(protocol.getStatus().outOfOrder).toBe(1);
    expect(protocol.getStatus().received).toBe(1);
  });
});
