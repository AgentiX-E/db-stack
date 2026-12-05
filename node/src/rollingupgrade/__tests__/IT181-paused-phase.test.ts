/**
 * IT-181 — the documented `paused` phase must be observable.
 *
 * Contract (docs/rollingupgrade/api/rolling-upgrade.md:39): getPhase() reports
 * where the run is, and `paused` is one of the eleven named phases. The type
 * UpgradePhase declares it, and the event trail emits `paused`, so a caller
 * polling getPhase() must be able to see the state the orchestrator is in
 * while it waits at a batch boundary.
 *
 * The implementation recorded the pause in a private boolean and emitted an
 * event, but never assigned `paused` to the phase. A run that was paused at a
 * batch boundary kept reporting `rolling` for as long as it waited.
 */
import { describe, it, expect } from 'vitest';
import { RollingUpgradeOrchestrator } from '../impl/RollingUpgradeOrchestrator.js';
import type { RollingUpgradePlan } from '../interfaces/index.js';

function plan(nodes: string[]): RollingUpgradePlan {
  return {
    id: 'paused-phase',
    name: 'Paused phase',
    targetVersion: '2.0.0',
    nodes,
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'manual_only',
    healthCheckNames: ['gate'],
  };
}

describe('IT-181: getPhase reports the paused phase', () => {
  it('reports paused immediately after pause() and restores the prior phase on resume()', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      probe: { reportedVersion: async () => '2.0.0' },
    });

    expect(orchestrator.getPhase()).toBe('idle');
    await orchestrator.pause();
    expect(orchestrator.getPhase()).toBe('paused');

    await orchestrator.resume();
    expect(orchestrator.getPhase()).toBe('idle');
  });

  it('reports paused while the run waits at the batch boundary', async () => {
    let paused = false;
    let observed: string | undefined;
    const orchestrator = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      probe: { reportedVersion: async () => '2.0.0' },
      sleep: async (ms: number) => {
        if (ms === 100) {
          observed = orchestrator.getPhase();
          await orchestrator.resume();
        }
      },
    });

    orchestrator.registerHealthCheck('gate', async () => {
      if (!paused) {
        paused = true;
        await orchestrator.pause();
      }
      return { healthy: true, nodes: [], evaluatedAt: 0 };
    });

    const stats = await orchestrator.execute(plan(['n1', 'n2']));

    expect(observed).toBe('paused');
    expect(stats.phase).toBe('completed');
  });

  it('resume without a preceding pause leaves an idle phase untouched', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      probe: { reportedVersion: async () => '2.0.0' },
    });

    await orchestrator.resume();

    expect(orchestrator.getPhase()).toBe('idle');
  });

  it('a second pause does not replace the phase restored by resume', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      probe: { reportedVersion: async () => '2.0.0' },
    });

    await orchestrator.pause();
    await orchestrator.pause();
    await orchestrator.resume();

    expect(orchestrator.getPhase()).toBe('idle');
  });
});
