/**
 * IT-165 RED: a non-critical component's failure must not degrade overall status.
 *
 * Written contract (src/health/interfaces/IComponentRegistrar.ts:75,
 * src/core/types.ts:544, docs/health/README.md:101):
 *   "Whether the component is critical (failure degrades overall status)."
 *   "critical?: boolean; // default: true"
 *
 * The field was stored on registration but never read: getAggregateStatus and
 * getHealthStatus treated every component alike, so a failed optional cache
 * turned a healthy database into 'degraded'. Real probes, no mocks.
 */

import { describe, it, expect } from 'vitest';
import { HealthOrchestrator } from '../impl/HealthOrchestrator.js';
import type { IHealthProbe } from '../interfaces/IHealthProbe.js';
import type { ProbeResult } from '../../core/index.js';

function probe(id: string, ok: boolean): IHealthProbe {
  const result: ProbeResult = ok ? { ok: true } : { ok: false, message: `${id} down` };
  return {
    probeId: id,
    componentName: `component-${id}`,
    liveness: () => result,
    readiness: () => result,
    startup: () => result,
  };
}

describe('IT-165 non-critical components do not degrade overall status', () => {
  it('a failed optional cache leaves the aggregate healthy', async () => {
    const orchestrator = new HealthOrchestrator();
    orchestrator.registerComponent(probe('db', true), { critical: true });
    orchestrator.registerComponent(probe('cache', false), { critical: false });

    expect((await orchestrator.getAggregateStatus()).status).toBe('healthy');
    expect((await orchestrator.getHealthStatus()).status).toBe('healthy');
  });

  it('a failed critical component still degrades (CONTROL)', async () => {
    const orchestrator = new HealthOrchestrator();
    orchestrator.registerComponent(probe('db', true), { critical: true });
    orchestrator.registerComponent(probe('cache', false), { critical: true });

    expect((await orchestrator.getAggregateStatus()).status).toBe('degraded');
  });
});
