/**
 * IT-159 — the engine-agnostic executor is for engine-backed repairs only.
 *
 * Contract (docs/query-and-schema.md, setRepairExecutor / executeRepair): the
 * installed executor "performs engine-backed repairs" and is "Required for
 * migration/resync actions"; bookkeeping-only actions (mark_resolved,
 * force_version) must succeed without engine work. An executor that faithfully
 * implements the documented role handles engine-backed actions and refuses
 * others, so a bookkeeping repair must never be handed to it.
 */

import { describe, it, expect } from 'vitest';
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

async function federatorWithDrift(): Promise<{ fed: SchemaFederator; drift: SchemaDrift }> {
  const fed = new SchemaFederator();
  fed.registerShard(makeSnapshot('s0', [makeMigration(1), makeMigration(2)]));
  fed.registerShard(makeSnapshot('s1', [makeMigration(1)]));
  await fed.detectAllDrifts();
  return { fed, drift: fed.getActiveDrifts()[0]! };
}

describe('IT-159: bookkeeping repairs bypass the engine executor', () => {
  it('a mark_resolved repair succeeds even when the engine executor only handles migrations', async () => {
    const { fed, drift } = await federatorWithDrift();
    const plan = fed.planRepair(drift);

    // A faithful engine-backed executor: it performs DDL work and refuses
    // actions that require no engine, exactly as the contract describes.
    fed.setRepairExecutor(async (repair) => {
      if (repair.action !== 'apply_migration') {
        throw new Error(`executor only supports engine-backed repairs, got ${repair.action}`);
      }
    });

    const result = await fed.executeRepair({ ...plan, action: 'mark_resolved' });

    expect(result.success).toBe(true);
    expect(fed.getActiveDrifts().some((d) => d.id === drift.id)).toBe(false);
  });

  it('a force_version repair also bypasses the engine executor', async () => {
    const { fed, drift } = await federatorWithDrift();
    const plan = fed.planRepair(drift);

    fed.setRepairExecutor(async (repair) => {
      if (repair.action !== 'apply_migration') {
        throw new Error(`executor only supports engine-backed repairs, got ${repair.action}`);
      }
    });

    const result = await fed.executeRepair({ ...plan, action: 'force_version' });
    expect(result.success).toBe(true);
  });

  it('CONTROL: an engine-backed repair still delegates to the executor', async () => {
    const { fed, drift } = await federatorWithDrift();
    let called = 0;
    fed.setRepairExecutor(async () => {
      called++;
    });

    const result = await fed.executeRepair(fed.planRepair(drift));
    expect(called).toBe(1);
    expect(result.success).toBe(true);
  });
});
