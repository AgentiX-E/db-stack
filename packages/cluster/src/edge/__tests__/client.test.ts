/**
 * The client, against real sockets.
 *
 * Every case here is a behaviour a naive client gets wrong in production:
 * multiplexing two requests on one connection, following a leader hint exactly
 * once, refusing an unreachable upstream by name instead of by timeout, and
 * surviving a connection that is torn down and rebuilt.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { FramedClient } from '../client';
import { EdgeError } from '../errors';
import { send, startWireServer, type WireServer } from './wire-server';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
});

function track<T extends { close: () => Promise<void> | void }>(resource: T): T {
  cleanup.push(() => resource.close());
  return resource;
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return error instanceof EdgeError ? error.code : `NOT_EDGE_ERROR:${String(error)}`;
  }
  return 'NO_THROW';
}

describe('FramedClient', () => {
  it('returns the data half of a successful response', async () => {
    const server = track(
      await startWireServer((message, socket) =>
        send(socket, { id: message['id'], ok: true, data: { echo: message['cmd'] } }),
      ),
    );
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 2_000 }));
    await expect(client.request('health')).resolves.toEqual({ echo: 'health' });
  });

  it('turns an error frame into an EdgeError with its code and hints', async () => {
    const server = track(
      await startWireServer((message, socket) =>
        send(socket, {
          id: message['id'],
          ok: false,
          error: 'E_NOT_LEADER',
          detail: 'follow me',
          leaderId: 'a2',
        }),
      ),
    );
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 2_000 }));
    await expect(client.request('apply', { key: 'k' })).rejects.toMatchObject({
      code: 'E_NOT_LEADER',
      message: 'follow me',
      hints: { leaderId: 'a2' },
    });
  });

  it('follows a leader hint once and serves the retry from the new port', async () => {
    const leader = track(
      await startWireServer((message, socket) => send(socket, { id: message['id'], ok: true, data: { at: 'leader' } })),
    );
    const follower = track(
      await startWireServer((message, socket) =>
        send(socket, {
          id: message['id'],
          ok: false,
          error: 'E_NOT_LEADER',
          detail: 'go to leader',
          leaderPort: leader.port,
          leaderId: 'a1',
        }),
      ),
    );
    const client = track(new FramedClient({ port: follower.port, requestTimeoutMs: 2_000 }));
    await expect(client.request('apply')).resolves.toEqual({ at: 'leader' });
    expect(client.stats().redirects).toBe(1);
    expect(client.port).toBe(leader.port);
  });

  it('refuses instead of ping-ponging when two peers each claim the other leads', async () => {
    let a: WireServer | null = null;
    let b: WireServer | null = null;
    a = track(
      await startWireServer((message, socket) =>
        send(socket, { id: message['id'], ok: false, error: 'E_NOT_LEADER', detail: 'b', leaderPort: b?.port }),
      ),
    );
    b = track(
      await startWireServer((message, socket) =>
        send(socket, { id: message['id'], ok: false, error: 'E_NOT_LEADER', detail: 'a', leaderPort: a?.port }),
      ),
    );
    const client = track(new FramedClient({ port: a.port, requestTimeoutMs: 2_000 }));
    expect(await codeOf(client.request('apply'))).toBe('E_NOT_LEADER');
    expect(client.stats().redirects).toBe(1);
  });

  it('reports an unreachable upstream as E_UPSTREAM_UNAVAILABLE, not as a timeout', async () => {
    // A port that was just released: nothing is listening on it.
    const probe = await startWireServer(() => undefined);
    const port = probe.port;
    await probe.close();
    const client = track(
      new FramedClient({ port, requestTimeoutMs: 400, connectTimeoutMs: 100, reconnect: { maxAttempts: 2 } }),
    );
    expect(await codeOf(client.request('health'))).toBe('E_UPSTREAM_UNAVAILABLE');
  });

  it('gives up with E_TIMEOUT when the upstream accepts but never answers', async () => {
    const server = track(await startWireServer(() => undefined));
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 150 }));
    expect(await codeOf(client.request('health'))).toBe('E_TIMEOUT');
  });

  it('multiplexes many requests on one connection and matches answers by id', async () => {
    const server = track(
      await startWireServer(async (message, socket) => {
        // Answer in reverse arrival order: the client must not assume FIFO.
        await new Promise((resolve) => setTimeout(resolve, Number(message['waitMs'] ?? 0)));
        send(socket, { id: message['id'], ok: true, data: message['n'] });
      }),
    );
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 5_000 }));
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, index) => client.request('query', { n: index, waitMs: 20 - index })),
    );
    expect(answers).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(server.connections()).toBe(1);
  });

  it('ignores a response frame nobody is waiting for', async () => {
    const server = track(
      await startWireServer((message, socket) => {
        send(socket, { id: 9_999, ok: true, data: 'unsolicited' });
        send(socket, { id: message['id'], ok: true, data: 'real' });
      }),
    );
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 2_000 }));
    await expect(client.request('health')).resolves.toBe('real');
  });

  it('ignores a response that is not an object and one whose id is not a number', async () => {
    const server = track(
      await startWireServer((message, socket) => {
        send(socket, null);
        send(socket, { id: 'not-a-number', ok: true, data: 'wrong' });
        send(socket, { id: message['id'], ok: true, data: 'right' });
      }),
    );
    // No explicit deadline: the default is the one an operator gets when they do
    // not think about it, so it is the one that has to work.
    const client = track(new FramedClient({ port: server.port }));
    await expect(client.request('health')).resolves.toBe('right');
  });

  it('keeps the code as the message when a refusal carries no detail, and coerces a non-string code', async () => {
    let call = 0;
    const server = track(
      await startWireServer((message, socket) => {
        call += 1;
        send(
          socket,
          call === 1
            ? { id: message['id'], ok: false, error: 'E_NOT_LEADER' }
            : { id: message['id'], ok: false, error: 42 },
        );
      }),
    );
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 2_000 }));
    await expect(client.request('apply')).rejects.toMatchObject({
      code: 'E_NOT_LEADER',
      message: 'E_NOT_LEADER',
      hints: {},
    });
    await expect(client.request('apply')).rejects.toMatchObject({ code: 'E_PROTOCOL' });
  });

  it('discards a late answer to a request that already timed out', async () => {
    let first = true;
    const server = track(
      await startWireServer(async (message, socket) => {
        if (first) {
          first = false;
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        send(socket, { id: message['id'], ok: true, data: 'late' });
      }),
    );
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 60 }));
    expect(await codeOf(client.request('health'))).toBe('E_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A fresh request still works: the late answer did not poison the stream.
    const fresh = track(new FramedClient({ port: server.port, requestTimeoutMs: 1_000 }));
    await expect(fresh.request('health')).resolves.toBe('late');
  });

  it('shares one reconnect attempt between callers that notice the drop together', async () => {
    const first = await startWireServer((message, socket) => send(socket, { id: message['id'], ok: true, data: 1 }));
    const port = first.port;
    const client = track(new FramedClient({ port, requestTimeoutMs: 3_000, reconnect: { backoffMs: 5 } }));
    await client.request('health');
    await first.close();
    // Let the close propagate so the next requests see a dead socket.
    await new Promise((resolve) => setTimeout(resolve, 30));

    const restarted = track(
      await startWireServer((message, socket) => send(socket, { id: message['id'], ok: true, data: 2 }), port),
    );
    const answers = await Promise.all(Array.from({ length: 8 }, () => client.request('health')));
    expect(answers).toEqual(Array.from({ length: 8 }, () => 2));
    expect(restarted.connections()).toBe(1);
  });

  it('refuses every pending request when the connection drops', async () => {
    const server = track(
      await startWireServer((_message, socket) => {
        socket.destroy();
      }),
    );
    const client = track(
      new FramedClient({ port: server.port, requestTimeoutMs: 1_000, reconnect: { enabled: false } }),
    );
    expect(await codeOf(client.request('health'))).toBe('E_UPSTREAM_UNAVAILABLE');
  });

  it('refuses pending work when the peer sends bytes that are not a frame', async () => {
    const server = track(
      await startWireServer((_message, socket) => {
        const body = Buffer.from('{not json', 'utf8');
        const header = Buffer.allocUnsafe(4);
        header.writeUInt32BE(body.length, 0);
        socket.write(Buffer.concat([header, body]));
      }),
    );
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 1_000 }));
    expect(await codeOf(client.request('health'))).toBe('E_PROTOCOL');
  });

  it('refuses a request whose own frame exceeds the ceiling, without using the socket', async () => {
    const server = track(await startWireServer(() => undefined));
    const client = track(new FramedClient({ port: server.port, requestTimeoutMs: 2_000 }));
    expect(await codeOf(client.request('apply', { blob: 'x'.repeat(16 * 1024 * 1024 + 64) }))).toBe(
      'E_FRAME_TOO_LARGE',
    );
  });

  it('refuses after close, and reports a closed client', async () => {
    const server = track(
      await startWireServer((message, socket) => send(socket, { id: message['id'], ok: true, data: 1 })),
    );
    const client = new FramedClient({ port: server.port, requestTimeoutMs: 500 });
    await client.request('health');
    client.close();
    expect(await codeOf(client.request('health'))).toBe('E_UPSTREAM_UNAVAILABLE');
    expect(client.stats().connected).toBe(false);
  });

  it('refuses a request whose dial finished after close, and leaves no live socket', async () => {
    const server = track(
      await startWireServer((_message, socket) => send(socket, { id: 1, ok: true, data: 'served' })),
    );
    const client = new FramedClient({ port: server.port, requestTimeoutMs: 2_000 });

    // The dial starts synchronously and cannot complete before this call returns;
    // closing here is therefore the exact race the client has to survive.
    const pending = client.request('health');
    client.close();

    await expect(pending).rejects.toMatchObject({
      code: 'E_UPSTREAM_UNAVAILABLE',
      message: expect.stringContaining('closed while connecting'),
    });
    expect(client.stats().connected).toBe(false);
    // The socket the dial produced was destroyed rather than left to outlive the
    // client that owns it; the peer saw a connection it never got a frame on.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.connections()).toBe(1);
  });

  it('reports its initial state before any request', async () => {
    const client = new FramedClient({ port: 1, requestTimeoutMs: 100 });
    expect(client.stats()).toEqual({
      connected: false,
      targetPort: 1,
      redirects: 0,
      reconnectAttempts: 0,
      inFlight: 0,
    });
    client.close();
  });
});
