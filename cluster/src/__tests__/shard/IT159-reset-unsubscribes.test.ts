/**
 * IT-159 — ReshardPlanner.reset() must unsubscribe from the coordinator.
 *
 * Contract (ReshardPlanner.ts JSDoc): "Detach from the coordinator and forget
 * every plan (for tests). Unsubscribing matters: a planner left subscribed
 * after a reset would keep receiving events for migrations it no longer knows
 * about." reset() cleared every map but never called unsubscribe; only dispose()
 * did, so a reset planner stayed attached.
 */

import { describe, it, expect, vi } from 'vitest';
import { ReshardPlanner } from '../../shard/ReshardPlanner';
import type {
  IOnlineShardMigration,
  IMigrationStatus,
  IMigrationConfig,
} from '../../interfaces/shard/IOnlineShardMigration';

const STATUS: IMigrationStatus = {
  phase: 'migrating',
  progress: 0,
  remainingBytes: 0,
  bytesCopied: 0,
  entriesCopied: 0,
  entriesTotal: 0,
  caughtUpVersion: 0,
};

/**
 * A coordinator fake whose only observable behaviour is the unsubscribe
 * function returned by onProgress — the exact seam reset() is judged on.
 */
function coordinator(unsubscribe: () => void): IOnlineShardMigration {
  return {
    startMigration: async (_cfg: IMigrationConfig) => ({ migrationId: 'm1' }),
    getStatus: async (_id: string) => STATUS,
    cutover: async () => {},
    rollback: async () => {},
    cancel: async () => {},
    onProgress: (_listener) => unsubscribe,
  };
}

describe('IT-159: reset detaches from the coordinator', () => {
  it('calls unsubscribe on reset', () => {
    const unsubscribe = vi.fn();
    const planner = new ReshardPlanner(coordinator(unsubscribe));

    planner.reset();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: a second reset after dispose does not unsubscribe twice', () => {
    const unsubscribe = vi.fn();
    const planner = new ReshardPlanner(coordinator(unsubscribe));

    planner.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    planner.reset();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
