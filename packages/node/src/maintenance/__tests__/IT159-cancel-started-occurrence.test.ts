/**
 * IT-159 — cancelWindow must refuse an occurrence that has already started.
 *
 * Contract (docs/maintenance/api/scheduling.md): cancelWindow "Terminates an
 * occurrence that has not started", and an illegal transition throws rather
 * than being recorded as success. Both `in_progress` (from startWindow) and
 * `force_override` (from forceStart) have started and must not be cancellable.
 */

import { describe, it, expect } from 'vitest';
import { MaintenanceWindowScheduler } from '../impl/MaintenanceWindowScheduler.js';
import type { MaintenanceWindow } from '../interfaces/IMaintenanceScheduler.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const NOW = Date.UTC(2026, 11, 3, 0, 0, 0, 0);

function window(id: string): MaintenanceWindow {
  return {
    id,
    name: id,
    operationType: 'VACUUM',
    targets: ['orders'],
    recurrence: 'once',
    at: new Date(NOW + 30 * MINUTE_MS).toISOString(),
    priority: 5,
    owner: 'dba',
    maxDurationMin: 60,
    requiresApproval: false,
  };
}

describe('IT-159: cancelWindow refuses started occurrences', () => {
  it('refuses to cancel an in_progress occurrence and leaves its state untouched', () => {
    const scheduler = new MaintenanceWindowScheduler();
    scheduler.registerWindow(window('started'));
    const id = scheduler.getUpcomingOccurrences(NOW, NOW + HOUR_MS)[0]!.instanceId;

    scheduler.startWindow(id);
    expect(scheduler.getInstanceState(id)!.state).toBe('in_progress');

    expect(() => scheduler.cancelWindow(id, 'operator changed mind')).toThrow(/in_progress|cannot cancel|started/i);
    expect(scheduler.getInstanceState(id)!.state).toBe('in_progress');
    expect(scheduler.getInstanceState(id)!.error).toBeUndefined();
  });

  it('refuses to cancel a force_override occurrence', () => {
    const scheduler = new MaintenanceWindowScheduler();
    scheduler.registerWindow(window('forced'));
    const instance = scheduler.forceStart('forced');
    expect(instance.state).toBe('force_override');

    expect(() => scheduler.cancelWindow(instance.id, 'operator changed mind')).toThrow(
      /force_override|cannot cancel|started/i,
    );
    expect(scheduler.getInstanceState(instance.id)!.state).toBe('force_override');
  });

  it('still allows cancelling a scheduled occurrence that has not started', () => {
    const scheduler = new MaintenanceWindowScheduler();
    scheduler.registerWindow(window('pending'));
    const id = scheduler.getUpcomingOccurrences(NOW, NOW + HOUR_MS)[0]!.instanceId;

    scheduler.cancelWindow(id, 'no longer needed');
    expect(scheduler.getInstanceState(id)!.state).toBe('cancelled');
  });
});
