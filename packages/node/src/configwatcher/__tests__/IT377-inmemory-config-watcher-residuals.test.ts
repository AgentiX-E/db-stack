/**
 * InMemoryConfigWatcher — residual decisions the mutation run left open.
 *
 * Removing a handler from a key nobody watches must be a no-op, and removing
 * the last handler must drop the key's entry rather than leave an empty set
 * behind. Both were invisible to the existing suite because they only watched
 * live keys and never read back the watcher inventory.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryConfigWatcher } from '../impl/InMemoryConfigWatcher.js';

/** White-box view of the handler inventory — the leak this pins is not in the public API. */
function handlerKeys(watcher: InMemoryConfigWatcher): string[] {
  const internals = watcher as unknown as { handlers: Map<string, Set<unknown>> };
  return [...internals.handlers.keys()];
}

describe('InMemoryConfigWatcher — unwatch cleanup and unknown keys', () => {
  it('ignores an unwatch for a key that has no handlers', () => {
    const watcher = new InMemoryConfigWatcher();
    expect(() => watcher.unwatch('absent', () => undefined)).not.toThrow();
    expect(handlerKeys(watcher)).toEqual([]);
  });

  it('drops the key entry once its last handler is removed', async () => {
    const watcher = new InMemoryConfigWatcher();
    const seen: Array<[string, unknown, unknown]> = [];
    const handler = (key: string, oldValue: unknown, newValue: unknown): void => {
      seen.push([key, oldValue, newValue]);
    };
    watcher.watch('feature', handler);
    expect(handlerKeys(watcher)).toEqual(['feature']);

    watcher.unwatch('feature', handler);
    expect(handlerKeys(watcher)).toEqual([]);

    await watcher.set('feature', 'on');
    expect(seen).toEqual([]);
  });

  it('keeps the remaining handlers and the key entry when one of two is removed', async () => {
    const watcher = new InMemoryConfigWatcher();
    const first: string[] = [];
    const second: string[] = [];
    const a = (key: string, _oldValue: unknown, newValue: unknown): void => {
      first.push(`${key}=${String(newValue)}`);
    };
    const b = (key: string, _oldValue: unknown, newValue: unknown): void => {
      second.push(`${key}=${String(newValue)}`);
    };
    watcher.watch('mode', a);
    watcher.watch('mode', b);

    watcher.unwatch('mode', a);
    expect(handlerKeys(watcher)).toEqual(['mode']);
    await watcher.set('mode', 'fast');
    expect(first).toEqual([]);
    expect(second).toEqual(['mode=fast']);

    watcher.unwatch('mode', b);
    expect(handlerKeys(watcher)).toEqual([]);
  });
});
