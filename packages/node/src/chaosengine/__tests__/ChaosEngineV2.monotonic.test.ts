/**
 * ChaosEngineV2 — scenario-budget rollback regression tests.
 *
 * `maxDurationMs` is a safety bound on a duration: `now - startTime`. It is not
 * a display metric. `Date.now()` is not a duration source — an NTP correction
 * or a VM migration can step it backwards, turning the subtraction negative so
 * the timeout never fires and the scenario keeps injecting faults past its
 * safe budget. These cases inject a controlled epoch source so the clamp is
 * exercised without sleeping or touching the host clock. The watermark is
 * pinned with a real observation at the peak before the source steps back: a
 * clamp can only hold a maximum it has actually observed.
 *
 * The reported `durationMs` is deliberately outside this scope and stays on
 * the wall clock.
 */

import { describe, it, expect } from 'vitest';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';
import { ChaosEngineV2 } from '../impl/ChaosEngineV2.js';
import type {
  ChaoticInvariant,
  ChaosScenario,
  ChaosScenarioStep,
  ChaosTransportStats,
  IChaosTransport,
  IChaoticInvariantChecker,
  InvariantCheckResult,
} from '../interfaces/v2-types.js';

/** Minimal transport stub: the scenario only needs registration and healing. */
class StubTransport implements IChaosTransport {
  public partitioned = 0;

  constructor(public readonly transportId: string) {}

  isolate(peerTransportIds: string[]): void {
    this.partitioned += peerTransportIds.length;
  }

  heal(peerTransportIds: string[]): void {
    this.partitioned = Math.max(0, this.partitioned - peerTransportIds.length);
  }

  healAll(): void {
    this.partitioned = 0;
  }

  setMessageLoss(_rate: number): void {}

  setLatency(_ms: number): void {}

  async stop(): Promise<void> {}

  async start(): Promise<void> {}

  getStats(): ChaosTransportStats {
    return {
      messagesSent: 0,
      messagesLost: 0,
      messagesDelayed: 0,
      partitioned: this.partitioned,
      avgLatencyMs: 0,
      connectedPeers: 1,
      totalPeers: 2,
    };
  }

  isHealthy(): boolean {
    return this.partitioned === 0;
  }
}

/** Checker stub: these scenarios carry no invariants, so checks are inert. */
class PassThroughChecker implements IChaoticInvariantChecker {
  async check(invariant: ChaoticInvariant): Promise<InvariantCheckResult> {
    return { invariant, passed: true, detail: 'stub check' };
  }

  async checkAll(invariants: ChaoticInvariant[]): Promise<InvariantCheckResult[]> {
    const results: InvariantCheckResult[] = [];
    for (const invariant of invariants) {
      results.push(await this.check(invariant));
    }
    return results;
  }
}

const makeStep = (index: number): ChaosScenarioStep => ({
  name: `step-${index + 1}`,
  fault: {
    type: 'network-partition',
    targets: ['node-a'],
    durationMs: 0,
    config: {},
  },
  waitMs: 0,
});

const makeScenario = (maxDurationMs: number): ChaosScenario => ({
  name: 'monotonic-budget',
  description: 'Four quick fault injections bounded by maxDurationMs',
  seed: 17,
  maxDurationMs,
  steps: [0, 1, 2, 3].map(makeStep),
});

const newEngine = async (clock: MonotonicClock): Promise<ChaosEngineV2> => {
  const engine = new ChaosEngineV2({ clock });
  await engine.start([new StubTransport('node-a'), new StubTransport('node-b')]);
  return engine;
};

describe('ChaosEngineV2 — monotonic scenario budget', () => {
  it('CEV2.1 breaks the scenario early when the epoch clock steps backwards after the budget was exceeded', async () => {
    // A realistic epoch anchor close to the host clock keeps the guard case
    // honest: a raw Date.now() read must still be inside the budget there.
    const t0 = Date.now();
    let t = t0;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const engine = await newEngine(clock);
    const scenario = makeScenario(5_000);

    let pinned = false;
    engine.onStepCompleted(() => {
      if (pinned) return;
      pinned = true;
      // The budget really elapsed and was observed, then the host clock steps
      // back to before the anchor. Under Date.now() the next subtraction is
      // negative, so all four steps run; the clamp holds the peak and breaks.
      t = t0 + scenario.maxDurationMs + 10_000;
      clock.now();
      t = t0 - 1;
    });

    const result = await engine.runScenario(scenario, new PassThroughChecker());

    expect(pinned).toBe(true);
    expect(result.stepsExecuted).toBeLessThan(scenario.steps.length);
    expect(result.errors.some((error) => error.includes('timed out'))).toBe(true);
    expect(result.passed).toBe(false);
    await engine.stop();
  });

  it('CEV2.2 completes every step when the clock stays within budget', async () => {
    const t = Date.now();
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const engine = await newEngine(clock);
    const scenario = makeScenario(5_000);

    const result = await engine.runScenario(scenario, new PassThroughChecker());

    expect(result.stepsExecuted).toBe(scenario.steps.length);
    expect(result.errors).toHaveLength(0);
    expect(result.passed).toBe(true);
    await engine.stop();
  });
});
