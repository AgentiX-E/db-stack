/**
 * IT-383 — event stream, phase transitions, error contracts and boundary
 * edges of the rolling upgrade orchestrator.
 *
 * The first targeted mutation run of `RollingUpgradeOrchestrator` left 97
 * survivors: unasserted event types and detail objects, phase values visible
 * only while an event is emitted, node statuses observed mid-flight, error
 * messages, threshold and duration edges, and a few guards no reachable run
 * could enter. The dead guards are gone from the implementation; the cases
 * below pin every remaining decision through the public surface (or, for
 * two private helpers with no reachable bad state, through a direct call).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { RollingUpgradeOrchestrator } from '../impl/RollingUpgradeOrchestrator.js';
import type { MonotonicClock } from '../../core/index.js';
import type {
  BatchHealth,
  IVersionProbe,
  NodeUpgradeState,
  RollingUpgradePlan,
  UpgradeBatch,
} from '../interfaces/types.js';

const instantSleep = async (): Promise<void> => {};

const settledProbe = (version = '2.0.0'): IVersionProbe => ({
  reportedVersion: async () => version,
});

function makePlan(overrides: Partial<RollingUpgradePlan> = {}): RollingUpgradePlan {
  return {
    id: 'it383',
    name: 'IT-383 plan',
    targetVersion: '2.0.0',
    nodes: ['a'],
    batchStrategy: 'fixed_size',
    batchSize: 1,
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: [],
    drain: { timeoutMs: 1000, waitForInflight: false, connectionDrainMs: 0 },
    ...overrides,
  };
}

function healthy(): Promise<BatchHealth> {
  return Promise.resolve({ healthy: true, nodes: [], evaluatedAt: 1 });
}

function unhealthy(): Promise<BatchHealth> {
  return Promise.resolve({ healthy: false, nodes: [], evaluatedAt: 1 });
}

interface CapturedEmit {
  type: string;
  details: Record<string, unknown>;
  batchIndex: number | undefined;
  nodeId: string | undefined;
  phase: string;
  pendingStates?: string[];
}

/**
 * Record every `_emit` call with the phase and event arguments the public
 * event array does not keep. `_emit` is the one seam all lifecycle events pass
 * through, so wrapping it observes the order and the exact payload once rather
 * than once per event name.
 */
function captureEmits(engine: RollingUpgradeOrchestrator): CapturedEmit[] {
  const out: CapturedEmit[] = [];
  const original = Reflect.get(engine, '_emit') as (
    type: string,
    details: Record<string, unknown>,
    batchIndex?: number,
    nodeId?: string,
  ) => void;
  Reflect.set(
    engine,
    '_emit',
    function (
      this: unknown,
      type: string,
      details: Record<string, unknown>,
      batchIndex?: number,
      nodeId?: string,
    ): void {
      const record: CapturedEmit = {
        type,
        details,
        batchIndex,
        nodeId,
        phase: engine.getPhase(),
      };
      if (type === 'plan_validated') {
        record.pendingStates = engine.getBatches().flatMap((batch) => batch.nodes.map((node) => node.status));
      }
      out.push(record);
      original.call(engine, type, details, batchIndex, nodeId);
    },
  );
  return out;
}

function confirmed(nodeId: string, phase: string): CapturedEmit {
  return {
    type: 'node_version_confirmed',
    details: { nodeId, version: '2.0.0', polls: 1 },
    batchIndex: undefined,
    nodeId,
    phase,
  };
}

function validated(
  totalNodes: number,
  totalBatches: number,
  hasCanary: boolean,
  pendingStates: string[],
): CapturedEmit {
  return {
    type: 'plan_validated',
    details: { totalNodes, totalBatches, hasCanary },
    batchIndex: undefined,
    nodeId: undefined,
    phase: 'validating',
    pendingStates,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('IT-383: sleep default, stats copies and pause/resume', () => {
  it('defaults to a real timer and holds the node in draining until it fires', async () => {
    vi.useFakeTimers();
    const engine = new RollingUpgradeOrchestrator({ minBakeMs: 0, probe: settledProbe() });
    const running = engine.execute(
      makePlan({ drain: { timeoutMs: 1000, waitForInflight: true, connectionDrainMs: 50 } }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('draining');
    await vi.advanceTimersByTimeAsync(50);
    const stats = await running;
    expect(stats.phase).toBe('completed');
    expect(stats.upgradedNodes).toBe(1);
  });

  it('returns events as copies and starts every run with a fresh event log', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const first = await engine.execute(makePlan({ nodes: ['a', 'b'], batchSize: 2 }));
    expect(first.events).toHaveLength(7);
    const copy = engine.getStats()!;
    expect(copy.events).toHaveLength(7);
    copy.events.push({ ...copy.events[0]! });
    expect(engine.getStats()!.events).toHaveLength(7);

    const second = await engine.execute(makePlan({ nodes: ['c'] }));
    expect(second.events).toHaveLength(6);
    expect(engine.getEvents().map((event) => event.type)).toEqual([
      'plan_validated',
      'batch_started',
      'node_version_confirmed',
      'batch_health_checked',
      'batch_promoted',
      'upgrade_completed',
    ]);
  });

  it('emits pause and resume with the restored phase and clears the pause flag', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const emits = captureEmits(engine);
    await engine.execute(makePlan());
    await engine.pause();
    await engine.resume();
    expect(emits.slice(-2)).toEqual([
      {
        type: 'paused',
        details: { phase: 'paused' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'paused',
      },
      {
        type: 'resumed',
        details: { phase: 'completed' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'completed',
      },
    ]);
    expect(Reflect.get(engine, 'paused')).toBe(false);
    expect(engine.getPhase()).toBe('completed');
  });
});

describe('IT-383: rolling lifecycle events', () => {
  it('emits the full lifecycle of a fixed-size rollout with exact phases and snapshots', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(makePlan({ nodes: ['a', 'b'], batchSize: 1 }));

    expect(emits).toEqual([
      validated(2, 2, false, ['pending', 'pending']),
      {
        type: 'batch_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('a', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 1, healthy: true },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_promoted',
        details: { batchIndex: 1 },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_started',
        details: { batchIndex: 2, nodes: ['b'] },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('b', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 2, healthy: true },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_promoted',
        details: { batchIndex: 2 },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'upgrade_completed',
        details: { totalBatches: 2, upgradedNodes: 2 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'completing',
      },
    ]);
    expect(stats).toMatchObject({
      planId: 'it383',
      totalNodes: 2,
      upgradedNodes: 2,
      failedNodes: 0,
      rolledBackNodes: 0,
      totalBatches: 2,
      completedBatches: 2,
      phase: 'completed',
    });
    expect(engine.getPhase()).toBe('completed');
    const batches = engine.getBatches();
    expect(
      batches.map((batch) => ({
        index: batch.index,
        isCanary: batch.isCanary,
        status: batch.status,
        nodeIds: batch.nodes.map((node) => node.nodeId),
        statuses: batch.nodes.map((node) => node.status),
      })),
    ).toEqual([
      { index: 1, isCanary: false, status: 'completed', nodeIds: ['a'], statuses: ['completed'] },
      { index: 2, isCanary: false, status: 'completed', nodeIds: ['b'], statuses: ['completed'] },
    ]);
  });

  it('runs a canary first and records the node state observed at each step', async () => {
    const probeStatuses: Array<{ nodeId: string; status: string }> = [];
    const healthObservations: Array<{
      nodeId: string;
      batchStatus: string;
      nodeStatus: string;
      phase: string;
    }> = [];
    const probe: IVersionProbe = {
      reportedVersion: async (nodeId) => {
        const batch = engine.getBatches().find((candidate) => candidate.nodes.some((node) => node.nodeId === nodeId))!;
        const node = batch.nodes.find((candidate) => candidate.nodeId === nodeId)!;
        probeStatuses.push({ nodeId, status: node.status });
        return '2.0.0';
      },
    };
    const engine = new RollingUpgradeOrchestrator({ minBakeMs: 0, sleep: instantSleep, probe });
    engine.registerHealthCheck('state', async (nodeId) => {
      const batch = engine.getBatches().find((candidate) => candidate.nodes.some((node) => node.nodeId === nodeId))!;
      const node = batch.nodes.find((candidate) => candidate.nodeId === nodeId)!;
      healthObservations.push({
        nodeId,
        batchStatus: batch.status,
        nodeStatus: node.status,
        phase: engine.getPhase(),
      });
      return healthy();
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a', 'b'],
        batchSize: 1,
        healthCheckNames: ['state'],
        canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: [] },
      }),
    );

    expect(probeStatuses).toEqual([
      { nodeId: 'a', status: 'upgrading' },
      { nodeId: 'b', status: 'upgrading' },
    ]);
    expect(healthObservations).toEqual([
      { nodeId: 'a', batchStatus: 'running', nodeStatus: 'health_check', phase: 'canary' },
      {
        nodeId: 'b',
        batchStatus: 'running',
        nodeStatus: 'health_check',
        phase: 'health_checking',
      },
    ]);
    expect(emits).toEqual([
      validated(2, 2, true, ['pending', 'pending']),
      {
        type: 'canary_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      confirmed('a', 'canary'),
      {
        type: 'canary_health_checked',
        details: { batchIndex: 1, healthy: true },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'canary_promoted',
        details: { batchIndex: 1 },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'batch_started',
        details: { batchIndex: 2, nodes: ['b'] },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('b', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 2, healthy: true },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_promoted',
        details: { batchIndex: 2 },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'upgrade_completed',
        details: { totalBatches: 2, upgradedNodes: 2 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'completing',
      },
    ]);
    expect(stats.phase).toBe('completed');
    expect(stats.totalBatches).toBe(2);
    expect(stats.upgradedNodes).toBe(2);
    const batches = engine.getBatches();
    expect(batches[0]!.isCanary).toBe(true);
    expect(batches[0]!.status).toBe('completed');
    expect(batches[0]!.nodes.every((node) => node.status === 'completed')).toBe(true);
  });

  it('fails the canary with its error message and rolls the plan back under on_first_failure', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    engine.registerHealthCheck('bad', unhealthy);
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a', 'b'],
        batchSize: 1,
        healthCheckNames: ['bad'],
        canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: [] },
      }),
    );

    expect(emits).toEqual([
      validated(2, 2, true, ['pending', 'pending']),
      {
        type: 'canary_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      confirmed('a', 'canary'),
      {
        type: 'canary_health_checked',
        details: { batchIndex: 1, healthy: false },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'canary_failed',
        details: { batchIndex: 1 },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'batch_failed',
        details: { batchIndex: 1, reason: 'Canary health check failed' },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'rollback_triggered',
        details: { reason: 'canary' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackBatches: 0 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
    expect(stats.rolledBackNodes).toBe(0);
    expect(stats.completedBatches).toBe(0);
    expect(stats.totalBatches).toBe(2);
    const batches = engine.getBatches();
    expect(batches[0]!.status).toBe('failed');
    expect(batches[0]!.nodes[0]!.status).toBe('failed');
    expect(batches[0]!.nodes[0]!.error).toBe('Canary health check failed');
    expect(batches[1]!.status).toBe('pending');
  });

  it('uses the Canary failed reason when the canary throws a non-Error interruption', async () => {
    const thrown: unknown = { reason: 'not an Error' };
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: async () => {
        throw thrown;
      },
      probe: settledProbe(),
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a', 'b'],
        batchSize: 1,
        canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: [] },
        drain: { timeoutMs: 1000, waitForInflight: true, connectionDrainMs: 10 },
      }),
    );

    expect(emits).toEqual([
      validated(2, 2, true, ['pending', 'pending']),
      {
        type: 'canary_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'batch_failed',
        details: { batchIndex: 1, reason: 'Canary failed' },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'rollback_triggered',
        details: { reason: 'canary' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackBatches: 0 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
    expect(engine.getBatches()[0]!.nodes[0]!.error).toBe('Canary failed');
  });

  it('leaves a manual_only failure unrolled and reports its exact batch verdict', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    engine.registerHealthCheck('bad', unhealthy);
    const emits = captureEmits(engine);
    const stats = await engine.execute(makePlan({ rollbackTrigger: 'manual_only', healthCheckNames: ['bad'] }));

    expect(emits).toEqual([
      validated(1, 1, false, ['pending']),
      {
        type: 'batch_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('a', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 1, healthy: false },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_failed',
        details: { batchIndex: 1, reason: 'Batch health check failed' },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
    ]);
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
    expect(stats.upgradedNodes).toBe(0);
    expect(stats.completedBatches).toBe(0);
    expect(stats.totalBatches).toBe(1);
    expect(engine.getBatches()[0]!.status).toBe('failed');
    expect(engine.getBatches()[0]!.nodes[0]!.error).toBe('Batch health check failed');

    const rolled = await engine.rollback();
    expect(rolled.phase).toBe('idle');
    expect(rolled.rolledBackNodes).toBe(0);
    expect(rolled.failedNodes).toBe(1);
    expect(engine.getBatches()[0]!.status).toBe('failed');
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('failed');
    expect(emits.slice(-2)).toEqual([
      {
        type: 'rollback_triggered',
        details: { reason: 'manual' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'failed',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackNodes: 0 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
  });
});

describe('IT-383: drain timeout and error contracts', () => {
  it('propagates a canary drain timeout as DrainTimeoutError and leaves the node draining', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const emits = captureEmits(engine);
    let caught: unknown;
    try {
      await engine.execute(
        makePlan({
          nodes: ['a', 'b'],
          batchSize: 1,
          canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: [] },
          drain: { timeoutMs: 10, waitForInflight: true, connectionDrainMs: 50 },
        }),
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error & { nodeId?: string };
    expect(error.name).toBe('DrainTimeoutError');
    expect(error.nodeId).toBe('a');
    expect(error.message).toBe(
      'drain for a took 50ms, exceeding the 10ms budget, and no forceStop callback was provided',
    );
    expect(emits).toEqual([
      validated(2, 2, true, ['pending', 'pending']),
      {
        type: 'canary_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'canary',
      },
      {
        type: 'drain_timeout',
        details: { nodeId: 'a', connectionDrainMs: 50, timeoutMs: 10, hasForceStop: false },
        batchIndex: undefined,
        nodeId: 'a',
        phase: 'canary',
      },
      {
        type: 'upgrade_aborted',
        details: { reason: 'drain timeout without forceStop', nodeId: 'a' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'aborted',
      },
    ]);
    expect(engine.getPhase()).toBe('aborted');
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('draining');
  });

  it('records a forceStop port on drain timeout and continues the upgrade', async () => {
    const forced: string[] = [];
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a'],
        drain: {
          timeoutMs: 10,
          waitForInflight: true,
          connectionDrainMs: 50,
          forceStop: async (nodeId) => {
            forced.push(nodeId);
          },
        },
      }),
    );

    expect(forced).toEqual(['a']);
    expect(emits).toEqual([
      validated(1, 1, false, ['pending']),
      {
        type: 'batch_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      {
        type: 'drain_timeout',
        details: { nodeId: 'a', connectionDrainMs: 50, timeoutMs: 10, hasForceStop: true },
        batchIndex: undefined,
        nodeId: 'a',
        phase: 'rolling',
      },
      {
        type: 'force_stop_applied',
        details: { nodeId: 'a' },
        batchIndex: undefined,
        nodeId: 'a',
        phase: 'rolling',
      },
      confirmed('a', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 1, healthy: true },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_promoted',
        details: { batchIndex: 1 },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'upgrade_completed',
        details: { totalBatches: 1, upgradedNodes: 1 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'completing',
      },
    ]);
    expect(stats.phase).toBe('completed');
    expect(stats.upgradedNodes).toBe(1);
  });

  it('treats a drain window equal to its timeout as in budget', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a'],
        drain: { timeoutMs: 25, waitForInflight: true, connectionDrainMs: 25 },
      }),
    );

    expect(stats.phase).toBe('completed');
    expect(emits.map((event) => event.type)).toEqual([
      'plan_validated',
      'batch_started',
      'node_version_confirmed',
      'batch_health_checked',
      'batch_promoted',
      'upgrade_completed',
    ]);
  });

  it('fails the batch when the probe rejects the upgrade request with the exact message', async () => {
    const requests: Array<{ nodeId: string; version: string }> = [];
    const probe: IVersionProbe = {
      requestUpgrade: async (nodeId, version) => {
        requests.push({ nodeId, version });
        throw new Error('restart refused');
      },
      reportedVersion: async () => '2.0.0',
    };
    const engine = new RollingUpgradeOrchestrator({ minBakeMs: 0, sleep: instantSleep, probe });
    const emits = captureEmits(engine);
    const stats = await engine.execute(makePlan({ nodes: ['a'] }));
    const reason = 'could not request upgrade to 2.0.0: restart refused';

    expect(requests).toEqual([{ nodeId: 'a', version: '2.0.0' }]);
    expect(emits).toEqual([
      validated(1, 1, false, ['pending']),
      {
        type: 'batch_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      {
        type: 'batch_failed',
        details: { batchIndex: 1, reason },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      {
        type: 'rollback_triggered',
        details: { reason: 'upgrade' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackBatches: 0 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
    expect(stats.upgradedNodes).toBe(0);
    expect(engine.getBatches()[0]!.status).toBe('failed');
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('failed');
    expect(engine.getBatches()[0]!.nodes[0]!.error).toBe(reason);
  });

  it('does not roll back an upgrade failure under the batch-threshold policy', async () => {
    const probe: IVersionProbe = {
      requestUpgrade: async () => {
        throw new Error('restart refused');
      },
      reportedVersion: async () => '2.0.0',
    };
    const engine = new RollingUpgradeOrchestrator({ minBakeMs: 0, sleep: instantSleep, probe });
    const emits = captureEmits(engine);
    const stats = await engine.execute(makePlan({ rollbackTrigger: 'on_batch_threshold' }));

    expect(emits.map((event) => event.type)).toEqual(['plan_validated', 'batch_started', 'batch_failed']);
    expect(emits[2]).toEqual({
      type: 'batch_failed',
      details: { batchIndex: 1, reason: 'could not request upgrade to 2.0.0: restart refused' },
      batchIndex: 1,
      nodeId: undefined,
      phase: 'rolling',
    });
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
  });

  it('reports a version wait timeout with the last reported version and no probe error', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: { reportedVersion: async () => '1.0.0' },
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a'],
        rollbackTrigger: 'manual_only',
        upgradeTimeoutMs: 20,
        upgradePollIntervalMs: 10,
      }),
    );
    const expected = 'node did not report version 2.0.0 within 20 ms (2 polls): it reports 1.0.0';

    expect(emits.map((event) => event.type)).toEqual(['plan_validated', 'batch_started', 'batch_failed']);
    expect(emits[2]).toEqual({
      type: 'batch_failed',
      details: { batchIndex: 1, reason: expected },
      batchIndex: 1,
      nodeId: undefined,
      phase: 'rolling',
    });
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('failed');
    expect(engine.getBatches()[0]!.nodes[0]!.error).toBe(expected);
  });

  it('reports a version wait timeout with the probe error when the probe throws', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: {
        reportedVersion: async () => {
          throw new Error('connection lost');
        },
      },
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a'],
        rollbackTrigger: 'manual_only',
        upgradeTimeoutMs: 20,
        upgradePollIntervalMs: 10,
      }),
    );
    const expected = 'node did not report version 2.0.0 within 20 ms (2 polls): no version reported — connection lost';

    expect(emits[2]).toEqual({
      type: 'batch_failed',
      details: { batchIndex: 1, reason: expected },
      batchIndex: 1,
      nodeId: undefined,
      phase: 'rolling',
    });
    expect(stats.phase).toBe('failed');
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('failed');
    expect(engine.getBatches()[0]!.nodes[0]!.error).toBe(expected);
  });

  it('names the version-wait error UpgradeNotVerified', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: { reportedVersion: async () => '1.0.0' },
    });
    Reflect.set(engine, 'plan', makePlan({ nodes: ['a'], upgradeTimeoutMs: 10, upgradePollIntervalMs: 10 }));
    const node: NodeUpgradeState = { nodeId: 'a', status: 'upgrading' };
    const awaitVersion = Reflect.get(engine, '_awaitReportedVersion') as (state: NodeUpgradeState) => Promise<void>;
    let caught: unknown;
    try {
      await awaitVersion.call(engine, node);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error & { nodeId?: string };
    expect(error.name).toBe('UpgradeNotVerified');
    expect(error.nodeId).toBe('a');
    expect(error.message).toBe('node did not report version 2.0.0 within 10 ms (1 polls): it reports 1.0.0');
    expect(node.status).toBe('failed');
    expect(node.error).toBe(error.message);
  });
});

describe('IT-383: batch thresholds, duration budget and plan shapes', () => {
  it('rolls back when the failure ratio equals the batch threshold', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    engine.registerHealthCheck('byNode', async (nodeId) => ({
      healthy: nodeId !== 'a',
      nodes: [],
      evaluatedAt: 1,
    }));
    const emits = captureEmits(engine);
    const reason = 'Batch failure threshold 50% reached';
    const stats = await engine.execute(
      makePlan({
        nodes: ['a', 'b'],
        batchSize: 2,
        rollbackTrigger: 'on_batch_threshold',
        batchFailureThreshold: 0.5,
        healthCheckNames: ['byNode'],
      }),
    );

    expect(emits).toEqual([
      validated(2, 1, false, ['pending', 'pending']),
      {
        type: 'batch_started',
        details: { batchIndex: 1, nodes: ['a', 'b'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('a', 'rolling'),
      confirmed('b', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 1, healthy: false },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_failed',
        details: { batchIndex: 1, reason },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'rollback_triggered',
        details: { reason: 'batch_threshold' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackBatches: 0 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(2);
    expect(stats.completedBatches).toBe(0);
    expect(stats.totalBatches).toBe(1);
    const batch = engine.getBatches()[0]!;
    expect(batch.status).toBe('failed');
    expect(batch.nodes.map((node) => node.status)).toEqual(['failed', 'failed']);
    expect(batch.nodes.every((node) => node.error === reason)).toBe(true);
  });

  it('tolerates a partial failure below a 75 % threshold and rolls back mixed batches', async () => {
    const failedNodes = new Set(['a', 'c', 'd']);
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    engine.registerHealthCheck('byNode', async (nodeId) => ({
      healthy: !failedNodes.has(nodeId),
      nodes: [],
      evaluatedAt: 1,
    }));
    const emits = captureEmits(engine);
    const stats = await engine.execute(
      makePlan({
        nodes: ['a', 'b', 'c', 'd'],
        batchSize: 2,
        rollbackTrigger: 'on_batch_threshold',
        batchFailureThreshold: 0.75,
        healthCheckNames: ['byNode'],
      }),
    );

    expect(emits).toEqual([
      validated(4, 2, false, ['pending', 'pending', 'pending', 'pending']),
      {
        type: 'batch_started',
        details: { batchIndex: 1, nodes: ['a', 'b'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('a', 'rolling'),
      confirmed('b', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 1, healthy: false },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_promoted',
        details: { batchIndex: 1 },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_started',
        details: { batchIndex: 2, nodes: ['c', 'd'] },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('c', 'rolling'),
      confirmed('d', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 2, healthy: false },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_failed',
        details: { batchIndex: 2, reason: 'Batch failure threshold 75% reached' },
        batchIndex: 2,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'rollback_triggered',
        details: { reason: 'batch_threshold' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackBatches: 1 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(stats.phase).toBe('failed');
    expect(stats.totalNodes).toBe(4);
    expect(stats.upgradedNodes).toBe(0);
    expect(stats.failedNodes).toBe(3);
    expect(stats.rolledBackNodes).toBe(1);
    expect(stats.totalBatches).toBe(2);
    expect(stats.completedBatches).toBe(0);
    const batches = engine.getBatches();
    expect(batches[0]!.status).toBe('rolled_back');
    expect(batches[0]!.nodes.map((node) => ({ nodeId: node.nodeId, status: node.status }))).toEqual([
      { nodeId: 'a', status: 'failed' },
      { nodeId: 'b', status: 'rolled_back' },
    ]);
    expect(batches[1]!.status).toBe('failed');
    expect(batches[1]!.nodes.map((node) => node.status)).toEqual(['failed', 'failed']);
  });

  it('aborts when the elapsed duration exceeds the plan budget', async () => {
    let calls = 0;
    const clock: MonotonicClock = { now: () => (calls++ < 2 ? 1000 : 1300) };
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
      clock,
    });
    const emits = captureEmits(engine);
    const stats = await engine.execute(makePlan({ nodes: ['a'], maxDurationMs: 100 }));

    expect(emits).toEqual([
      validated(1, 1, false, ['pending']),
      {
        type: 'upgrade_aborted',
        details: { reason: 'Maximum duration exceeded' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling',
      },
    ]);
    expect(stats.phase).toBe('aborted');
    expect(engine.getPhase()).toBe('aborted');
    expect(engine.getBatches()[0]!.status).toBe('pending');
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('pending');
  });

  it('treats elapsed time exactly equal to the budget as still within it', async () => {
    let calls = 0;
    const clock: MonotonicClock = { now: () => (calls++ < 2 ? 1000 : 1100) };
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
      clock,
    });
    const stats = await engine.execute(makePlan({ nodes: ['a', 'b'], batchSize: 1, maxDurationMs: 100 }));

    expect(stats.phase).toBe('completed');
    expect(stats.upgradedNodes).toBe(2);
    expect(engine.getEvents().some((event) => event.type === 'upgrade_aborted')).toBe(false);
  });

  it('keeps a single full-canary all-at-once batch without appending an empty batch', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const stats = await engine.execute(
      makePlan({
        nodes: ['a', 'b'],
        batchStrategy: 'all_at_once',
        canary: { fraction: 1, bakeTimeMs: 0, requiredChecks: [], maxCanaryNodes: 2 },
      }),
    );

    const batches = engine.getBatches();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual({
      index: 1,
      isCanary: true,
      status: 'completed',
      nodes: [
        expect.objectContaining({ nodeId: 'a', status: 'completed' }),
        expect.objectContaining({ nodeId: 'b', status: 'completed' }),
      ],
    });
    expect(stats.totalBatches).toBe(1);
    expect(stats.upgradedNodes).toBe(2);
    expect(stats.phase).toBe('completed');
  });

  it('uses the 20 % fallback when a percentage plan sets batchSize to zero', async () => {
    const nodes = Array.from({ length: 10 }, (_, index) => `n${index + 1}`);
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    const stats = await engine.execute(makePlan({ nodes, batchStrategy: 'percentage', batchSize: 0 }));

    expect(stats.phase).toBe('completed');
    expect(engine.getBatches().map((batch) => batch.nodes.length)).toEqual([2, 2, 2, 1, 1, 1, 1]);
  });
});

describe('IT-383: rollback of in-flight nodes and health aggregation', () => {
  it('rolls back a node still in its drain wait and records the manual rollback events', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enteredSleep!: () => void;
    const sleeping = new Promise<void>((resolve) => {
      enteredSleep = resolve;
    });
    let held = false;
    const sleep = (): Promise<void> => {
      if (!held) {
        held = true;
        enteredSleep();
        return gate;
      }
      return Promise.resolve();
    };
    const engine = new RollingUpgradeOrchestrator({ minBakeMs: 0, sleep, probe: settledProbe() });
    const emits = captureEmits(engine);
    const running = engine.execute(
      makePlan({
        nodes: ['a'],
        drain: { timeoutMs: 1000, waitForInflight: true, connectionDrainMs: 10 },
      }),
    );
    await sleeping;
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('draining');

    const stats = await engine.rollback();
    expect(stats.phase).toBe('idle');
    expect(stats.rolledBackNodes).toBe(1);
    expect(stats.failedNodes).toBe(0);
    expect(stats.upgradedNodes).toBe(0);
    expect(stats.completedBatches).toBe(0);
    expect(engine.getPhase()).toBe('idle');
    expect(emits.slice(-2)).toEqual([
      {
        type: 'rollback_triggered',
        details: { reason: 'manual' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackNodes: 1 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    const batches = engine.getBatches();
    expect(batches[0]!.status).toBe('rolled_back');
    expect(batches[0]!.nodes[0]!.status).toBe('rolled_back');
    expect(batches[0]!.nodes[0]!.completedAt).toBeTypeOf('number');

    release();
    await running;
  });

  it('rolls back a node waiting for its reported version', async () => {
    let releaseProbe!: (value: string) => void;
    const probeReply = new Promise<string>((resolve) => {
      releaseProbe = resolve;
    });
    let enteredProbe!: () => void;
    const probing = new Promise<void>((resolve) => {
      enteredProbe = resolve;
    });
    const observedStatuses: string[] = [];
    const holder: { engine?: RollingUpgradeOrchestrator } = {};
    const probe: IVersionProbe = {
      reportedVersion: async () => {
        observedStatuses.push(holder.engine!.getBatches()[0]!.nodes[0]!.status);
        enteredProbe();
        return probeReply;
      },
    };
    const engine = new RollingUpgradeOrchestrator({ minBakeMs: 0, sleep: instantSleep, probe });
    holder.engine = engine;
    const emits = captureEmits(engine);
    const running = engine.execute(makePlan({ nodes: ['a'] }));
    await probing;
    expect(observedStatuses).toEqual(['upgrading']);

    const stats = await engine.rollback();
    expect(stats.phase).toBe('idle');
    expect(stats.rolledBackNodes).toBe(1);
    expect(emits.slice(-2)).toEqual([
      {
        type: 'rollback_triggered',
        details: { reason: 'manual' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackNodes: 1 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('rolled_back');
    expect(engine.getBatches()[0]!.status).toBe('rolled_back');

    releaseProbe('2.0.0');
    await running;
  });

  it('rolls back a node held inside its health check', async () => {
    let releaseHealth!: (health: BatchHealth) => void;
    const healthReply = new Promise<BatchHealth>((resolve) => {
      releaseHealth = resolve;
    });
    let enteredHealth!: () => void;
    const checking = new Promise<void>((resolve) => {
      enteredHealth = resolve;
    });
    const observed: Array<{ nodeStatus: string; batchStatus: string }> = [];
    const holder: { engine?: RollingUpgradeOrchestrator } = {};
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    holder.engine = engine;
    engine.registerHealthCheck('gate', async () => {
      const batch = holder.engine!.getBatches()[0]!;
      observed.push({ nodeStatus: batch.nodes[0]!.status, batchStatus: batch.status });
      enteredHealth();
      return healthReply;
    });
    const emits = captureEmits(engine);
    const running = engine.execute(makePlan({ nodes: ['a'], healthCheckNames: ['gate'] }));
    await checking;
    expect(observed).toEqual([{ nodeStatus: 'health_check', batchStatus: 'running' }]);

    const stats = await engine.rollback();
    expect(stats.phase).toBe('idle');
    expect(stats.rolledBackNodes).toBe(1);
    expect(emits.slice(-2)).toEqual([
      {
        type: 'rollback_triggered',
        details: { reason: 'manual' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackNodes: 1 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(engine.getBatches()[0]!.nodes[0]!.status).toBe('rolled_back');
    expect(engine.getBatches()[0]!.status).toBe('rolled_back');

    releaseHealth({ healthy: true, nodes: [], evaluatedAt: 1 });
    await running;
  });

  it('aggregates every health-check node result across the batch', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    Reflect.set(engine, 'plan', makePlan({ healthCheckNames: ['c1', 'c2'] }));
    engine.registerHealthCheck('c1', async (nodeId) => ({
      healthy: true,
      nodes: [{ healthy: true, details: { check: 'c1', nodeId }, checkedAt: 1 }],
      evaluatedAt: 1,
    }));
    engine.registerHealthCheck('c2', async (nodeId) => ({
      healthy: false,
      nodes: [{ healthy: false, details: { check: 'c2', nodeId }, checkedAt: 2 }],
      evaluatedAt: 2,
    }));
    const batch: UpgradeBatch = {
      index: 1,
      isCanary: false,
      status: 'pending',
      nodes: [
        { nodeId: 'a', status: 'pending' },
        { nodeId: 'b', status: 'pending' },
      ],
    };
    const checkBatchHealth = Reflect.get(engine, '_checkBatchHealth') as (
      target: UpgradeBatch,
      extra?: readonly string[],
    ) => Promise<BatchHealth>;
    const health = await checkBatchHealth.call(engine, batch);

    expect(health.healthy).toBe(false);
    expect(health.nodes).toEqual([
      { healthy: true, details: { check: 'c1', nodeId: 'a' }, checkedAt: 1 },
      { healthy: false, details: { check: 'c2', nodeId: 'a' }, checkedAt: 2 },
      { healthy: true, details: { check: 'c1', nodeId: 'b' }, checkedAt: 1 },
      { healthy: false, details: { check: 'c2', nodeId: 'b' }, checkedAt: 2 },
    ]);
    expect(batch.nodes.map((node) => node.status)).toEqual(['failed', 'failed']);
  });

  it('rolls back mixed completed and failed nodes on a manual rollback', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    engine.registerHealthCheck('byNode', async (nodeId) => ({
      healthy: nodeId !== 'a',
      nodes: [],
      evaluatedAt: 1,
    }));
    const stats = await engine.execute(
      makePlan({
        nodes: ['a', 'b'],
        batchSize: 2,
        rollbackTrigger: 'on_batch_threshold',
        batchFailureThreshold: 0.75,
        healthCheckNames: ['byNode'],
      }),
    );
    expect(stats.phase).toBe('completed');
    expect(stats.upgradedNodes).toBe(1);
    expect(stats.failedNodes).toBe(1);
    expect(stats.totalBatches).toBe(1);
    expect(stats.completedBatches).toBe(1);
    const before = engine.getBatches();
    expect(before[0]!.status).toBe('completed');
    expect(before[0]!.nodes.map((node) => node.status)).toEqual(['failed', 'completed']);

    const rolled = await engine.rollback();
    expect(rolled.phase).toBe('idle');
    expect(rolled.rolledBackNodes).toBe(1);
    expect(rolled.failedNodes).toBe(1);
    expect(rolled.upgradedNodes).toBe(0);
    const after = engine.getBatches();
    expect(after[0]!.status).toBe('rolled_back');
    expect(after[0]!.nodes.map((node) => node.status)).toEqual(['failed', 'rolled_back']);
  });

  it('rolls back a regular batch health failure under on_first_failure with the batch trigger', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: settledProbe(),
    });
    engine.registerHealthCheck('bad', unhealthy);
    const emits = captureEmits(engine);
    const stats = await engine.execute(makePlan({ nodes: ['a'], healthCheckNames: ['bad'] }));

    expect(emits).toEqual([
      validated(1, 1, false, ['pending']),
      {
        type: 'batch_started',
        details: { batchIndex: 1, nodes: ['a'] },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'rolling',
      },
      confirmed('a', 'rolling'),
      {
        type: 'batch_health_checked',
        details: { batchIndex: 1, healthy: false },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'batch_failed',
        details: { batchIndex: 1, reason: 'Batch health check failed' },
        batchIndex: 1,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'rollback_triggered',
        details: { reason: 'batch' },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'health_checking',
      },
      {
        type: 'rollback_completed',
        details: { rolledBackBatches: 0 },
        batchIndex: undefined,
        nodeId: undefined,
        phase: 'rolling_back',
      },
    ]);
    expect(stats.phase).toBe('failed');
    expect(stats.failedNodes).toBe(1);
    expect(stats.completedBatches).toBe(0);
  });

  it('marks the node failed before throwing when the upgrade request itself fails', async () => {
    const engine = new RollingUpgradeOrchestrator({
      minBakeMs: 0,
      sleep: instantSleep,
      probe: {
        requestUpgrade: async () => {
          throw new Error('restart refused');
        },
        reportedVersion: async () => '2.0.0',
      },
    });
    Reflect.set(engine, 'plan', makePlan({ nodes: ['a'] }));
    const node: NodeUpgradeState = { nodeId: 'a', status: 'upgrading' };
    const awaitVersion = Reflect.get(engine, '_awaitReportedVersion') as (state: NodeUpgradeState) => Promise<void>;
    let caught: unknown;
    try {
      await awaitVersion.call(engine, node);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('UpgradeNotVerified');
    expect(node.status).toBe('failed');
    expect(node.error).toBe('could not request upgrade to 2.0.0: restart refused');
  });
});
