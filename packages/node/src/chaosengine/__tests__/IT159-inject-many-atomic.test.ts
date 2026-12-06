/**
 * IT-159 — injectMany must be atomic from the caller's point of view.
 *
 * Contract (docs/chaosengine/api/chaos.md): "Injects a set atomically from the
 * caller's point of view — a partially-applied set is not a state this leaves
 * behind." When one fault in the set fails, no fault from that set may remain
 * active or applied to a transport.
 */

import { describe, it, expect } from 'vitest';
import { ChaosEngineV2 } from '../impl/ChaosEngineV2.js';
import type { IChaosTransport, ChaosFaultV2, ChaosTransportStats } from '../interfaces/v2-types.js';

/**
 * A real in-memory transport that records the injected latency, so a rollback
 * can be observed through the transport's own state rather than a spy.
 */
class RecordingTransport implements IChaosTransport {
  public latencyMs = 0;
  public messageLossRate = 0;
  public stopped = false;
  private readonly peers: number;

  constructor(
    public readonly transportId: string,
    peers = 3,
  ) {
    this.peers = peers;
  }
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
  async stop(): Promise<void> {
    this.stopped = true;
  }
  async start(): Promise<void> {
    this.stopped = false;
  }
  getStats(): ChaosTransportStats {
    return {
      messagesSent: 0,
      messagesLost: 0,
      messagesDelayed: 0,
      partitioned: 0,
      avgLatencyMs: this.latencyMs,
      connectedPeers: this.peers,
      totalPeers: this.peers,
    };
  }
  isHealthy(): boolean {
    return !this.stopped && this.messageLossRate === 0 && this.latencyMs === 0;
  }
}

function fault(type: string, overrides: Partial<ChaosFaultV2> = {}): ChaosFaultV2 {
  return {
    type: type as ChaosFaultV2['type'],
    targets: ['node-0'],
    durationMs: 0,
    config: {},
    ...overrides,
  };
}

describe('IT-159: injectMany atomicity', () => {
  it('rolls back an already-injected fault when a later fault in the set is invalid', async () => {
    const engine = new ChaosEngineV2();
    const transport = new RecordingTransport('node-0');
    await engine.start([transport]);

    let injected = 0;
    let resolved = 0;
    engine.onFaultInjected(() => injected++);
    engine.onFaultResolved(() => resolved++);

    const faults: ChaosFaultV2[] = [
      fault('latency-injection', { config: { latencyMs: 250 } }),
      fault('bogus-unknown-type'),
    ];

    await expect(engine.injectMany(faults)).rejects.toThrow(/Unknown fault type/);

    // No fault from the failed set may remain active or applied to the transport.
    expect(engine.getActiveFaults()).toHaveLength(0);
    expect(transport.latencyMs).toBe(0);
    expect(transport.isHealthy()).toBe(true);
    // Whatever was injected must have been resolved again.
    expect(resolved).toBe(injected);

    await engine.stop();
  });

  it('keeps all faults active on the fully successful path', async () => {
    const engine = new ChaosEngineV2();
    await engine.start([new RecordingTransport('node-0'), new RecordingTransport('node-1')]);

    const ids = await engine.injectMany([
      fault('latency-injection', { targets: ['node-0'], config: { latencyMs: 100 } }),
      fault('message-loss', { targets: ['node-1'], config: { lossRate: 0.5 } }),
    ]);

    expect(ids).toHaveLength(2);
    expect(engine.getActiveFaults()).toHaveLength(2);

    await engine.stop();
  });
});
