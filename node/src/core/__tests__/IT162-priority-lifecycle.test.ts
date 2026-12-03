/**
 * IT-162 — lifecycle start/stop follow the documented priority order.
 *
 * Contract (docs/core/provider-registry-api.md:65,71): "Providers are started in
 * priority order (highest first)" and "Providers are stopped in reverse priority
 * order (lowest first)". ProviderRegistry kept lifecycle providers in a Map keyed
 * by providerId and iterated insertion order, discarding the registration
 * priority, so a high-priority provider registered before a low-priority one was
 * started first (correct by accident) but a low-priority provider registered
 * first was also started first (wrong).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { token, ProviderRegistry } from '../provider.js';
import type { IProviderLifecycle } from '../provider.js';
import type { LifecyclePhase } from '../types.js';

class OrderedProvider implements IProviderLifecycle {
  public readonly providerId: string;
  public phase: LifecyclePhase = 'created';

  constructor(
    id: string,
    private _log: string[],
  ) {
    this.providerId = id;
  }

  async start(): Promise<void> {
    this._log.push(`start:${this.providerId}`);
    this.phase = 'started';
  }

  async stop(): Promise<void> {
    this._log.push(`stop:${this.providerId}`);
    this.phase = 'stopped';
  }

  getHealth(): { ok: boolean; message?: string } | null {
    return this.phase === 'started' ? null : { ok: false, message: 'Not started' };
  }
}

describe('IT-162: lifecycle ordering honours priority', () => {
  let registry: ProviderRegistry;

  beforeEach(() => {
    registry = new ProviderRegistry();
  });

  it('starts highest priority first regardless of registration order', async () => {
    const log: string[] = [];
    // Registered low, high, mid — the opposite of the documented start order.
    registry.register(token<unknown>('low'), new OrderedProvider('low', log), { priority: 1 });
    registry.register(token<unknown>('high'), new OrderedProvider('high', log), { priority: 10 });
    registry.register(token<unknown>('mid'), new OrderedProvider('mid', log), { priority: 5 });

    await registry.start();

    expect(log).toEqual(['start:high', 'start:mid', 'start:low']);
  });

  it('stops lowest priority first regardless of registration order', async () => {
    const log: string[] = [];
    registry.register(token<unknown>('low'), new OrderedProvider('low', log), { priority: 1 });
    registry.register(token<unknown>('high'), new OrderedProvider('high', log), { priority: 10 });
    registry.register(token<unknown>('mid'), new OrderedProvider('mid', log), { priority: 5 });

    await registry.start();
    log.length = 0;
    await registry.stop();

    expect(log).toEqual(['stop:low', 'stop:mid', 'stop:high']);
  });

  it('keeps registration order when priorities tie (CONTROL)', async () => {
    const log: string[] = [];
    registry.register(token<unknown>('a'), new OrderedProvider('a', log), { priority: 0 });
    registry.register(token<unknown>('b'), new OrderedProvider('b', log), { priority: 0 });

    await registry.start();

    expect(log).toEqual(['start:a', 'start:b']);
  });
});
