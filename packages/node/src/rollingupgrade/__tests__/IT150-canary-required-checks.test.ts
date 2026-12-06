/**
 * IT-150 — canary requiredChecks must gate promotion.
 *
 * `CanaryConfig.requiredChecks` is documented as "Health checks that must pass
 * before full rollout". The orchestrator used to run only `plan.healthCheckNames`
 * in the canary health gate, so a plan that named a required check but left the
 * batch checks empty promoted the canary without ever executing it. These cases
 * pin the contract: a failing required check blocks promotion even when no batch
 * check is configured, and validation rejects an unregistered required check.
 */

import { describe, it, expect } from 'vitest';
import { RollingUpgradeOrchestrator } from '../impl/RollingUpgradeOrchestrator.js';
import type { RollingUpgradePlan, BatchHealth, IVersionProbe } from '../interfaces/types.js';

const NODES = ['node-01', 'node-02', 'node-03', 'node-04'];

const instantSleep = () => Promise.resolve();

function settledProbe(version = '2.0.0'): IVersionProbe {
  return { reportedVersion: async () => version };
}

function createEngine() {
  return new RollingUpgradeOrchestrator({
    minBakeMs: 0,
    sleep: instantSleep,
    probe: settledProbe(),
  });
}

function plan(overrides: Partial<RollingUpgradePlan> = {}): RollingUpgradePlan {
  return {
    id: 'it150-plan',
    name: 'IT150 Plan',
    targetVersion: '2.0.0',
    nodes: NODES,
    batchStrategy: 'fixed_size',
    batchSize: 2,
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: [],
    canary: undefined,
    ...overrides,
  };
}

function unhealthyCheck(): Promise<BatchHealth> {
  return Promise.resolve({
    healthy: false,
    nodes: [{ healthy: false, details: { reason: 'fail' }, checkedAt: Date.now() }],
    evaluatedAt: Date.now(),
  });
}

describe('IT-150 — canary requiredChecks gate promotion', () => {
  it('fails the canary when a required check is unhealthy and no batch check is set', async () => {
    const engine = createEngine();
    engine.registerHealthCheck('fail', unhealthyCheck);

    const result = await engine.execute(
      plan({
        canary: {
          fraction: 0.25,
          bakeTimeMs: 0,
          requiredChecks: ['fail'],
          autoPromote: true,
        },
        healthCheckNames: [], // the defect: only batch checks used to be run
      }),
    );

    expect(result.phase).toBe('failed');
    expect(result.events.some((e) => e.type === 'canary_failed')).toBe(true);
  });

  it('CONTROL: a passing required check still promotes the canary', async () => {
    const engine = createEngine();
    engine.registerHealthCheck('ok', async () => ({
      healthy: true,
      nodes: [],
      evaluatedAt: Date.now(),
    }));

    const result = await engine.execute(
      plan({
        canary: { fraction: 0.25, bakeTimeMs: 0, requiredChecks: ['ok'], autoPromote: true },
        healthCheckNames: [],
      }),
    );

    expect(result.events.some((e) => e.type === 'canary_promoted')).toBe(true);
    expect(result.phase).toBe('completed');
  });

  it('rejects a plan whose required check is not registered', async () => {
    const engine = createEngine();
    await expect(
      engine.execute(
        plan({
          canary: {
            fraction: 0.25,
            bakeTimeMs: 0,
            requiredChecks: ['missing'],
            autoPromote: true,
          },
          healthCheckNames: [],
        }),
      ),
    ).rejects.toThrow(/required check "missing" is not registered/);
  });
});
