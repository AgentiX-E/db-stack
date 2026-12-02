/**
 * IT-152 — setRoutingPolicy merges into the current policy, not the defaults.
 *
 * docs/query-and-schema.md states that setRoutingPolicy is "Partial. The
 * current policy is merged with what you pass". The implementation rebuilt the
 * policy from DEFAULT_POLICY on every call, so a second partial update silently
 * discarded fields set by an earlier one. A caller that set maxRetries to 0 and
 * then changed only the strategy found its retries back at the default of 3.
 */

import { describe, it, expect } from 'vitest';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import type { RoutingPolicy } from '../types.js';

function policyOf(router: FederatedQueryRouter): RoutingPolicy {
  return Reflect.get(router, 'policy') as RoutingPolicy;
}

describe('IT-152: setRoutingPolicy merges with the current policy', () => {
  it('keeps a field set by an earlier call that a later call omits', () => {
    const router = new FederatedQueryRouter();
    router.setRoutingPolicy({ maxRetries: 0 });
    router.setRoutingPolicy({ strategy: 'least_connections' });

    const policy = policyOf(router);
    expect(policy.maxRetries).toBe(0);
    expect(policy.strategy).toBe('least_connections');
  });

  it('CONTROL: a single partial call still overlays the defaults', () => {
    const router = new FederatedQueryRouter();
    router.setRoutingPolicy({ maxRetries: 7 });

    const policy = policyOf(router);
    expect(policy.maxRetries).toBe(7);
    expect(policy.strategy).toBe('round_robin');
    expect(policy.skipUnhealthy).toBe(true);
  });
});
