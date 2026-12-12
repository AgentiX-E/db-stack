/**
 * E2E — the connect timeout, reached by a peer that actually drops the SYN.
 *
 * Why this needs a process and not a stub
 * ---------------------------------------
 * `FramedClient.openSocket` arms a timer because a TCP connect can hang: the SYN
 * leaves, nothing comes back, and no amount of waiting produces an answer. Every
 * ordinary listener resolves that branch the other way — it accepts or it refuses
 * a SYN immediately — so the branch is unreachable against a well-behaved peer,
 * and a test that faked a hang would be measuring the fake.
 *
 * `blackhole.mjs` produces the real condition without privileges: it listens with
 * a one-deep accept queue and then freezes its event loop, so the kernel completes
 * a couple of handshakes, parks them, and drops every later SYN. The client then
 * sees exactly what a firewalled peer produces.
 *
 * Acceptance criteria:
 *   AC-T1  a dial into a dropping peer is refused as unreachable, not left hanging
 *   AC-T2  the refusal names the connect timeout and counts its attempts
 *   AC-T3  a refused port is distinguishable from a dropped one by latency alone
 *   AC-T4  a timed-out dial leaves no request in flight and no socket behind
 */

import { afterAll, describe, expect, it } from 'vitest';
import net from 'node:net';

import { FramedClient } from '@agentix-e/db-cluster/edge';

import { getFreePorts, spawnBlackhole, type ChildNode } from '../harness/support';

const children: ChildNode[] = [];
const held: net.Socket[] = [];

afterAll(() => {
  for (const socket of held.splice(0)) socket.destroy();
  // SIGKILL is the only signal that reaches this peer: `blackhole.mjs` freezes its own
  // event loop with `Atomics.wait` the moment it listens, which is precisely the
  // condition under test, so no stop handler and no exit hook can run. That is why it
  // is one of the two entries in `UNMEASURED` rather than a coverage number.
  for (const child of children) {
    if (!child.exited) {
      try {
        child.process.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
  }
});

/** Dial once. Resolves with the socket, or null if the SYN went unanswered. */
function dial(port: number, timeoutMs: number): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/**
 * Fill the accept queue until a dial stops completing.
 *
 * The queue's depth is a kernel detail (`backlog + 1`, plus whatever the scheduler
 * had already drained), so it is discovered rather than assumed: dial until one
 * hangs, and keep every socket that connected so the queue stays full.
 */
async function fillUntilDropping(port: number): Promise<net.Socket[]> {
  const sockets: net.Socket[] = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const socket = await dial(port, 600);
    if (socket === null) break;
    sockets.push(socket);
  }
  return sockets;
}

describe('a connect that is never answered', () => {
  it('AC-T1..T2: is refused as unreachable, naming the timeout and the attempt count', async () => {
    const [port] = await getFreePorts(1);
    const hole = spawnBlackhole(port!, 1);
    children.push(hole);
    await hole.waitForType('ready', 60_000);

    const filled = await fillUntilDropping(port!);
    held.push(...filled);
    // Without a full queue the next dial would be accepted and the case would be
    // testing nothing; failing here states that instead of silently passing.
    expect(filled.length).toBeGreaterThan(0);

    const client = new FramedClient({
      port: port!,
      connectTimeoutMs: 400,
      requestTimeoutMs: 20_000,
      // One attempt: the point is to observe the timeout, not the retry loop.
      reconnect: { enabled: false },
    });

    const startedAt = Date.now();
    const error = (await client.request('health').catch((thrown: unknown) => thrown)) as {
      code?: string;
      message?: string;
    };
    const elapsedMs = Date.now() - startedAt;

    expect(error.code).toBe('E_UPSTREAM_UNAVAILABLE');
    expect(error.message).toContain('timed out');
    expect(error.message).toContain('after 1 attempt(s)');
    // The wait is the evidence: a refused port answers in single-digit
    // milliseconds, and nothing but the connect timer produces 400 ms here.
    expect(elapsedMs).toBeGreaterThanOrEqual(350);
    expect(elapsedMs).toBeLessThan(10_000);

    client.close();
  });

  it('AC-T3: a refused port is distinguishable from a dropped one by latency', async () => {
    const [port] = await getFreePorts(1);
    // Nothing is listening: the kernel answers with RST, immediately.
    const client = new FramedClient({ port: port!, connectTimeoutMs: 400, reconnect: { enabled: false } });

    const startedAt = Date.now();
    const error = (await client.request('health').catch((thrown: unknown) => thrown)) as {
      code?: string;
      message?: string;
    };
    const elapsedMs = Date.now() - startedAt;

    expect(error.code).toBe('E_UPSTREAM_UNAVAILABLE');
    // Refused, not timed out: the message carries the kernel's reason, and the
    // answer arrives without waiting for the timer.
    expect(error.message).not.toContain('timed out');
    expect(elapsedMs).toBeLessThan(350);
    client.close();
  });

  it('AC-T2: retries are bounded by the configured attempt count', async () => {
    const [port] = await getFreePorts(1);
    const hole = spawnBlackhole(port!, 1);
    children.push(hole);
    await hole.waitForType('ready', 60_000);
    held.push(...(await fillUntilDropping(port!)));

    const client = new FramedClient({
      port: port!,
      connectTimeoutMs: 250,
      requestTimeoutMs: 20_000,
      reconnect: { enabled: true, maxAttempts: 2, backoffMs: 10 },
    });

    const error = (await client.request('health').catch((thrown: unknown) => thrown)) as { message?: string };
    // Two attempts, each with its own timeout: a retry policy that ignored the
    // attempt count would keep dialling until the request deadline.
    expect(error.message).toContain('after 2 attempt(s)');
    expect(client.stats().reconnectAttempts).toBe(2);
    client.close();
  });

  it('AC-T4: a timed-out dial leaves nothing in flight and no socket behind', async () => {
    const [port] = await getFreePorts(1);
    const hole = spawnBlackhole(port!, 1);
    children.push(hole);
    await hole.waitForType('ready', 60_000);
    held.push(...(await fillUntilDropping(port!)));

    const client = new FramedClient({
      port: port!,
      connectTimeoutMs: 200,
      requestTimeoutMs: 20_000,
      reconnect: { enabled: false },
    });
    await client.request('health').catch(() => undefined);

    const stats = client.stats();
    expect(stats.inFlight).toBe(0);
    expect(stats.connected).toBe(false);
    client.close();
  });
});
