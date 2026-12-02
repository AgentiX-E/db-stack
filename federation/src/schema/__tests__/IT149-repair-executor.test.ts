/**
 * IT-149 — a repair no engine executed must not report success.
 *
 * `ISchemaFederator.executeRepair` promises to "Perform it and return the
 * outcome", and `DriftRepair.success` reports whether that happened. The
 * federator is engine-agnostic: it never opens a connection or runs DDL, so a
 * repair action that needs real engine work must be delegated through an
 * injected executor. Reporting success with no executor marked the drift
 * resolved, and the deterministic drift id plus de-duplication in
 * `detectAllDrifts` made that drift vanish from every later scan — a repair
 * that silently lost the defect it claimed to have fixed.
 *
 * RED is asserted against the unmodified source; CONTROL cases pin that the
 * delegated path and the bookkeeping-only actions are unchanged.
 */

import { describe, it, expect, vi } from 'vitest';
import { SchemaFederator } from '../SchemaFederator.js';
import type { MigrationDescriptor, SchemaSnapshot, SchemaDrift } from '../types.js';

function makeMigration(v: number): MigrationDescriptor {
  return {
    version: v,
    description: `Migration v${v}`,
    state: 'applied',
    checksum: `chk-${v}`,
    appliedAt: new Date().toISOString(),
    durationMs: 100,
  } as MigrationDescriptor;
}

function makeSnapshot(shardId: string, migrations: MigrationDescriptor[]): SchemaSnapshot {
  return {
    shardId,
    version: migrations.length ? migrations[migrations.length - 1]!.version : 0,
    migrations,
    chainChecksum: '',
    capturedAt: Date.now(),
  };
}

/** Register two shards whose schema differs, then detect the resulting drift. */
async function federatorWithDrift(): Promise<{ fed: SchemaFederator; drift: SchemaDrift }> {
  const fed = new SchemaFederator();
  fed.registerShard(makeSnapshot('s0', [makeMigration(1), makeMigration(2)]));
  fed.registerShard(makeSnapshot('s1', [makeMigration(1)]));
  await fed.detectAllDrifts();
  const drift = fed.getActiveDrifts()[0]!;
  return { fed, drift };
}

describe('IT-149 — repair outcome reflects real execution', () => {
  it('an engine-backed repair without an executor fails and keeps the drift active', async () => {
    const { fed, drift } = await federatorWithDrift();
    const plan = fed.planRepair(drift);

    // The detected drift is an apply_migration plan — real engine work.
    expect(plan.action).toBe('apply_migration');
    const result = await fed.executeRepair(plan);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/executor/i);
    expect(fed.getActiveDrifts().some((d) => d.id === drift.id)).toBe(true);
    expect(fed.getMonitorStats().driftsResolved).toBe(0);
  });

  it('CONTROL: an injected executor makes the same repair succeed and resolve', async () => {
    const { fed, drift } = await federatorWithDrift();
    const plan = fed.planRepair(drift);
    const executor = vi.fn().mockResolvedValue(undefined);
    fed.setRepairExecutor(executor);

    const result = await fed.executeRepair(plan);

    expect(executor).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(fed.getActiveDrifts().some((d) => d.id === drift.id)).toBe(false);
    expect(fed.getMonitorStats().driftsResolved).toBe(1);
  });

  it('CONTROL: bookkeeping-only actions need no executor', async () => {
    const { fed, drift } = await federatorWithDrift();
    const resolved = await fed.executeRepair({ ...fed.planRepair(drift), action: 'mark_resolved' });
    expect(resolved.success).toBe(true);

    const { fed: fed2, drift: drift2 } = await federatorWithDrift();
    const forced = await fed2.executeRepair({ ...fed2.planRepair(drift2), action: 'force_version' });
    expect(forced.success).toBe(true);
  });

  it('CONTROL: the legacy test-only hook still routes to the public executor', async () => {
    const { fed, drift } = await federatorWithDrift();
    const executor = vi.fn().mockResolvedValue(undefined);
    fed._setRepairExecutor(executor);

    const result = await fed.executeRepair(fed.planRepair(drift));
    expect(executor).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
  });
});
