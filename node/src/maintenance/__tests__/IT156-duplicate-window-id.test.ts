/**
 * IT-156 — a duplicate window id is refused, not silently overwritten.
 *
 * node/docs/maintenance/api/scheduling.md:42:
 *   "Ids are unique; a duplicate is refused rather than replacing the earlier
 *    definition"
 *
 * registerWindow() did `this.windows.set(window.id, {...window})` after only
 * validating fields, so a second registration with the same id replaced the
 * first — changing an already-scheduled window's time, priority or approval
 * requirement with no signal to the operator.
 */
import { describe, it, expect } from 'vitest';
import { MaintenanceWindowScheduler } from '../impl/MaintenanceWindowScheduler.js';
import type { MaintenanceWindow } from '../interfaces/IMaintenanceScheduler.js';

function makeWindow(overrides: Partial<MaintenanceWindow> & { id: string }): MaintenanceWindow {
  return {
    name: 'maintenance',
    operationType: 'VACUUM',
    targets: [],
    owner: 'test-owner',
    recurrence: 'once',
    at: new Date(Date.now() + 3_600_000).toISOString(),
    priority: 5,
    maxDurationMin: 60,
    requiresApproval: false,
    ...overrides,
  };
}

describe('IT-156 — registerWindow refuses a duplicate id', () => {
  it('throws on a repeated id and keeps the original definition', () => {
    const scheduler = new MaintenanceWindowScheduler();
    const firstAt = new Date(Date.now() + 3_600_000).toISOString();
    const secondAt = new Date(Date.now() + 7_200_000).toISOString();
    scheduler.registerWindow(makeWindow({ id: 'w', at: firstAt }));

    expect(() => scheduler.registerWindow(makeWindow({ id: 'w', at: secondAt }))).toThrow(/duplicate|unique|already/i);

    expect(scheduler.getStats().totalWindows).toBe(1);
    const occs = scheduler.getUpcomingOccurrences(Date.now(), Date.now() + 86_400_000);
    expect(occs).toHaveLength(1);
    expect(occs[0]!.start).toBe(new Date(firstAt).getTime());
  });

  it('still accepts distinct ids', () => {
    const scheduler = new MaintenanceWindowScheduler();
    scheduler.registerWindow(makeWindow({ id: 'a' }));
    scheduler.registerWindow(makeWindow({ id: 'b' }));
    expect(scheduler.getStats().totalWindows).toBe(2);
  });
});
