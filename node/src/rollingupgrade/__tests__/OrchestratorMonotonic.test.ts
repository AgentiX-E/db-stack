import { describe, it, expect } from 'vitest';
import { RollingUpgradeOrchestrator } from '../impl/RollingUpgradeOrchestrator.js';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';
import type { IVersionProbe, RollingUpgradePlan } from '../interfaces/types.js';

/**
 * A plan's `maxDurationMs` is a duration budget: `now - startTime`. `Date.now()`
 * is not a duration source — an NTP correction or a VM migration can step it
 * backwards, turning the subtraction negative so the timeout abort never fires
 * and the rollout keeps replacing nodes past its safe budget.
 *
 * These cases inject a controlled epoch source through the orchestrator's
 * optional clock and pin the watermark with a real observation at the peak
 * before the source steps back — a clamp can only hold a maximum it has seen.
 * The guard case keeps the source still, so a control run with a raw `Date.now()`
 * budget read kills only the regression case.
 */
const T0 = Date.now();
const MAX_DURATION_MS = 500;

const instantSleep = async (): Promise<void> => {};

/** A probe whose nodes already run the target version. */
const settledProbe: IVersionProbe = { reportedVersion: async () => '2.0.0' };

function makePlan(overrides: Partial<RollingUpgradePlan> = {}): RollingUpgradePlan {
  return {
    id: 'monotonic-plan',
    name: 'Monotonic Plan',
    targetVersion: '2.0.0',
    nodes: ['n1', 'n2', 'n3'],
    batchStrategy: 'fixed_size',
    batchSize: 1,
    rollbackTrigger: 'manual_only',
    healthCheckNames: ['ok'],
    drain: { timeoutMs: 1, waitForInflight: false, connectionDrainMs: 1 },
    maxDurationMs: MAX_DURATION_MS,
    ...overrides,
  };
}

describe('RollingUpgradeOrchestrator wall-clock rollback', () => {
  it('aborts a duration budget after the clock steps backwards past the peak', async () => {
    let t = T0;
    // The orchestrator wraps even an injected source, so injection cannot
    // bypass the clamp. This clock mirrors a live component watching the peak.
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const orchestrator = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe,
      clock,
    });

    orchestrator.registerHealthCheck('ok', async () => {
      // Mid-loop: real time passes the budget and a live reader observes it,
      // then the host clock is corrected to before the upgrade started.
      t = T0 + MAX_DURATION_MS + 1;
      clock.now();
      t = T0 - 10_000;
      return { healthy: true, nodes: [], evaluatedAt: t };
    });

    const stats = await orchestrator.execute(makePlan());

    expect(orchestrator.getPhase()).toBe('aborted');
    expect(stats.events.map((event) => event.type)).toContain('upgrade_aborted');
  });

  it('completes normally when the duration budget is not exceeded', async () => {
    const t = T0;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const orchestrator = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe,
      clock,
    });

    orchestrator.registerHealthCheck('ok', async () => ({
      healthy: true,
      nodes: [],
      evaluatedAt: t,
    }));

    const stats = await orchestrator.execute(makePlan());

    expect(orchestrator.getPhase()).toBe('completed');
    expect(stats.events.map((event) => event.type)).toContain('upgrade_completed');
    expect(stats.events.map((event) => event.type)).not.toContain('upgrade_aborted');
  });
});
