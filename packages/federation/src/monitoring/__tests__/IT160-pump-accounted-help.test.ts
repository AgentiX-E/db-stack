/**
 * IT-160 — the HELP text of cdc_pump_accounted describes the value it emits.
 *
 * Contract (cdc-metrics.ts:43-47): `accounted` is "delivered + failed + dropped
 * + pending", while `unaccounted` is "accepted - accounted". The gauge emitted
 * `conservation.accounted` under a HELP string that described the subtraction
 * ("accepted minus the sum of its outcomes") — the opposite quantity, which a
 * monitoring rule reading HELP would interpret as a loss delta.
 */

import { describe, it, expect } from 'vitest';
import { renderPumpMetrics } from '../cdc-metrics.js';
import type { CDCSubscriptionPumpStatus } from '../../replication/CDCSubscriptionPump.js';

const status = (): CDCSubscriptionPumpStatus => ({
  started: true,
  subscriptions: 1,
  unopened: [],
  pending: {},
  accepted: 20,
  delivered: 10,
  failed: 3,
  projectionFailed: 0,
  dropped: 2,
  evictedFailures: 0,
});

describe('IT-160: cdc_pump_accounted HELP matches its value', () => {
  it('describes accounted as the sum of outcomes', () => {
    const text = renderPumpMetrics(status());
    const help = text.split('\n').find((line) => line.startsWith('# HELP db_federation_cdc_pump_accounted '));
    expect(help).toBeDefined();
    expect(help!.toLowerCase()).toContain('sum');
    expect(help!.toLowerCase()).not.toContain('minus');
  });

  it('emits the sum of outcomes as the accounted value (CONTROL)', () => {
    const text = renderPumpMetrics(status());
    // With no labels the sample has no `{}`; with labels it does. Match both.
    // delivered 10 + failed 3 + dropped 2 + pending 0 = 15
    expect(text).toMatch(/^db_federation_cdc_pump_accounted(?:\{[^}]*\})? 15$/m);
    // unaccounted = accepted 20 - 15 = 5
    expect(text).toMatch(/^db_federation_cdc_pump_unaccounted(?:\{[^}]*\})? 5$/m);
  });
});
