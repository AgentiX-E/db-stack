/**
 * IT-380 — fault ids and boundary copies in `InMemoryChaosEngine`.
 *
 * The v0.1 engine generated a fault id internally and returned nothing, so the
 * id `resolve` expected could never be obtained. `inject` now returns that id,
 * and every read hands back a copy of the stored fault. These cases pin the
 * id's shape and ordering, that `resolve` removes the named fault only, and
 * that neither callers nor readers can rewrite what the engine keeps.
 */
import { describe, it, expect } from 'vitest';
import { InMemoryChaosEngine } from '../impl/InMemoryChaosEngine.js';
import type { ChaosFault } from '../interfaces/types.js';

describe('IT-380: InMemoryChaosEngine fault ids', () => {
  it('returns sequential positive ids in the fault-<n>-<timestamp> shape', async () => {
    const engine = new InMemoryChaosEngine();
    const first = await engine.inject({ type: 'latency', target: 'db-1', durationMs: 100 });
    const second = await engine.inject({ type: 'error', target: 'db-2', durationMs: 200 });

    expect(first).toMatch(/^fault-\d+-\d+$/);
    expect(second).toMatch(/^fault-\d+-\d+$/);
    expect(first).not.toBe(second);

    const counter = (id: string) => Number(id.split('-')[1]);
    expect(counter(first)).toBeGreaterThan(0);
    expect(counter(second)).toBe(counter(first) + 1);
  });

  it('removes only the resolved fault from the active set while keeping history', async () => {
    const engine = new InMemoryChaosEngine();
    const firstId = await engine.inject({ type: 'latency', target: 'db-1', durationMs: 100 });
    const secondId = await engine.inject({ type: 'error', target: 'db-2', durationMs: 200 });

    await engine.resolve(firstId);

    const active = engine.getActiveFaults();
    expect(active).toHaveLength(1);
    expect(active[0]!.target).toBe('db-2');
    expect(engine.getHistory()).toHaveLength(2);
    expect(secondId).not.toBe(firstId);

    await engine.resolve(secondId);
    expect(engine.getActiveFaults()).toEqual([]);
    expect(engine.getHistory()).toHaveLength(2);
  });
});

describe('IT-380: InMemoryChaosEngine boundary copies', () => {
  it('copies nested config on inject and on every read', async () => {
    const engine = new InMemoryChaosEngine();
    const fault: ChaosFault = {
      type: 'resource_exhaustion',
      target: 'memory-pool',
      durationMs: 30000,
      config: { limit: '2GB' },
    };
    await engine.inject(fault);

    fault.target = 'rewritten-input';
    fault.config!.limit = '1MB';

    const active = engine.getActiveFaults()[0]!;
    expect(active.target).toBe('memory-pool');
    expect(active.config).toEqual({ limit: '2GB' });
    expect(active.config).not.toBe(fault.config);

    active.target = 'rewritten-active';
    active.config!.limit = '0';
    expect(engine.getActiveFaults()[0]!.target).toBe('memory-pool');
    expect(engine.getActiveFaults()[0]!.config).toEqual({ limit: '2GB' });

    const history = engine.getHistory()[0]!;
    history.target = 'rewritten-history';
    history.config!.limit = 'nope';
    expect(engine.getHistory()).toHaveLength(1);
    expect(engine.getHistory()[0]!.target).toBe('memory-pool');
    expect(engine.getHistory()[0]!.config).toEqual({ limit: '2GB' });
  });

  it('keeps a fault without config free of the config property', async () => {
    const engine = new InMemoryChaosEngine();
    await engine.inject({ type: 'crash', target: 'node-1', durationMs: 0 });

    expect(Object.hasOwn(engine.getActiveFaults()[0]!, 'config')).toBe(false);
    expect(Object.hasOwn(engine.getHistory()[0]!, 'config')).toBe(false);
  });
});
