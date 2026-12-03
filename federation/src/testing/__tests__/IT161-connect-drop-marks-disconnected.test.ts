/**
 * IT-161 — a connection_drop on connect() marks the injector disconnected.
 *
 * Contract (docs/testing.md:82): "connection_drop | connect() or emit() rejects;
 * the injector marks itself disconnected." The emit branch set _connected = false;
 * the connect branch threw without it. When connect() was dropped after a previous
 * successful connection, the injector still reported connected=true — so the next
 * emit() went straight to the real sink instead of behaving as disconnected.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { CDCFailureInjector } from '../index';
import { InMemoryCDCSink } from '../../replication/InMemoryCDCSink';

afterEach(() => vi.restoreAllMocks());

describe('IT-161: connect drop marks the injector disconnected', () => {
  it('reports disconnected after a dropped reconnect', async () => {
    const sink = new InMemoryCDCSink();
    const injector = new CDCFailureInjector(sink, [
      { type: 'connection_drop', probability: 0.5, on: 'connect', maxFailures: 1 },
    ]);

    // First draw misses (0.9 >= 0.5): the handshake succeeds and connected=true.
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.9).mockReturnValueOnce(0.1);
    await injector.connect();
    expect(injector.connected).toBe(true);

    // Second draw hits (0.1 < 0.5): the reconnect drops and must mark disconnected.
    await expect(injector.connect()).rejects.toThrow('injected connection failure');
    expect(random).toHaveBeenCalledTimes(2);
    expect(injector.connected).toBe(false);
  });
});
