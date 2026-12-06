/**
 * IT-182 — ChaosEngineV2 samples invariants only once, after the wait window.
 *
 * Contract (node/docs/chaosengine/api/chaos.md:86-88): "A step's invariants are
 * checked **during** its duration, not after — an invariant that only holds at
 * the end is not the invariant a user cares about." Contract
 * (interfaces/v2-types.ts:56): invariants are "to verify during this step's
 * duration".
 *
 * The runner injects the fault, sleeps the whole `waitMs` without a single
 * observation, and only then calls checker.checkAll. A divergence that is
 * visible mid-window but already healed by the end is therefore reported as a
 * pass — the exact false result the contract forbids.
 *
 * Fix: an optional `sampleIntervalMs` on the step enables observation at that
 * cadence throughout the window. Absent -> byte-identical single end check.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ChaosEngineV2 } from '../impl/ChaosEngineV2.js';
import type {
  IChaosTransport,
  IChaoticInvariantChecker,
  ChaosTransportStats,
  ChaosScenario,
  ChaoticInvariant,
  InvariantCheckResult,
} from '../interfaces/v2-types.js';

/** Real in-memory transport: tracks its own fault state, no stubbed methods. */
class InMemoryChaosTransport implements IChaosTransport {
  public messageLossRate = 0;
  public latencyMs = 0;
  public isolatedPeers = new Set<string>();
  public stopped = false;

  constructor(public readonly transportId: string) {}

  isolate(ids: string[]): void {
    for (const id of ids) this.isolatedPeers.add(id);
  }
  heal(ids: string[]): void {
    for (const id of ids) this.isolatedPeers.delete(id);
  }
  healAll(): void {
    this.isolatedPeers.clear();
    this.messageLossRate = 0;
    this.latencyMs = 0;
    this.stopped = false;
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
      partitioned: this.isolatedPeers.size,
      avgLatencyMs: this.latencyMs,
      connectedPeers: 0,
      totalPeers: 1,
    };
  }
  isHealthy(): boolean {
    return !this.stopped && this.isolatedPeers.size === 0 && this.messageLossRate === 0;
  }
}

/**
 * Real checker whose verdict is a function of the number of observations: the
 * first two are clean, every later one reports divergence. This models a fault
 * visible only while the window is actually sampled and already gone at the
 * single end-of-window observation.
 */
class ConvergingInvariantChecker implements IChaoticInvariantChecker {
  public rounds = 0;
  constructor(private readonly failFromRound = 3) {}

  async check(invariant: ChaoticInvariant): Promise<InvariantCheckResult> {
    return { invariant, passed: true, detail: 'single' };
  }
  async checkAll(invariants: ChaoticInvariant[]): Promise<InvariantCheckResult[]> {
    this.rounds++;
    return invariants.map((invariant) => ({
      invariant,
      passed: this.rounds < this.failFromRound,
      detail: `observation ${this.rounds}`,
    }));
  }
}

function scenario(sampleIntervalMs?: number): ChaosScenario {
  const step: ChaosScenario['steps'][number] = {
    name: 'mid-window-divergence',
    fault: { type: 'message-loss', targets: ['n1'], durationMs: 0, config: { rate: 0.5 } },
    waitMs: 40,
    invariants: ['no-data-loss'],
  };
  if (sampleIntervalMs !== undefined) step.sampleIntervalMs = sampleIntervalMs;
  return {
    name: 'mid-window',
    description: 'catch a divergence visible only during the window',
    seed: 1,
    maxDurationMs: 2_000,
    steps: [step],
  };
}

describe('IT-182: ChaosEngineV2 observes invariants during a step window', () => {
  let engine: ChaosEngineV2;
  let transport: InMemoryChaosTransport;

  beforeEach(async () => {
    engine = new ChaosEngineV2();
    transport = new InMemoryChaosTransport('n1');
    await engine.start([transport]);
  });

  it('RED: single end-of-window check misses a mid-window divergence', async () => {
    const checker = new ConvergingInvariantChecker(3);
    const result = await engine.runScenario(scenario(5), checker);
    // Sampling must produce >= 3 observations; round 3 exposes divergence.
    expect(checker.rounds).toBeGreaterThanOrEqual(3);
    expect(result.invariantResults.some((r) => !r.passed)).toBe(true);
    expect(result.passed).toBe(false);
  });

  it('CONTROL: default path keeps the single end-of-window check', async () => {
    const checker = new ConvergingInvariantChecker(3);
    const result = await engine.runScenario(scenario(), checker);
    // Without sampleIntervalMs, only one in-step check plus the post-heal one.
    expect(checker.rounds).toBe(2);
    expect(result.passed).toBe(true);
  });

  it('CONTROL: sampling a healthy window still passes', async () => {
    const alwaysClean: IChaoticInvariantChecker = {
      async check(invariant) {
        return { invariant, passed: true, detail: 'single' };
      },
      async checkAll(invariants) {
        return invariants.map((invariant) => ({ invariant, passed: true, detail: 'clean' }));
      },
    };
    const result = await engine.runScenario(scenario(5), alwaysClean);
    expect(result.passed).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('a non-positive sample interval falls back to the byte-identical default', async () => {
    const checker = new ConvergingInvariantChecker(3);
    const result = await engine.runScenario(scenario(0), checker);
    expect(checker.rounds).toBe(2);
    expect(result.passed).toBe(true);
  });

  it('a sample interval wider than the window produces a single sample', async () => {
    const checker = new ConvergingInvariantChecker(3);
    await engine.runScenario(scenario(5_000), checker);
    // one in-window sample + one post-heal check
    expect(checker.rounds).toBe(2);
  });

  it('a throwing checker during sampling is recorded as an error, not thrown', async () => {
    const throwing: IChaoticInvariantChecker = {
      async check(invariant) {
        return { invariant, passed: true, detail: 'single' };
      },
      async checkAll(invariants) {
        throw new Error('observer unavailable');
      },
    };
    const result = await engine.runScenario(scenario(5), throwing);
    expect(result.passed).toBe(false);
    expect(result.errors.some((e) => e.includes('observer unavailable'))).toBe(true);
  });
});
