/**
 * IT-307 — a peer that is not listening yet is not a dead peer
 *
 * `createPeerCircuitBreaker` was constructed with `volumeThreshold: 1`, which is
 * the sample-size floor opossum uses to decide *whether* it may judge at all.
 * One is not a floor: the first failure in a 30-second window is 100 % failures
 * over a sample of one, so a single `ECONNREFUSED` — the answer a peer that has
 * not opened its listener yet gives — tripped the breaker for its full
 * `resetTimeout`. `ConnectionPool.getConnection` reads `isOpen` and fast-fails,
 * and the transport's 500 ms health check reaches its peer through exactly that
 * call, so the one path that could have repaired the link was the one the
 * breaker closed. Heartbeats are dropped while a peer's frame buffer is
 * non-empty (`_doSendFrame`), so the follower heard nothing, called an election,
 * and the 20 entries the leader had appended but not committed were truncated.
 *
 * Acceptance Criteria:
 *   AC-307.1  a single refused dial leaves the breaker closed
 *   AC-307.2  refusals alone never open it — twenty in a row stay closed
 *   AC-307.3  a timeout is still counted, and still opens the breaker at the floor
 *   AC-307.4  the floor is configurable, and raising it defers the trip
 *   AC-307.5  after a refusal the next ask dials again instead of fast-failing
 */

import { describe, it, expect, vi } from 'vitest';
import { ConnectionPool, type ConnectionPoolConfig } from '../../consensus/transport/ConnectionPool';

const poolOf = (overrides: Partial<ConnectionPoolConfig> = {}): ConnectionPool => {
  const config: ConnectionPoolConfig = {
    nodeId: 1,
    peers: [
      { id: 2, host: '127.0.0.1', port: 5002 },
      { id: 3, host: '127.0.0.1', port: 5003 },
    ],
    tls: { cert: Buffer.from('cert'), key: Buffer.from('key'), ca: Buffer.from('ca') },
    connectTimeoutMs: 200,
    initialRetryMs: 10,
    maxRetryMs: 100,
    ...overrides,
  };
  return new ConnectionPool(config);
};

const refusal = (): NodeJS.ErrnoException =>
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5002'), { code: 'ECONNREFUSED' });

const timeout = (): Error => new Error('Connection timeout to 127.0.0.1:5002 (200ms)');

interface Probe {
  readonly pool: ConnectionPool;
  readonly dials: { count: number };
  readonly isOpen: (peerId: number) => boolean;
}

/** A pool whose dials fail with `error()`, and whose retry loop is observed, not run. */
function probe(failWith: () => Error, overrides: Partial<ConnectionPoolConfig> = {}): Probe {
  const pool = poolOf(overrides);
  const dials = { count: 0 };
  vi.spyOn(pool as unknown as { _createTLSSocket: () => Promise<never> }, '_createTLSSocket').mockImplementation(
    async () => {
      dials.count += 1;
      throw failWith();
    },
  );
  // The retry would re-enter `_connect` behind the assertion's back; the wiring of
  // retry-to-breaker is what `_scheduleRetry`'s own cases cover.
  vi.spyOn(pool as unknown as { _scheduleRetry: () => void }, '_scheduleRetry').mockImplementation(() => {});
  const isOpen = (peerId: number): boolean => {
    const breakers = (pool as unknown as { _circuitBreakers: Map<number, { isOpen: boolean }> })._circuitBreakers;
    return breakers.get(peerId)?.isOpen ?? false;
  };
  return { pool, dials, isOpen };
}

async function ask(probeRef: Probe): Promise<void> {
  try {
    await probeRef.pool.getConnection(2);
  } catch {
    // The refusal is the fixture; the assertion is what the breaker did with it.
  }
}

describe('IT-307 — the breaker must not read a closed port as a dead peer', () => {
  it('AC-307.1: one refused dial leaves the breaker closed', async () => {
    const p = probe(refusal);

    await ask(p);

    expect(p.dials.count).toBe(1);
    expect(p.isOpen(2)).toBe(false);
    await p.pool.stop();
  });

  it('AC-307.2: twenty refusals in a row never open it', async () => {
    const p = probe(refusal);

    for (let i = 0; i < 20; i += 1) await ask(p);

    expect(p.dials.count).toBe(20);
    expect(p.isOpen(2)).toBe(false);
    await p.pool.stop();
  });

  it('AC-307.3: a timeout is still counted, and still opens at the floor', async () => {
    const p = probe(timeout);

    // Five is the floor that replaces one: four are not enough to judge.
    for (let i = 0; i < 4; i += 1) await ask(p);
    expect(p.isOpen(2)).toBe(false);

    await ask(p);
    expect(p.isOpen(2)).toBe(true);
    await p.pool.stop();
  });

  it('AC-307.4: the floor is configurable, and raising it defers the trip', async () => {
    const p = probe(timeout, { circuitBreaker: { volumeThreshold: 10 } });

    for (let i = 0; i < 9; i += 1) await ask(p);
    expect(p.isOpen(2)).toBe(false);

    await ask(p);
    expect(p.isOpen(2)).toBe(true);
    await p.pool.stop();
  });

  it('AC-307.5: after a refusal the next ask dials again instead of fast-failing', async () => {
    const p = probe(refusal);

    await ask(p);
    await ask(p);

    expect(p.dials.count).toBe(2);
    await p.pool.stop();
  });
});
