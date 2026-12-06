/**
 * RaftGroupManager — monotonic PG-pool idle cleanup regression.
 *
 * `_cleanPgClientPool` decides to close a pooled connection with
 * `now - entry.lastUsed > 30_000`, while every `lastUsed` stamp came from
 * `Date.now()`. A wall-clock step backwards makes that duration negative, so an
 * idle connection is never reclaimed during operation — the cleanup timer is
 * the only path that closes it before `stop()`. The stamps and the decision
 * that reads them must live in one clamped clock domain.
 *
 * The source below is injected through the constructor's clock option; no host
 * clock or timer is moved. It starts one minute ahead of the host clock so a
 * raw `Date.now()` decision read sees a negative age — the exact defect.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RaftGroupManager } from './RaftGroupManager';
import { createMonotonicClock, type MonotonicClock } from '../helpers/MonotonicClock';

const calls = vi.hoisted(() => ({ end: vi.fn() }));

// The optional `pg` dependency is faked at the seam the production code loads
// it through, so no real socket is opened and nothing under node_modules is
// rewritten.
vi.mock('./pgClient', () => ({
  loadPgClientConstructor: () =>
    class FakePgClient {
      on(): void {}
      connect(): Promise<void> {
        return Promise.resolve();
      }
      query(): Promise<unknown> {
        return Promise.resolve({ rows: [] });
      }
      end(): Promise<void> {
        calls.end();
        return Promise.resolve();
      }
    },
}));

const PORT = 6000;
const LOCAL_PORT = 5432;
const IDLE_MS = 30_000;
/** Ahead of the host clock: a raw `Date.now()` decision sees a negative age. */
const T0 = Date.now() + 60_000;

function makeManager(clock?: MonotonicClock): RaftGroupManager {
  return new RaftGroupManager(null, 100, undefined, undefined, { clock });
}

describe('RaftGroupManager — PG pool idle cleanup under a backwards clock', () => {
  let t: number;
  let clock: MonotonicClock;
  let mgr: RaftGroupManager;

  beforeEach(() => {
    calls.end.mockReset();
    t = T0;
    clock = createMonotonicClock(() => t);
    mgr = makeManager(clock);
  });

  afterEach(async () => {
    await mgr.stop();
  });

  it('closes an idle PG connection after the source steps backwards', () => {
    const client = { end: vi.fn().mockResolvedValue(undefined) };
    (mgr as any).pgClientPool.set(PORT, { client, lastUsed: clock.now() });
    (mgr as any).pgPoolConnected.add(PORT);

    // Let the clamped source cross the idle threshold, then step far back below
    // the original anchor. The watermark must remember the crossing.
    t = T0 + IDLE_MS + 1_000;
    expect(clock.now()).toBe(t);
    t = T0 - 600_000;
    expect(clock.now()).toBe(T0 + IDLE_MS + 1_000);

    (mgr as any)._cleanPgClientPool();

    expect(client.end).toHaveBeenCalledTimes(1);
    expect((mgr as any).pgClientPool.size).toBe(0);
    expect((mgr as any).pgPoolConnected.size).toBe(0);
  });

  it('stamps a pooled connection from the injected clock when it is first used', async () => {
    mgr.setPgPorts(LOCAL_PORT, { 2: PORT });
    (mgr as any).groups.set(1, { getLeader: async () => 2, propose: vi.fn(), stop: vi.fn() });

    await (mgr as any)._execOnLeader(1, { data: { sql: 'SELECT 1' } });

    const entry = (mgr as any).pgClientPool.get(PORT);
    expect(entry).toBeDefined();
    expect(entry.lastUsed).toBe(T0);
  });

  it('guard: closes an idle connection with the default host clock', () => {
    const defaultMgr = new RaftGroupManager(null);
    const client = { end: vi.fn().mockResolvedValue(undefined) };
    (defaultMgr as any).pgClientPool.set(PORT, { client, lastUsed: Date.now() - 60_000 });
    (defaultMgr as any).pgPoolConnected.add(PORT);

    (defaultMgr as any)._cleanPgClientPool();

    expect(client.end).toHaveBeenCalledTimes(1);
    expect((defaultMgr as any).pgClientPool.size).toBe(0);
  });
});
