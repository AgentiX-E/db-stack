/**
 * IT-144 — startMonitor's `referenceStrategy` was a dead configuration.
 *
 * `DriftMonitorConfig.referenceStrategy` is documented as "Reference shard
 * strategy" and `startMonitor` accepts it, but startMonitor only stored it in
 * `monitorCfg` — the strategy that actually drives `_getReference()` is the
 * separate `refStrategy` field, settable only through setters. A monitor
 * started with `referenceStrategy: 'majority'` therefore kept comparing every
 * shard against the highest-version one. These cases pin the wiring; a CONTROL
 * case guards that omitting the field leaves an explicitly set strategy intact.
 */

import { describe, it, expect } from 'vitest';
import { SchemaFederator } from '../SchemaFederator.js';
import type { SchemaSnapshot, DriftType } from '../types.js';

function shard(shardId: string, version: number): SchemaSnapshot {
  return { shardId, version, migrations: [], chainChecksum: '', capturedAt: 0 };
}

/** Register 1 high-version shard and 2 low-version shards: primary (highest)
 *  and majority (most frequent) pick different baselines. */
function hatchedFederator(): SchemaFederator {
  const f = new SchemaFederator(() => 0);
  f.registerShard(shard('high', 10));
  f.registerShard(shard('lowA', 1));
  f.registerShard(shard('lowB', 1));
  return f;
}

function versionDriftFor(
  drifts: Array<{ shardId: string; type: DriftType; referenceVersion: number }>,
  shardId: string,
) {
  return drifts.find((d) => d.shardId === shardId && d.type === 'version_mismatch');
}

describe('IT-144 — startMonitor applies referenceStrategy', () => {
  it('majority makes detection use the majority version, not the highest version', async () => {
    const f = hatchedFederator();
    try {
      f.startMonitor({ scanIntervalMs: 3_600_000, referenceStrategy: 'majority' });
      const drifts = await f.detectAllDrifts();
      // Majority baseline is v1, so the lone high shard is the outlier.
      const high = versionDriftFor(drifts, 'high');
      expect(high).toBeDefined();
      expect(high!.referenceVersion).toBe(1);
    } finally {
      f.stopMonitor();
    }
  });

  it('CONTROL: omitting referenceStrategy leaves a setter-assigned strategy intact', async () => {
    const f = hatchedFederator();
    try {
      f._setReferenceStrategy('majority');
      f.startMonitor({ scanIntervalMs: 3_600_000 });
      const drifts = await f.detectAllDrifts();
      const high = versionDriftFor(drifts, 'high');
      expect(high).toBeDefined();
      expect(high!.referenceVersion).toBe(1);
    } finally {
      f.stopMonitor();
    }
  });
});
