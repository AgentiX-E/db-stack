/**
 * IT-394 — the upgrade ports on the control surface, end to end.
 *
 * Two adapters turn this package's own upgrade components into host ports:
 * `extensionUpgradesPort` over a real registry and orchestrator, and
 * `rollingUpgradesPort` over a real controller. The cases pin the translations
 * the endpoints rely on — unknown slots and plans are `null`, a second plan
 * while one runs is a `409`, and the wire shape carries only the promised fields.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { extensionUpgradesPort, rollingUpgradesPort } from '../adapters.js';
import { ControlServer } from '../server/ControlServer.js';
import { PortConflictError } from '../server/PortRejection.js';
import { ExtensionRegistry } from '../../extension/ExtensionRegistry.js';
import { ExtensionUpgradeOrchestrator } from '../../extension/ExtensionUpgradeOrchestrator.js';
import { RollingUpgradeController } from '../../rollingupgrade/impl/RollingUpgradeController.js';
import { RollingUpgradeOrchestrator } from '../../rollingupgrade/impl/RollingUpgradeOrchestrator.js';
import type { RollingUpgradePlan } from '../../rollingupgrade/interfaces/index.js';

const instantSleep = (): Promise<void> => Promise.resolve();

function plan(overrides: Partial<RollingUpgradePlan> = {}): RollingUpgradePlan {
  return {
    id: 'plan-1',
    name: 'pinned rollout',
    targetVersion: '2.0.0',
    nodes: ['n1', 'n2'],
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: [],
    ...overrides,
  };
}

describe('IT-394 · extensionUpgradesPort', () => {
  function build(options: { configured?: string; live?: boolean; inUse?: boolean } = {}) {
    const configured = new Map<string, string>();
    if (options.configured !== undefined) configured.set('billing', options.configured);
    const registry = new ExtensionRegistry(
      { version: (slotId) => configured.get(slotId) },
      { inUse: () => options.inUse === true },
    );
    if (options.live === true) registry.register('billing', '1.0.0');
    const loaded: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async (_slotId, version) => {
        loaded.push(version);
      },
      retirePollMs: 1,
      sleep: instantSleep,
    });
    return { port: extensionUpgradesPort({ registry, orchestrator }), loaded, registry };
  }

  it('answers null for a slot this node has neither configured nor registered', async () => {
    const { port, loaded } = build();
    expect(await port.upgrade!('billing', { version: '2.0.0' })).toBeNull();
    expect(port.rollback!('billing')).toBeNull();
    expect(loaded).toEqual([]);
  });

  it('upgrades a configured slot that has no in-process lease as a first registration', async () => {
    const { port, loaded } = build({ configured: '1.0.0' });
    const outcome = await port.upgrade!('billing', { version: '2.0.0' });
    expect(outcome).toStrictEqual({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      loaded: true,
      retired: true,
      phase: 'completed',
    });
    expect(loaded).toEqual(['2.0.0']);
  });

  it('omits fromVersion when the orchestrator had no previous version to report', async () => {
    const registry = new ExtensionRegistry({ version: () => '1.0.0' });
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry: new ExtensionRegistry({ version: () => undefined }),
      load: async () => undefined,
      retirePollMs: 1,
      sleep: instantSleep,
    });
    const outcome = await extensionUpgradesPort({ registry, orchestrator }).upgrade!('billing', {
      version: '2.0.0',
    });
    expect(outcome).toStrictEqual({
      slotId: 'billing',
      toVersion: '2.0.0',
      loaded: true,
      retired: false,
      phase: 'completed',
    });
  });

  it('reports a completed handover with the previous version retired', async () => {
    const { port } = build({ configured: '1.0.0', live: true });
    const outcome = await port.upgrade!('billing', { version: '2.0.0', retireTimeoutMs: 1 });
    expect(outcome).toStrictEqual({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      loaded: true,
      retired: true,
      phase: 'completed',
    });
  });

  it('reports a retiring handover when the old version does not drain, and rolls back with fields', async () => {
    const { port } = build({ configured: '1.0.0', live: true, inUse: true });
    const outcome = await port.upgrade!('billing', { version: '2.0.0', retireTimeoutMs: 0 });
    expect(outcome).toStrictEqual({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      loaded: true,
      retired: false,
      phase: 'retiring',
      pendingVersion: '1.0.0',
      reason: 'E_EXTENSION_RETIRE_TIMEOUT',
    });

    const rolledBack = port.rollback!('billing');
    expect(rolledBack).toStrictEqual({
      slotId: 'billing',
      rolledBack: true,
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
    });
  });

  it('accepts a slot known only through a live lease, with no configured version', async () => {
    const { port } = build({ live: true });
    await expect(port.upgrade!('billing', { version: '2.0.0' })).resolves.toStrictEqual({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      loaded: true,
      retired: true,
      phase: 'completed',
    });
  });

  it('forwards retireTimeoutMs only when the request supplied one', async () => {
    const upgrade = vi.fn(async () => ({
      slotId: 'billing',
      toVersion: '2.0.0',
      loaded: true,
      retired: true,
      phase: 'completed' as const,
    }));
    const registry = new ExtensionRegistry({ version: () => '1.0.0' });
    const port = extensionUpgradesPort({
      registry,
      orchestrator: { upgrade } as unknown as ExtensionUpgradeOrchestrator,
    });

    await port.upgrade!('billing', { version: '2.0.0' });
    await port.upgrade!('billing', { version: '2.0.0', retireTimeoutMs: 7 });

    expect(upgrade.mock.calls).toStrictEqual([
      [{ slotId: 'billing', version: '2.0.0' }, undefined],
      [{ slotId: 'billing', version: '2.0.0' }, { retireTimeoutMs: 7 }],
    ]);
  });

  it('reports a rollback with no retiring version as rolledBack with the reason only', async () => {
    const { port } = build({ configured: '1.0.0', live: true });
    expect(port.rollback!('billing')).toStrictEqual({
      slotId: 'billing',
      rolledBack: false,
      reason: 'no-retiring-version',
    });
  });

  it('maps a same-slot in-progress upgrade to a conflict and lets load failures through', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const registry = new ExtensionRegistry({ version: () => '1.0.0' });
    let failNext = false;
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        if (failNext) throw new Error('load refused');
        await gate;
      },
      retirePollMs: 1,
      sleep: instantSleep,
    });
    const port = extensionUpgradesPort({ registry, orchestrator });

    const first = port.upgrade!('billing', { version: '2.0.0' });
    await expect(port.upgrade!('billing', { version: '3.0.0' })).rejects.toBeInstanceOf(PortConflictError);
    release();
    await expect(first).resolves.toMatchObject({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      phase: 'completed',
    });

    failNext = true;
    await expect(port.upgrade!('billing', { version: '3.0.0' })).rejects.toMatchObject({
      name: 'ExtensionUpgradeError',
      code: 'E_EXTENSION_LOAD_FAILED',
    });
  });
});

describe('IT-394 · rollingUpgradesPort', () => {
  it('projects start, status, pause, resume and rollback through a real controller', async () => {
    const orchestrator = new RollingUpgradeOrchestrator({
      sleep: instantSleep,
      probe: { reportedVersion: async () => '2.0.0' },
      minBakeMs: 0,
    });
    orchestrator.registerHealthCheck('ok', async () => ({
      healthy: true,
      nodes: [{ healthy: true, details: {}, checkedAt: Date.now() }],
      evaluatedAt: Date.now(),
    }));
    const controller = new RollingUpgradeController(orchestrator);
    const port = rollingUpgradesPort(controller);

    const started = await port.start!(plan({ healthCheckNames: ['ok'] }));
    expect(started.planId).toBe('plan-1');
    // Let the background run settle before reading it.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const status = await port.status!('plan-1');
    expect(status?.planId).toBe('plan-1');
    expect(status?.phase).toBe('completed');
    expect(status?.upgradedNodes).toBe(2);

    expect(await port.pause!('plan-1')).toMatchObject({ planId: 'plan-1' });
    expect(await port.resume!('plan-1')).toMatchObject({ planId: 'plan-1' });
    expect(await port.rollback!('plan-1')).toMatchObject({ planId: 'plan-1' });

    expect(await port.status!('nope')).toBeNull();
    expect(await port.pause!('nope')).toBeNull();
    expect(await port.resume!('nope')).toBeNull();
    expect(await port.rollback!('nope')).toBeNull();
  });

  it('translates a concurrent start into a conflict the listener answers with 409', async () => {
    const pending = new Promise<never>(() => {});
    const stuck = {
      execute: () => pending,
      getBatches: () => [],
      getPhase: () => 'rolling',
      getStats: () => null,
      getEvents: () => [],
      pause: async () => {},
      resume: async () => {},
      rollback: async () => ({}),
    } as unknown as RollingUpgradeOrchestrator;
    const controller = new RollingUpgradeController(stuck);
    const port = rollingUpgradesPort(controller);

    await port.start!(plan());
    expect(() => port.start!(plan())).toThrow(PortConflictError);

    const server = new ControlServer({
      port: 0,
      capabilities: { upgrades: port },
      authorize: () => ['read', 'admin'],
    });
    await server.start();
    const response = await fetch(`http://127.0.0.1:${String(server.port)}/control/upgrades`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(plan({ healthCheckNames: ['ok'] })),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'E_CONFLICT', status: 409 });
    await server.stop();
  });

  it('lets an unexpected start error through unchanged', async () => {
    const broken = {
      start: () => {
        throw new TypeError('not a conflict');
      },
    } as unknown as RollingUpgradeController;
    const port = rollingUpgradesPort(broken);
    expect(() => port.start!(plan())).toThrow(TypeError);
  });
});

afterEach(() => {
  // Nothing shared between cases; the hook keeps room for future listeners.
});
