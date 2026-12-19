/**
 * HealthOrchestrator — residual decisions the mutation run left open.
 *
 * Six questions the existing suites never asked: whether the startup cache is
 * truly final, which default message a missing probe message becomes, what the
 * overall verdict is when every component is non-critical, which error the
 * status line reports when a later component fails, the exact summary string,
 * and what happens when a probe answers with something that is not a result.
 */

import { describe, it, expect } from 'vitest';
import { HealthOrchestrator } from '../impl/HealthOrchestrator.js';
import type { IHealthProbe } from '../interfaces/IHealthProbe.js';
import type { ProbeResult } from '../../core/types.js';

function probe(
  id: string,
  results: {
    liveness?: () => ProbeResult;
    readiness?: () => ProbeResult;
    startup?: () => ProbeResult;
  } = {},
): IHealthProbe {
  return {
    probeId: id,
    componentName: `component-${id}`,
    liveness: results.liveness ?? (() => ({ ok: true })),
    readiness: results.readiness ?? (() => ({ ok: true })),
    startup: results.startup ?? (() => ({ ok: true })),
  };
}

const NOT_A_RESULT_MESSAGE =
  'the probe returned a value that is not a ProbeResult: an answer must be an object with a boolean ok';

describe('HealthOrchestrator — startup cache, defaults and aggregation edges', () => {
  it('serves a completed startup from cache without asking any probe again', async () => {
    const orchestrator = new HealthOrchestrator();
    let healthy = true;
    orchestrator.registerComponent(
      probe('db', {
        liveness: () => (healthy ? { ok: true } : { ok: false, message: 'down' }),
        readiness: () => (healthy ? { ok: true } : { ok: false, message: 'down' }),
        startup: () => (healthy ? { ok: true } : { ok: false, message: 'cold' }),
      }),
    );

    expect(await orchestrator.startup()).toEqual({ ok: true, errors: [] });
    expect(orchestrator.isStartupComplete()).toBe(true);

    healthy = false;
    expect(await orchestrator.startup()).toEqual({ ok: true, errors: [] });
    expect(orchestrator.isStartupComplete()).toBe(true);
  });

  it('records the default liveness message as the component lastError', async () => {
    const orchestrator = new HealthOrchestrator();
    orchestrator.registerComponent(probe('db', { liveness: () => ({ ok: false }) }));

    await orchestrator.liveness();

    expect((await orchestrator.getComponentHealth())[0]?.lastError).toBe('liveness failed');
  });

  it('records the default readiness message as the component lastError', async () => {
    const orchestrator = new HealthOrchestrator();
    orchestrator.registerComponent(probe('db', { readiness: () => ({ ok: false }) }));

    await orchestrator.readiness();

    expect((await orchestrator.getComponentHealth())[0]?.lastError).toBe('readiness failed');
  });

  it('reports healthy when every registered component is explicitly non-critical and failing', async () => {
    const orchestrator = new HealthOrchestrator();
    orchestrator.registerComponent(
      probe('cache', {
        liveness: () => ({ ok: false, message: 'cache down' }),
        readiness: () => ({ ok: false, message: 'cache down' }),
      }),
      { critical: false },
    );

    await orchestrator.liveness();
    expect(await orchestrator.getAggregateStatus()).toEqual({ status: 'healthy', count: 1 });
    const status = await orchestrator.getHealthStatus();
    expect(status.status).toBe('healthy');
    expect(status.components).toHaveLength(1);
    expect(status.lastError).toBe('cache down');
  });

  it('reports the error of the failing component rather than the first healthy one', async () => {
    const orchestrator = new HealthOrchestrator();
    orchestrator.registerComponent(probe('first'));
    orchestrator.registerComponent(
      probe('second', {
        liveness: () => ({ ok: false, message: 'second down' }),
        readiness: () => ({ ok: false, message: 'second down' }),
      }),
    );

    await orchestrator.liveness();
    const status = await orchestrator.getHealthStatus();
    expect(status.status).toBe('degraded');
    expect(status.lastError).toBe('second down');
  });

  it('renders the exact summary for a healthy system and for one with failures', async () => {
    const start = 1_000_000;
    const healthy = new HealthOrchestrator({ clock: { now: () => start } });
    healthy.registerComponent(probe('db'));
    expect(await healthy.getSummary()).toBe('Status: healthy | Uptime: 0s | Components: 1/1 healthy');

    let degradedNow = start;
    const degraded = new HealthOrchestrator({ clock: { now: () => degradedNow } });
    degraded.registerComponent(probe('db'));
    degraded.registerComponent(
      probe('cache', {
        liveness: () => ({ ok: false, message: 'cache down' }),
        readiness: () => ({ ok: false, message: 'cache down' }),
      }),
    );
    // 3 500 ms later the summary reports 3 s of uptime; lastError is the cache's.
    degradedNow = start + 3_500;
    await degraded.liveness();
    expect(await degraded.getSummary()).toBe(
      'Status: degraded | Uptime: 3s | Components: 1/2 healthy | Failing: 1 component(s) | Last error: cache down',
    );
  });

  it('refuses non-result probe answers by name, covering every rejected shape', async () => {
    const callableWithOk = Object.assign(() => undefined, { ok: true });
    const invalid: unknown[] = [null, 'not a result', 42, {}, { ok: 'yes' }, { ok: 1 }, callableWithOk];

    for (const answer of invalid) {
      const orchestrator = new HealthOrchestrator();
      orchestrator.registerComponent(
        probe('broken', {
          liveness: () => answer as ProbeResult,
          readiness: () => answer as ProbeResult,
        }),
      );

      const components = await orchestrator.getComponentHealth();
      const component = components[0];
      if (!component) throw new Error('the orchestrator returned no component');
      expect(component.liveness, JSON.stringify(answer)).toEqual({
        ok: false,
        message: NOT_A_RESULT_MESSAGE,
      });
      expect(component.readiness).toEqual({ ok: false, message: NOT_A_RESULT_MESSAGE });
      expect((await orchestrator.liveness()).errors).toEqual([`[broken] liveness threw: ${NOT_A_RESULT_MESSAGE}`]);
    }
  });
});
