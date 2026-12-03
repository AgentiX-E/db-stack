/**
 * IT-163 — NotificationFilter.minSeverity is a documented but dead filter field.
 *
 * Contract (docs/configwatcher/api/config-watching.md:41,102): "Suppress
 * notifications by prefix, key, glob, minimum severity or source" and "Filters
 * compose: an event must match every field that is present." The interface
 * JSDoc (interfaces/types.ts:164) says "Minimum change severity to notify."
 * ConfigWatcher._matchesFilter checked keys, prefixes, globs and sources but
 * never read minSeverity, so a filter set to 'critical' still notified an
 * ordinary (info) change.
 */

import { describe, it, expect, vi } from 'vitest';
import { ConfigWatcher } from '../impl/ConfigWatcher.js';

describe('IT-163: minSeverity suppresses low-severity notifications', () => {
  it('suppresses an info-level change when minSeverity is critical', async () => {
    const watcher = new ConfigWatcher();
    watcher.addNotificationFilter({ minSeverity: 'critical' });
    const handler = vi.fn();
    watcher.watch('db.host', handler);

    // No schema field: validation is valid with no errors/warnings -> info level.
    await watcher.set('db.host', 'localhost');

    expect(handler).not.toHaveBeenCalled();
  });

  it('still notifies when the event meets the minimum severity (CONTROL)', async () => {
    const watcher = new ConfigWatcher();
    watcher.addNotificationFilter({ minSeverity: 'info' });
    const handler = vi.fn();
    watcher.watch('db.host', handler);

    await watcher.set('db.host', 'localhost');

    expect(handler).toHaveBeenCalledTimes(1);
  });
});
