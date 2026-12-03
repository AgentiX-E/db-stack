/**
 * IT-160 — the documented config keys must drive fault injection.
 *
 * Contract (docs/chaosengine/api/chaos.md:64-65): "config is fault-specific —
 * `{ ms: 250 }` for latency, `{ rate: 0.1 }` for loss". The public examples use
 * those keys. The implementation must honour them (legacy keys remain accepted
 * as a fallback so existing callers do not break).
 */

import { describe, it, expect } from 'vitest';
import { ChaosEngineV2 } from '../impl/ChaosEngineV2.js';
import type { IChaosTransport, ChaosFaultV2, ChaosTransportStats } from '../interfaces/v2-types.js';

class RecordingTransport implements IChaosTransport {
  public latencyMs = 0;
  public messageLossRate = 0;
  constructor(public readonly transportId: string) {}
  isolate(_ids: string[]): void {}
  heal(_ids: string[]): void {}
  healAll(): void {
    this.latencyMs = 0;
    this.messageLossRate = 0;
  }
  setMessageLoss(rate: number): void {
    this.messageLossRate = rate;
  }
  setLatency(ms: number): void {
    this.latencyMs = ms;
  }
  async stop(): Promise<void> {}
  async start(): Promise<void> {}
  getStats(): ChaosTransportStats {
    return {
      messagesSent: 0,
      messagesLost: 0,
      messagesDelayed: 0,
      partitioned: 0,
      avgLatencyMs: this.latencyMs,
      connectedPeers: 1,
      totalPeers: 1,
    };
  }
  isHealthy(): boolean {
    return true;
  }
}

function fault(type: string, config: Record<string, unknown>): ChaosFaultV2 {
  return { type: type as ChaosFaultV2['type'], targets: ['node-0'], durationMs: 0, config };
}

describe('IT-160: documented fault config keys', () => {
  it('honours { ms } for latency-injection', async () => {
    const engine = new ChaosEngineV2();
    const transport = new RecordingTransport('node-0');
    await engine.start([transport]);
    await engine.inject(fault('latency-injection', { ms: 250 }));
    expect(transport.latencyMs).toBe(250);
    await engine.stop();
  });

  it('honours { rate } for message-loss', async () => {
    const engine = new ChaosEngineV2();
    const transport = new RecordingTransport('node-0');
    await engine.start([transport]);
    await engine.inject(fault('message-loss', { rate: 0.1 }));
    expect(transport.messageLossRate).toBe(0.1);
    await engine.stop();
  });

  it('still honours the legacy latencyMs / lossRate keys', async () => {
    const engine = new ChaosEngineV2();
    const transport = new RecordingTransport('node-0');
    await engine.start([transport]);
    await engine.inject(fault('latency-injection', { latencyMs: 300 }));
    await engine.inject(fault('message-loss', { lossRate: 0.7 }));
    expect(transport.latencyMs).toBe(300);
    expect(transport.messageLossRate).toBe(0.7);
    await engine.stop();
  });
});
