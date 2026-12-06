/**
 * IT-160 — maxDriftHistory is enforced, not just stored.
 *
 * Contract (schema/types.ts:199-200): "/** Max drifts to store in history. *\/
 * maxDriftHistory: number". startMonitor({ maxDriftHistory: 2 }) stored the
 * value in monitorCfg but nothing ever consumed it, so getDriftHistory()
 * returned every resolved drift without bound.
 */

import { describe, it, expect } from 'vitest';
import { SchemaFederator } from '../SchemaFederator.js';
import type { SchemaRule, SchemaSnapshot } from '../types.js';

function snapshot(shardId: string): SchemaSnapshot {
  return { shardId, version: 1, migrations: [], chainChecksum: '', capturedAt: Date.now() };
}

function failingRule(n: number): SchemaRule {
  return {
    name: `rule-${n}`,
    description: `always fails ${n}`,
    enforced: true,
    check: () => false,
    severity: 'warning',
  };
}

describe('IT-160: getDriftHistory honours maxDriftHistory', () => {
  it('caps the resolved history at the configured maximum', () => {
    const fed = new SchemaFederator();
    fed.startMonitor({ maxDriftHistory: 2 });

    for (let i = 0; i < 5; i++) fed.registerRule(failingRule(i));
    const drifts = fed.validateSnapshot(snapshot('s0'));
    expect(drifts).toHaveLength(5);
    for (const d of drifts) fed.resolveManually(d.id, 'acknowledged');

    fed.stopMonitor();
    expect(fed.getDriftHistory().length).toBeLessThanOrEqual(2);
  });

  it('a history below the cap is returned in full (CONTROL)', () => {
    const fed = new SchemaFederator();
    fed.startMonitor({ maxDriftHistory: 5 });
    fed.registerRule(failingRule(0));
    const drifts = fed.validateSnapshot(snapshot('s0'));
    for (const d of drifts) fed.resolveManually(d.id, 'acknowledged');
    fed.stopMonitor();
    expect(fed.getDriftHistory()).toHaveLength(1);
  });
});
