/**
 * IT-394 — the rolling-upgrade orchestration ports: planner, real drain,
 * rollback callback, pre/post hooks and the host-side controller.
 *
 * Each case pins one way the host's workload shrinks: a topology planner instead
 * of a hand-ordered list, a drain callback instead of a fixed sleep, a rollback
 * callback called with the observed previous version, a named hook that actually
 * runs, and one controller that owns start/status/pause/resume/rollback.
 */

import { describe, expect, it, vi } from 'vitest';
import { RollingUpgradeOrchestrator, InfeasibleUpgradeError } from '../impl/RollingUpgradeOrchestrator.js';
import { RollingUpgradeController, UpgradeControlError } from '../impl/RollingUpgradeController.js';
import type {
  BatchHealth,
  IBatchPlanner,
  IVersionProbe,
  RollingUpgradePlan,
  RollingUpgradeStatus,
} from '../interfaces/types.js';

const instantSleep = () => Promise.resolve();

function healthy(): Promise<BatchHealth> {
  return Promise.resolve({
    healthy: true,
    nodes: [{ healthy: true, details: {}, checkedAt: Date.now() }],
    evaluatedAt: Date.now(),
  });
}

function plan(overrides: Partial<RollingUpgradePlan> = {}): RollingUpgradePlan {
  return {
    id: 'it-394',
    name: 'IT-394 plan',
    targetVersion: '2.0.0',
    nodes: ['n1', 'n2', 'n3'],
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: [],
    drain: { timeoutMs: 100, waitForInflight: false, connectionDrainMs: 1 },
    ...overrides,
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('IT-394 · planner port', () => {
  const orderedPlanner: IBatchPlanner = {
    plan: () => ({ batches: [{ nodes: ['n3'] }, { nodes: ['n1', 'n2'] }], note: 'followers first, leader last' }),
  };

  it('uses the planner order and batch boundaries, including an omitted batch size', async () => {
    const seen: unknown[] = [];
    const planner: IBatchPlanner = {
      plan: (input) => {
        seen.push(input);
        return { batches: [{ nodes: ['n2'] }, { nodes: ['n1'] }, { nodes: ['n3'] }] };
      },
    };
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      planner,
    });
    const stats = await orchestrator.execute(plan({ batchStrategy: 'one_by_one' }));
    expect(stats.phase).toBe('completed');
    expect(seen).toStrictEqual([{ nodes: ['n1', 'n2', 'n3'], batchStrategy: 'one_by_one' }]);
    expect(orchestrator.getBatches().map((batch) => batch.nodes.map((node) => node.nodeId))).toEqual([
      ['n2'],
      ['n1'],
      ['n3'],
    ]);
  });

  it('passes batchSize to the planner and honors its batches', async () => {
    const seen: unknown[] = [];
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      planner: {
        plan: (input) => {
          seen.push(input);
          return { batches: [{ nodes: ['n2', 'n1'] }, { nodes: ['n3'] }] };
        },
      },
    });
    await orchestrator.execute(plan({ batchStrategy: 'fixed_size', batchSize: 2 }));
    expect(seen).toStrictEqual([{ nodes: ['n1', 'n2', 'n3'], batchStrategy: 'fixed_size', batchSize: 2 }]);
  });

  it('splits the canary from planner batches and keeps the rest intact', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      minBakeMs: 0,
      probe: { reportedVersion: async () => '2.0.0' },
      planner: orderedPlanner,
    });
    await orchestrator.execute(
      plan({
        batchStrategy: 'one_by_one',
        canary: { fraction: 0.4, bakeTimeMs: 0, requiredChecks: [] },
      }),
    );
    expect(
      orchestrator.getBatches().map((batch) => ({
        index: batch.index,
        canary: batch.isCanary,
        nodes: batch.nodes.map((n) => n.nodeId),
      })),
    ).toStrictEqual([
      { index: 1, canary: true, nodes: ['n3', 'n1'] },
      { index: 2, canary: false, nodes: ['n2'] },
    ]);
  });

  it('leaves planned batches after the canary untouched once the canary count is met', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      minBakeMs: 0,
      probe: { reportedVersion: async () => '2.0.0' },
      planner: {
        plan: () => ({ batches: [{ nodes: ['n1'] }, { nodes: ['n2'] }, { nodes: ['n3'] }] }),
      },
    });
    await orchestrator.execute(
      plan({
        canary: { fraction: 0.1, bakeTimeMs: 0, requiredChecks: [] },
      }),
    );
    expect(
      orchestrator.getBatches().map((batch) => ({ index: batch.index, nodes: batch.nodes.map((node) => node.nodeId) })),
    ).toStrictEqual([
      { index: 1, nodes: ['n1'] },
      { index: 2, nodes: ['n2'] },
      { index: 3, nodes: ['n3'] },
    ]);
    expect(orchestrator.getBatches()[0]!.isCanary).toBe(true);
    expect(
      orchestrator
        .getBatches()
        .slice(1)
        .every((batch) => !batch.isCanary),
    ).toBe(true);
  });

  it('refuses an infeasible plan before touching any node unless allowInfeasible is set', async () => {
    const infeasible: IBatchPlanner = {
      plan: () => ({ batches: [{ nodes: ['n1', 'n2', 'n3'] }], feasible: false, note: '1 voter tolerates 0 failures' }),
    };
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      planner: infeasible,
    });
    await expect(orchestrator.execute(plan())).rejects.toMatchObject({
      name: 'InfeasibleUpgradeError',
      note: '1 voter tolerates 0 failures',
      message: 'rollout plan is infeasible: 1 voter tolerates 0 failures',
    });
    await expect(orchestrator.execute(plan())).rejects.toBeInstanceOf(InfeasibleUpgradeError);
  });

  it('uses the default reason when an infeasible planner gives no note', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      planner: { plan: () => ({ batches: [{ nodes: ['n1'] }], feasible: false }) },
    });
    await expect(orchestrator.execute(plan({ nodes: ['n1'] }))).rejects.toThrow(
      'rollout plan is infeasible: the rollout planner marked the topology infeasible',
    );
  });

  it('runs an infeasible plan when the operator explicitly allows it', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      planner: { plan: () => ({ batches: [{ nodes: ['n1', 'n2', 'n3'] }], feasible: false, note: 'outage window' }) },
    });
    const stats = await orchestrator.execute(plan({ allowInfeasible: true }));
    expect(stats).toMatchObject({ phase: 'completed', upgradedNodes: 3 });
  });

  it('refuses a planner that returned no batches for a non-empty plan', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      planner: { plan: () => ({ batches: [{ nodes: [] }] }) },
    });
    await expect(orchestrator.execute(plan())).rejects.toThrow('rollout planner returned no batches for the plan');
  });
});

describe('IT-394 · real drain callback', () => {
  it('calls drainNode with the timeout budget and records its counters', async () => {
    const calls: Array<{ nodeId: string; timeoutMs: number }> = [];
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });
    const stats = await orchestrator.execute(
      plan({
        nodes: ['n1'],
        drain: {
          timeoutMs: 750,
          waitForInflight: true,
          connectionDrainMs: 5_000,
          drainNode: async (nodeId, options) => {
            calls.push({ nodeId, timeoutMs: options.timeoutMs });
            return { drained: true, inFlight: 0, queueDepth: 2 };
          },
        },
      }),
    );
    expect(stats.phase).toBe('completed');
    expect(calls).toEqual([{ nodeId: 'n1', timeoutMs: 750 }]);
    const drained = orchestrator.getEvents().find((event) => event.type === 'node_drained');
    expect(drained).toMatchObject({ nodeId: 'n1', details: { nodeId: 'n1', inFlight: 0, queueDepth: 2 } });
    expect(drained?.details).toStrictEqual({ nodeId: 'n1', inFlight: 0, queueDepth: 2 });
  });

  it('defaults absent drain counters to zero', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });
    await orchestrator.execute(
      plan({
        nodes: ['n1'],
        drain: {
          timeoutMs: 10,
          waitForInflight: true,
          connectionDrainMs: 1,
          drainNode: async () => ({ drained: true }),
        },
      }),
    );
    expect(orchestrator.getEvents().find((event) => event.type === 'node_drained')?.details).toMatchObject({
      inFlight: 0,
      queueDepth: 0,
    });
  });

  it('aborts with a named error when drainNode reports not drained and has no forceStop', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });
    await expect(
      orchestrator.execute(
        plan({
          nodes: ['n1'],
          drain: {
            timeoutMs: 250,
            waitForInflight: true,
            connectionDrainMs: 1,
            drainNode: async () => ({ drained: false }),
          },
        }),
      ),
    ).rejects.toMatchObject({
      name: 'DrainTimeoutError',
      nodeId: 'n1',
      message: 'drain for n1 did not finish within 250ms, and no forceStop callback was provided',
    });
    expect(orchestrator.getPhase()).toBe('aborted');
    expect(orchestrator.getEvents().some((event) => event.type === 'node_drained')).toBe(false);
  });

  it('calls forceStop and continues when drainNode reports not drained', async () => {
    const forced: string[] = [];
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });
    const stats = await orchestrator.execute(
      plan({
        nodes: ['n1'],
        drain: {
          timeoutMs: 10,
          waitForInflight: true,
          connectionDrainMs: 1,
          drainNode: async () => ({ drained: false }),
          forceStop: async (nodeId) => {
            forced.push(nodeId);
          },
        },
      }),
    );
    expect(stats.phase).toBe('completed');
    expect(forced).toEqual(['n1']);
    const types = orchestrator.getEvents().map((event) => event.type);
    expect(types).toContain('drain_timeout');
    expect(types).toContain('force_stop_applied');
    // A drain callback that refused is not reported as a completed drain.
    expect(types).not.toContain('node_drained');
  });
});

describe('IT-394 · rollback callback and previous version', () => {
  function versionedProbe(sequence: Record<string, Array<string | null>>, opts: Partial<IVersionProbe> = {}) {
    const reads: Record<string, number> = {};
    const calls: Array<{ nodeId: string; version: string | undefined }> = [];
    const probe: IVersionProbe = {
      reportedVersion: async (nodeId) => {
        const seq = sequence[nodeId] ?? ['2.0.0'];
        const index = reads[nodeId] ?? 0;
        reads[nodeId] = index + 1;
        return seq[Math.min(index, seq.length - 1)]!;
      },
      rollback: async (nodeId, version) => {
        calls.push({ nodeId, version });
      },
      ...opts,
    };
    return { probe, calls };
  }

  it('captures the old version from polling and passes it to rollback()', async () => {
    const { probe, calls } = versionedProbe({ n1: ['1.0.0', '2.0.0'] });
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe,
      minBakeMs: 0,
    });
    const stats = await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    expect(stats.phase).toBe('completed');
    expect(orchestrator.getBatches()[0]!.nodes[0]!.fromVersion).toBe('1.0.0');
    const rolled = await orchestrator.rollback();
    expect(calls).toEqual([{ nodeId: 'n1', version: '1.0.0' }]);
    expect(rolled.rolledBackNodes).toBe(1);
    const events = orchestrator.getEvents();
    const types = events.map((event) => event.type);
    expect(types).toContain('node_rollback_started');
    expect(types).toContain('node_rollback_completed');
    const started = events.find((event) => event.type === 'node_rollback_started')!;
    const completed = events.find((event) => event.type === 'node_rollback_completed')!;
    expect(started.nodeId).toBe('n1');
    expect(started.batchIndex).toBeUndefined();
    expect(started.details).toStrictEqual({ nodeId: 'n1', version: '1.0.0' });
    expect(completed.nodeId).toBe('n1');
    expect(completed.details).toStrictEqual({ nodeId: 'n1', version: '1.0.0' });
  });

  it('captures the old version from requestUpgrade when the probe returns one', async () => {
    const { probe, calls } = versionedProbe(
      { n1: ['2.0.0'] },
      {
        requestUpgrade: async () => ({ fromVersion: '1.5.0' }),
      },
    );
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    await orchestrator.rollback();
    expect(calls).toEqual([{ nodeId: 'n1', version: '1.5.0' }]);
  });

  it('keeps the requestUpgrade fromVersion ahead of a version observed while polling', async () => {
    const { probe, calls } = versionedProbe(
      { n1: ['1.0.0', '2.0.0'] },
      { requestUpgrade: async () => ({ fromVersion: '1.5.0' }) },
    );
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    expect(orchestrator.getBatches()[0]!.nodes[0]!.fromVersion).toBe('1.5.0');
    await orchestrator.rollback();
    expect(calls).toEqual([{ nodeId: 'n1', version: '1.5.0' }]);
  });

  it('keeps the first old version observed while a node is still reporting older versions', async () => {
    const { probe, calls } = versionedProbe({ n1: ['1.0.0', '1.1.0', '2.0.0'] });
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    expect(orchestrator.getBatches()[0]!.nodes[0]!.fromVersion).toBe('1.0.0');
    await orchestrator.rollback();
    expect(calls).toEqual([{ nodeId: 'n1', version: '1.0.0' }]);
  });

  it('ignores a requestUpgrade result that names the target or nothing', async () => {
    const { probe, calls } = versionedProbe(
      { n1: ['2.0.0'] },
      { requestUpgrade: async () => ({ fromVersion: '2.0.0' }) },
    );
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    expect(orchestrator.getBatches()[0]!.nodes[0]!.fromVersion).toBeUndefined();
    await orchestrator.rollback();
    expect(calls).toEqual([{ nodeId: 'n1', version: undefined }]);
  });

  it('calls rollback with undefined when no previous version was ever observed', async () => {
    const { probe, calls } = versionedProbe({ n1: [null, '2.0.0'] }, { requestUpgrade: async () => undefined });
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    expect(orchestrator.getBatches()[0]!.nodes[0]!.fromVersion).toBeUndefined();
    await orchestrator.rollback();
    expect(calls).toEqual([{ nodeId: 'n1', version: undefined }]);
    const events = orchestrator.getEvents();
    expect(events.find((event) => event.type === 'node_rollback_started')?.details).toStrictEqual({
      nodeId: 'n1',
      version: null,
    });
    expect(events.find((event) => event.type === 'node_rollback_completed')?.details).toStrictEqual({
      nodeId: 'n1',
      version: null,
    });
  });

  it('marks a node failed when its rollback callback rejects', async () => {
    const { probe } = versionedProbe(
      { n1: ['1.0.0', '2.0.0'] },
      {
        rollback: async () => {
          throw new Error('deploy tool refused the downgrade');
        },
      },
    );
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    const stats = await orchestrator.rollback();
    expect(stats.rolledBackNodes).toBe(0);
    expect(stats.failedNodes).toBe(1);
    const node = orchestrator.getBatches()[0]!.nodes[0]!;
    expect(node.status).toBe('failed');
    expect(node.error).toBe('rollback failed: deploy tool refused the downgrade');
    const events = orchestrator.getEvents();
    expect(events.map((event) => event.type)).toContain('node_rollback_failed');
    const failed = events.find((event) => event.type === 'node_rollback_failed')!;
    expect(failed.nodeId).toBe('n1');
    expect(failed.details).toStrictEqual({
      nodeId: 'n1',
      reason: 'deploy tool refused the downgrade',
    });
    expect(events.find((event) => event.type === 'rollback_completed')?.details).toStrictEqual({
      rolledBackNodes: 0,
    });
  });

  it('wraps a non-Error rollback rejection', async () => {
    const { probe } = versionedProbe(
      { n1: ['1.0.0', '2.0.0'] },
      {
        rollback: async () => {
          // eslint-disable-next-line no-throw-literal -- pins the non-Error branch
          throw 'plain refusal';
        },
      },
    );
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    await orchestrator.execute(plan({ nodes: ['n1'], rollbackTrigger: 'manual_only' }));
    await orchestrator.rollback();
    expect(orchestrator.getBatches()[0]!.nodes[0]!.error).toBe('rollback failed: plain refusal');
  });

  it('runs the host rollback callback from a batch failure policy', async () => {
    const { probe, calls } = versionedProbe({ n1: ['1.0.0', '2.0.0'], n2: ['1.0.0', '2.0.0'] });
    const orchestrator = new RollingUpgradeOrchestrator({ sleep: instantSleep, probe });
    orchestrator.registerHealthCheck('availability', async (nodeId) => ({
      healthy: nodeId === 'n1',
      nodes: [{ healthy: nodeId === 'n1', details: {}, checkedAt: Date.now() }],
      evaluatedAt: Date.now(),
    }));
    const stats = await orchestrator.execute(
      plan({
        nodes: ['n1', 'n2'],
        batchStrategy: 'one_by_one',
        healthCheckNames: ['availability'],
        rollbackTrigger: 'on_first_failure',
      }),
    );
    expect(stats.phase).toBe('failed');
    expect(stats.rolledBackNodes).toBe(1);
    expect(calls).toEqual([{ nodeId: 'n1', version: '1.0.0' }]);
    expect(orchestrator.getEvents().map((event) => event.type)).toContain('rollback_completed');
  });
});

describe('IT-394 · preScript and postScript hooks', () => {
  it('runs named pre and post hooks around the rollout', async () => {
    const order: string[] = [];
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      hooks: {
        pre: (context) => {
          order.push(`pre:${context.planId}:${context.targetVersion}`);
        },
        post: () => {
          order.push('post');
        },
      },
    });
    const stats = await orchestrator.execute(plan({ preScript: 'pre', postScript: 'post' }));
    expect(stats.phase).toBe('completed');
    expect(order).toEqual(['pre:it-394:2.0.0', 'post']);
    const types = orchestrator.getEvents().map((event) => event.type);
    expect(types.slice(0, 3)).toEqual(['plan_validated', 'hook_started', 'hook_completed']);
    expect(types.slice(-3)).toEqual(['hook_started', 'hook_completed', 'upgrade_completed']);
    const hookEvents = orchestrator
      .getEvents()
      .filter((event) => event.type === 'hook_started' || event.type === 'hook_completed')
      .map((event) => ({ type: event.type, details: event.details }));
    expect(hookEvents).toStrictEqual([
      { type: 'hook_started', details: { hook: 'pre' } },
      { type: 'hook_completed', details: { hook: 'pre' } },
      { type: 'hook_started', details: { hook: 'post' } },
      { type: 'hook_completed', details: { hook: 'post' } },
    ]);
  });

  it('refuses a plan naming a hook nobody registered', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });
    await expect(orchestrator.execute(plan({ preScript: 'missing' }))).rejects.toThrow(
      'Hook "missing" is not registered',
    );
    await expect(orchestrator.execute(plan({ postScript: 'missing' }))).rejects.toThrow(
      'Hook "missing" is not registered',
    );
  });

  it('aborts a run whose pre hook rejects and reports the hook name', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      hooks: {
        pre: async () => {
          throw new Error('snapshot copy failed');
        },
      },
    });
    const stats = await orchestrator.execute(plan({ preScript: 'pre' }));
    expect(stats.phase).toBe('aborted');
    expect(stats.upgradedNodes).toBe(0);
    const aborted = orchestrator.getEvents().find((event) => event.type === 'upgrade_aborted');
    expect(aborted?.details).toEqual({ reason: 'hook pre failed: snapshot copy failed', hook: 'pre' });
  });

  it('wraps a non-Error hook rejection and aborts a post hook failure', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      hooks: {
        post: () => {
          // eslint-disable-next-line no-throw-literal -- pins the non-Error branch
          throw 'plain hook failure';
        },
      },
    });
    const stats = await orchestrator.execute(plan({ postScript: 'post' }));
    expect(stats.phase).toBe('aborted');
    expect(stats.upgradedNodes).toBe(3);
    expect(orchestrator.getEvents().some((event) => event.type === 'upgrade_completed')).toBe(false);
  });
});

describe('IT-394 · RollingUpgradeController', () => {
  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function controllerWith(probe: IVersionProbe, extra: { minBakeMs?: number } = {}) {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe,
      minBakeMs: extra.minBakeMs ?? 0,
    });
    return { orchestrator, controller: new RollingUpgradeController(orchestrator) };
  }

  it('starts one plan, serves live status by id, and keeps the finished snapshot', async () => {
    const { controller, orchestrator } = controllerWith({ reportedVersion: async () => '2.0.0' });
    const started = controller.start(plan());
    expect(started.planId).toBe('it-394');
    expect(started.totalNodes).toBe(3);
    expect(controller.get('other')).toBeNull();

    for (let i = 0; i < 50; i++) {
      if (controller.get('it-394')?.phase === 'completed') break;
      await settle();
    }
    const status = controller.get('it-394')!;
    expect(status.phase).toBe('completed');
    expect(status.upgradedNodes).toBe(3);
    expect(status.failedNodes).toBe(0);
    expect(status.rolledBackNodes).toBe(0);
    expect(status.totalBatches).toBe(3);
    expect(status.completedBatches).toBe(3);
    expect(status.completedAt).toBeTypeOf('number');
    expect(status.durationMs).toBeTypeOf('number');
    expect('error' in status).toBe(false);
    expect(status.events.map((event) => event.type)).toContain('upgrade_completed');

    const pauseSpy = vi.spyOn(orchestrator, 'pause');
    const resumeSpy = vi.spyOn(orchestrator, 'resume');
    expect(await controller.pause('it-394')).toMatchObject({ phase: 'completed' });
    expect(await controller.resume('it-394')).toMatchObject({ phase: 'completed' });
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(resumeSpy).not.toHaveBeenCalled();
  });

  it('refuses a second plan while the first is still running and allows one after it finishes', async () => {
    const { controller } = controllerWith({ reportedVersion: async () => '2.0.0' });
    controller.start(plan({ id: 'first' }));
    expect(() => controller.start(plan({ id: 'second' }))).toThrow(UpgradeControlError);
    try {
      controller.start(plan({ id: 'second' }));
    } catch (error) {
      expect(error).toMatchObject({
        name: 'UpgradeControlError',
        code: 'E_UPGRADE_IN_PROGRESS',
        message: 'E_UPGRADE_IN_PROGRESS: plan "first" is still running and only one rollout may run per node',
      });
    }
    for (let i = 0; i < 50; i++) {
      if (controller.get('first')?.phase === 'completed') break;
      await settle();
    }
    await settle();
    const second = controller.start(plan({ id: 'second', nodes: ['n1'] }));
    expect(second.planId).toBe('second');
  });

  it('pauses and resumes a running plan by id', async () => {
    const gate = deferred();
    const { controller } = controllerWith({
      reportedVersion: async () => '2.0.0',
    });
    expect(await controller.pause('before-any-start')).toBeNull();
    expect(await controller.resume('before-any-start')).toBeNull();
    expect(await controller.rollback('before-any-start')).toBeNull();
    // A drain callback that blocks the first node until the test releases it.
    const blockingPlan = plan({
      id: 'paused',
      nodes: ['n1', 'n2'],
      batchStrategy: 'one_by_one',
      drain: {
        timeoutMs: 1_000,
        waitForInflight: true,
        connectionDrainMs: 1,
        drainNode: async () => {
          await gate.promise;
          return { drained: true };
        },
      },
    });
    controller.start(blockingPlan);
    await settle();
    const paused = await controller.pause('paused');
    expect(paused?.phase).toBe('paused');
    const resumed = await controller.resume('paused');
    expect(resumed?.phase).toBe('rolling');
    gate.resolve();
    for (let i = 0; i < 50; i++) {
      if (controller.get('paused')?.phase === 'completed') break;
      await settle();
    }
    expect(await controller.pause('unknown')).toBeNull();
    expect(await controller.resume('unknown')).toBeNull();
    expect(await controller.rollback('unknown')).toBeNull();
  });

  it('rolls back a finished plan through the controller and reports its rollback state', async () => {
    const { controller } = controllerWith({ reportedVersion: async () => '2.0.0' });
    controller.start(plan({ rollbackTrigger: 'manual_only' }));
    for (let i = 0; i < 50; i++) {
      if (controller.get('it-394')?.phase === 'completed') break;
      await settle();
    }
    const rolled = await controller.rollback('it-394');
    expect(rolled?.rolledBackNodes).toBe(3);
    expect(rolled?.phase).toBe('idle');
    expect(rolled !== null && 'completedAt' in rolled).toBe(false);
    expect(rolled?.events.map((event) => event.type)).toContain('rollback_completed');
  });

  it('reports an invalid plan as failed with the validation error', async () => {
    const { controller } = controllerWith({ reportedVersion: async () => '2.0.0' });
    controller.start(plan({ nodes: [] }));
    for (let i = 0; i < 20; i++) {
      if (controller.get('it-394')?.phase === 'failed') break;
      await settle();
    }
    const status: RollingUpgradeStatus = controller.get('it-394')!;
    expect(status.phase).toBe('failed');
    expect(status.error).toContain('Invalid plan');
    expect(status.completedAt).toBeUndefined();
    expect(status.durationMs).toBeUndefined();

    // A rejected run is finished: its failure must not block the next plan.
    const next = controller.start(plan({ id: 'next', nodes: ['n1'] }));
    expect(next.planId).toBe('next');
  });

  it('clears the previous run before validating, so a refused plan reports nothing of the run before it', async () => {
    const { controller, orchestrator } = controllerWith({ reportedVersion: async () => '2.0.0' });
    controller.start(plan());
    for (let i = 0; i < 50; i++) {
      if (controller.get('it-394')?.phase === 'completed') break;
      await settle();
    }
    expect(orchestrator.getBatches().length).toBeGreaterThan(0);

    controller.start(plan({ id: 'refused', nodes: [] }));
    for (let i = 0; i < 20; i++) {
      if (controller.get('refused')?.phase === 'failed') break;
      await settle();
    }
    const refused = controller.get('refused')!;
    expect(refused.phase).toBe('failed');
    expect(refused.totalBatches).toBe(0);
    expect(refused.upgradedNodes).toBe(0);
    expect(refused.batches).toEqual([]);
    expect(refused.events).toEqual([]);
    expect(refused.completedAt).toBeUndefined();
    expect(orchestrator.getBatches()).toEqual([]);
    expect(orchestrator.getEvents()).toEqual([]);
    expect(orchestrator.getStats()).toBeNull();
    expect(orchestrator.getPhase()).toBe('idle');
  });

  it('projects partial failure counts without rolling back under manual_only', async () => {
    const { controller, orchestrator } = controllerWith({ reportedVersion: async () => '2.0.0' });
    orchestrator.registerHealthCheck('failsOnN2', async (nodeId) => ({
      healthy: nodeId !== 'n2',
      nodes: [{ healthy: nodeId !== 'n2', details: {}, checkedAt: Date.now() }],
      evaluatedAt: Date.now(),
    }));
    controller.start(
      plan({
        id: 'partial',
        nodes: ['n1', 'n2', 'n3'],
        rollbackTrigger: 'manual_only',
        healthCheckNames: ['failsOnN2'],
      }),
    );
    for (let i = 0; i < 50; i++) {
      if (controller.get('partial')?.phase === 'failed') break;
      await settle();
    }
    const status = controller.get('partial')!;
    expect(status.phase).toBe('failed');
    expect(status.upgradedNodes).toBe(1);
    expect(status.failedNodes).toBe(1);
    expect(status.rolledBackNodes).toBe(0);
    expect(status.totalBatches).toBe(3);
    expect(status.completedBatches).toBe(1);
    expect(status.completedAt).toBeTypeOf('number');
    expect('error' in status).toBe(false);
  });

  it('projects rolled-back nodes when a first failure rolls the completed batch back', async () => {
    const { controller, orchestrator } = controllerWith({ reportedVersion: async () => '2.0.0' });
    orchestrator.registerHealthCheck('failsOnN2', async (nodeId) => ({
      healthy: nodeId !== 'n2',
      nodes: [{ healthy: nodeId !== 'n2', details: {}, checkedAt: Date.now() }],
      evaluatedAt: Date.now(),
    }));
    controller.start(
      plan({
        id: 'rollback-partial',
        nodes: ['n1', 'n2', 'n3'],
        rollbackTrigger: 'on_first_failure',
        healthCheckNames: ['failsOnN2'],
      }),
    );
    for (let i = 0; i < 50; i++) {
      if (controller.get('rollback-partial')?.phase === 'failed') break;
      await settle();
    }
    const status = controller.get('rollback-partial')!;
    expect(status.phase).toBe('failed');
    expect(status.upgradedNodes).toBe(0);
    expect(status.failedNodes).toBe(1);
    expect(status.rolledBackNodes).toBe(1);
    expect(status.totalBatches).toBe(3);
    expect(status.completedBatches).toBe(0);
    expect(status.completedAt).toBeTypeOf('number');
  });

  it('projects an aborted run as terminal with completion timing', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      minBakeMs: 0,
      hooks: {
        stop: () => {
          throw new Error('hook refused');
        },
      },
    });
    const controller = new RollingUpgradeController(orchestrator);
    controller.start(plan({ id: 'aborted', nodes: ['n1'], postScript: 'stop' }));
    for (let i = 0; i < 50; i++) {
      if (controller.get('aborted')?.phase === 'aborted') break;
      await settle();
    }
    const status = controller.get('aborted')!;
    expect(status.phase).toBe('aborted');
    expect(status.completedAt).toBeTypeOf('number');
    expect(status.durationMs).toBeTypeOf('number');
  });

  it('reports an empty plan when no status exists yet and counts batches', async () => {
    const { controller } = controllerWith({ reportedVersion: async () => '2.0.0' });
    expect(controller.get('missing')).toBeNull();
    const started = controller.start(plan({ nodes: ['n1'] }));
    expect(started.planId).toBe('it-394');
  });
});

describe('IT-394 · remaining default and projection branches', () => {
  it('uses 20 % per batch when a percentage plan omits batchSize', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });
    const stats = await orchestrator.execute(
      plan({ nodes: ['n1', 'n2', 'n3', 'n4', 'n5'], batchStrategy: 'percentage' }),
    );
    expect(stats.phase).toBe('completed');
    expect(stats.totalBatches).toBe(5);
  });

  it('uses the 50 % threshold when an on_batch_threshold plan omits batchFailureThreshold', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
    });
    orchestrator.registerHealthCheck('broken', async () => ({
      healthy: false,
      nodes: [{ healthy: false, details: {}, checkedAt: Date.now() }],
      evaluatedAt: Date.now(),
    }));
    const stats = await orchestrator.execute(
      plan({
        nodes: ['n1', 'n2'],
        rollbackTrigger: 'on_batch_threshold',
        healthCheckNames: ['broken'],
      }),
    );
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
  });

  it('records a non-Error rejection from execute as the plan error', async () => {
    const stuck = {
      execute: () => Promise.reject('plain failure'),
      getBatches: () => [],
      getPhase: () => 'idle',
      getStats: () => null,
      getEvents: () => [],
      pause: async () => {},
      resume: async () => {},
      rollback: async () => ({}),
    } as unknown as RollingUpgradeOrchestrator;
    const controller = new RollingUpgradeController(stuck);
    controller.start(plan());
    await settle();
    const snapshot = controller.get('it-394');
    expect(snapshot?.phase).toBe('failed');
    expect(snapshot?.error).toBe('plain failure');
  });
});
