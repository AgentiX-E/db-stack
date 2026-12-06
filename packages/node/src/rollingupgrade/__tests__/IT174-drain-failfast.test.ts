/**
 * IT-174 — a drain that exceeds its timeout must be explicit.
 *
 * DrainConfig.timeoutMs was a dead parameter: _drainAndUpgrade slept for
 * connectionDrainMs and upgraded regardless of the budget, so a node that
 * could not drain hung the rollout forever. Contract now: wait at most the
 * budget; when the graceful window exceeds it, call the engine-agnostic
 * forceStop port if provided, otherwise fail fast with a typed error instead
 * of silently pretending the drain completed.
 */
import { describe, it, expect } from 'vitest';
import { RollingUpgradeOrchestrator } from '../impl/RollingUpgradeOrchestrator.js';
import type { IVersionProbe, RollingUpgradePlan } from '../interfaces/types.js';

const probe: IVersionProbe = { reportedVersion: async () => '2.0.0' };

function plan(drain?: RollingUpgradePlan['drain']): RollingUpgradePlan {
  return {
    id: 'it174',
    name: 'drain fail-fast',
    targetVersion: '2.0.0',
    nodes: ['n1'],
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'manual_only',
    healthCheckNames: [],
    drain,
  };
}

function orchestrator() {
  return new RollingUpgradeOrchestrator({ minBakeMs: 0, probe, sleep: async () => {} });
}

describe('IT-174 rolling-upgrade drain timeout', () => {
  it('invokes forceStop and continues when the drain exceeds the budget', async () => {
    const stopped: string[] = [];
    const e = orchestrator();
    const stats = await e.execute(
      plan({
        timeoutMs: 100,
        waitForInflight: true,
        connectionDrainMs: 500,
        forceStop: async (id) => {
          stopped.push(id);
        },
      }),
    );
    expect(stopped).toEqual(['n1']);
    expect(stats.upgradedNodes).toBe(1);
    const types = e.getEvents().map((ev) => ev.type);
    expect(types).toContain('drain_timeout');
    expect(types).toContain('force_stop_applied');
  });

  it('aborts with a typed error when the budget is exceeded with no forceStop port', async () => {
    const e = orchestrator();
    await expect(
      e.execute(plan({ timeoutMs: 100, waitForInflight: true, connectionDrainMs: 500 })),
    ).rejects.toMatchObject({ name: 'DrainTimeoutError' });
    expect(e.getPhase()).toBe('aborted');
    expect(e.getEvents().map((ev) => ev.type)).toContain('drain_timeout');
  });

  it('never touches forceStop when the drain fits the budget', async () => {
    const stopped: string[] = [];
    const e = orchestrator();
    await e.execute(
      plan({
        timeoutMs: 500,
        waitForInflight: true,
        connectionDrainMs: 100,
        forceStop: async (id) => {
          stopped.push(id);
        },
      }),
    );
    expect(stopped).toEqual([]);
    expect(e.getEvents().map((ev) => ev.type)).not.toContain('drain_timeout');
  });

  it('does not drain at all when waitForInflight is false', async () => {
    const e = orchestrator();
    const stats = await e.execute(plan({ timeoutMs: 1, waitForInflight: false, connectionDrainMs: 5000 }));
    expect(stats.upgradedNodes).toBe(1);
    expect(e.getEvents().map((ev) => ev.type)).not.toContain('drain_timeout');
  });
});
