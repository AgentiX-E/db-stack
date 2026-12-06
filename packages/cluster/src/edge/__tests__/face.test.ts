/**
 * The face, end to end: a real face process in front of a real host, driven by a
 * real client over TCP.
 *
 * The two burst cases are the point of the whole design. With no queue the face
 * refuses the excess by name and the four hundred and eighty-fourth caller
 * learns why; with a queue it absorbs the burst and every caller succeeds. Both
 * sides of the comparison are asserted, because "it worked" without "and it
 * refused the right thing when it could not" is not a contract.
 */

import { afterEach, describe, expect, it } from 'vitest';

import net from 'node:net';

import { FramedClient } from '../client';
import { EdgeError } from '../errors';
import { FrameFace } from '../face';
import { encodeFrame, FrameDecoder } from '../framing';
import { FrameHost, type FrameCommandPort, type FrameCommandRequest } from '../host';
import { delay } from './wire-server';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
});

interface CountingPort {
  port: FrameCommandPort;
  indices(): number[];
  overlap(): number;
}

/**
 * A state owner double with real behaviour: it assigns a position on entry,
 * holds the call for a moment, and never assigns the same position twice.
 */
function countingPort(holdMs = 1): CountingPort {
  let next = 0;
  let current = 0;
  let peak = 0;
  const issued: number[] = [];
  return {
    port: {
      health: () => ({ alive: true }),
      role: () => ({ role: 'leader' }),
      apply: async (_request: FrameCommandRequest) => {
        const index = ++next;
        issued.push(index);
        current += 1;
        if (current > peak) peak = current;
        try {
          if (holdMs > 0) await delay(holdMs);
          return { index, term: 1, position: `dc-a|${index}` };
        } finally {
          current -= 1;
        }
      },
      applyBatch: () => ({ index: next, count: 0 }),
      query: () => ({ value: null }),
      verdict: () => ({ allowed: true }),
      position: () => ({ formatted: 'dc-a|0' }),
      snapshot: () => ({ bytes: 0 }),
    },
    indices: () => [...issued],
    overlap: () => peak,
  };
}

/** A state owner that actually stores values, to prove the face caches nothing. */
function statefulPort(): FrameCommandPort {
  const state = new Map<string, string>();
  return {
    health: () => ({ alive: true }),
    role: () => ({ role: 'leader' }),
    apply: (request) => {
      state.set(String(request['key']), String(request['value']));
      return { index: state.size, term: 1 };
    },
    applyBatch: () => ({ index: state.size, count: 0 }),
    query: (request) => ({ value: state.get(String(request['key'])) ?? null }),
    verdict: () => ({ allowed: true }),
    position: () => ({ formatted: 'dc-a|0' }),
    snapshot: () => ({ bytes: 0 }),
  };
}

async function hostOf(port: FrameCommandPort): Promise<FrameHost> {
  const host = new FrameHost(port, { listen: { host: '127.0.0.1', port: 0 } });
  await host.listen();
  cleanup.push(() => host.close());
  return host;
}

async function faceAt(
  upstreamPort: number,
  queue: { maxQueueDepth?: number; overflowPolicy?: 'reject' | 'shed-oldest' } = {},
  requestTimeoutMs = 20_000,
): Promise<FrameFace> {
  const face = new FrameFace({
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { host: '127.0.0.1', port: upstreamPort },
    requestTimeoutMs,
    queue,
  });
  await face.listen();
  cleanup.push(() => face.close());
  return face;
}

function faceOf(
  host: FrameHost,
  queue: Parameters<typeof faceAt>[1] = {},
  requestTimeoutMs = 20_000,
): Promise<FrameFace> {
  return faceAt(host.port, queue, requestTimeoutMs);
}

function clientOf(port: number, requestTimeoutMs = 20_000): FramedClient {
  const client = new FramedClient({ port, requestTimeoutMs });
  cleanup.push(() => client.close());
  return client;
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return error instanceof EdgeError ? error.code : `NOT_EDGE_ERROR:${String(error)}`;
  }
  return 'NO_THROW';
}

describe('FrameFace', () => {
  it('forwards a command and returns the state owner’s answer', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = await faceOf(host);
    const client = clientOf(face.port);
    await expect(client.request('apply', { key: 'k', value: 'v' })).resolves.toEqual({
      index: 1,
      term: 1,
      position: 'dc-a|1',
    });
    expect(face.stats().served).toBe(1);
  });

  it('absorbs a 500-request burst with a queue: no refusals and a bounded window', async () => {
    const counting = countingPort(1);
    const host = await hostOf(counting.port);
    const face = await faceOf(host, { maxQueueDepth: 4096 });
    const client = clientOf(face.port);

    const answers = await Promise.all(
      Array.from({ length: 500 }, (_, index) => client.request<{ index: number }>('apply', { key: `k${index}` })),
    );

    const stats = face.stats();
    expect(stats.rejected).toBe(0);
    expect(stats.served).toBe(500);
    // The window is the pipeline's ceiling, not the burst size.
    expect(stats.maxObservedInFlight).toBeLessThanOrEqual(16);
    expect(counting.overlap()).toBeLessThanOrEqual(16);
    // …and it is genuinely used: a serialised face would report 1.
    expect(counting.overlap()).toBeGreaterThan(1);
    // Every request was applied exactly once.
    const indices = answers.map((answer) => answer.index).sort((a, b) => a - b);
    expect(indices).toEqual(Array.from({ length: 500 }, (_, index) => index + 1));
  });

  it('refuses the excess by name when there is nowhere to queue it', async () => {
    const host = await hostOf(countingPort(5).port);
    const face = await faceOf(host, { maxQueueDepth: 0 });
    const client = clientOf(face.port);

    const results = await Promise.allSettled(
      Array.from({ length: 200 }, (_, index) => client.request('apply', { key: `k${index}` })),
    );
    const refused = results.filter((result) => result.status === 'rejected');
    const accepted = results.filter((result) => result.status === 'fulfilled');

    expect(refused.length).toBeGreaterThan(0);
    expect(accepted.length + refused.length).toBe(200);
    for (const result of refused) {
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(EdgeError);
      expect(((result as PromiseRejectedResult).reason as EdgeError).code).toBe('E_PIPELINE_FULL');
    }
    expect(face.stats().maxObservedInFlight).toBeLessThanOrEqual(16);
    expect(face.stats().rejected).toBe(refused.length);
  });

  it('sheds the oldest queued request instead, when told to', async () => {
    const host = await hostOf(countingPort(50).port);
    const face = await faceOf(host, { maxQueueDepth: 1, overflowPolicy: 'shed-oldest' });
    const client = clientOf(face.port);

    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, index) => client.request('apply', { key: `k${index}` })),
    );
    const refused = results.filter((result) => result.status === 'rejected');
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.length).toBeLessThan(40);
    expect(face.stats().maxObservedInFlight).toBeLessThanOrEqual(16);
  });

  it('refuses with E_UPSTREAM_UNAVAILABLE and stays alive when the state owner is gone', async () => {
    const host = new FrameHost(countingPort(0).port, { listen: { host: '127.0.0.1', port: 0 } });
    await host.listen();
    const deadPort = host.port;
    await host.close();

    const face = await faceAt(deadPort, {}, 400);
    const client = clientOf(face.port, 5_000);

    expect(await codeOf(client.request('apply', { key: 'k' }))).toBe('E_UPSTREAM_UNAVAILABLE');
    // The face is still serving: a refusal is an answer, not a crash.
    expect(face.stats().upstreamErrors).toBeGreaterThan(0);
    expect(await codeOf(client.request('health'))).toBe('E_UPSTREAM_UNAVAILABLE');
    expect(face.stats().served).toBe(0);
  });

  it('drains: in-flight work finishes, new work is refused with E_FACE_DRAINING', async () => {
    const host = await hostOf(countingPort(150).port);
    const face = await faceOf(host);
    const client = clientOf(face.port);

    const inFlight = client.request('apply', { key: 'slow' });
    while (face.stats().inFlight === 0) await delay(2);

    const drained = await face.drain(20);
    expect(drained.drained).toBe(false);
    expect(await codeOf(client.request('apply', { key: 'late' }))).toBe('E_FACE_DRAINING');

    await expect(inFlight).resolves.toMatchObject({ index: 1 });
    await expect(face.drain(2_000)).resolves.toMatchObject({ drained: true, inFlight: 0 });
  });

  it('releases its port on close so a replacement can bind it', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = new FrameFace({
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: host.port },
    });
    await face.listen();
    const port = face.port;
    await face.close();

    const replacement = new FrameFace({
      listen: { host: '127.0.0.1', port },
      upstream: { host: '127.0.0.1', port: host.port },
    });
    await replacement.listen();
    cleanup.push(() => replacement.close());
    expect(replacement.port).toBe(port);
    await expect(clientOf(port).request('health')).resolves.toEqual({ alive: true });
  });

  it('refuses to listen again once closed, rather than accepting work it cannot forward', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = new FrameFace({
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: host.port },
    });
    await face.listen();
    const port = face.port;
    await face.close();

    // The upstream this face owned is closed with it, so a second bind would
    // accept connections and then refuse every request on them. The refusal
    // belongs at bind time, where an operator can see the cause.
    await expect(face.listen()).rejects.toMatchObject({
      code: 'E_CONFIG_INCONSISTENT',
      message: expect.stringContaining('closed'),
    });
    expect(face.port).toBe(0);

    // The port is genuinely free: a new face takes it and serves.
    const replacement = new FrameFace({
      listen: { host: '127.0.0.1', port },
      upstream: { host: '127.0.0.1', port: host.port },
    });
    await replacement.listen();
    cleanup.push(() => replacement.close());
    await expect(clientOf(port).request('health')).resolves.toEqual({ alive: true });
  });

  it('holds no application state: a write through one face is read through another', async () => {
    const host = await hostOf(statefulPort());
    const first = await faceOf(host);
    const second = await faceOf(host);

    await clientOf(first.port).request('apply', { key: 'order:1', value: 'paid' });
    await expect(clientOf(second.port).request('query', { op: 'get', key: 'order:1' })).resolves.toEqual({
      value: 'paid',
    });
    expect(first.stats().cachedStateEntries).toBe(0);
    expect(second.stats().cachedStateEntries).toBe(0);
  });

  it('passes an unknown command through and relays the host’s refusal', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = await faceOf(host);
    const client = clientOf(face.port);
    expect(await codeOf(client.request('compact'))).toBe('E_UNKNOWN_COMMAND');
    // …and the connection still works afterwards.
    await expect(client.request('health')).resolves.toEqual({ alive: true });
  });

  it('answers a frame that is not an object with E_PROTOCOL', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = await faceOf(host);
    const socket = net.createConnection({ host: '127.0.0.1', port: face.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.write(encodeFrame([1, 2, 3]));
    while (replies.length === 0) await delay(2);
    expect(replies[0]?.['error']).toBe('E_PROTOCOL');
  });

  it('accepts a client it is handed, and does not close it on its own', async () => {
    const host = await hostOf(countingPort(0).port);
    const shared = new FramedClient({ port: host.port, requestTimeoutMs: 2_000 });
    cleanup.push(() => shared.close());
    const face = new FrameFace({
      listen: { host: '127.0.0.1', port: 0 },
      upstream: shared,
    });
    await face.listen();
    cleanup.push(() => face.close());

    await expect(clientOf(face.port).request('apply', { key: 'k' })).resolves.toMatchObject({ index: 1 });
    await face.close();
    // The face was given the client; closing the face must not close it.
    await expect(shared.request('health')).resolves.toEqual({ alive: true });
  });

  it('answers a byte stream that is not a frame and hangs up', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = await faceOf(host);
    const socket = net.createConnection({ host: '127.0.0.1', port: face.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    let closed = false;
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.on('close', () => {
      closed = true;
    });
    const body = Buffer.from('{oops', 'utf8');
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(body.length, 0);
    socket.write(Buffer.concat([header, body]));
    while (!closed) await delay(2);
    expect(replies[0]?.['error']).toBe('E_PROTOCOL');
  });

  it('refuses a frame that is a JSON primitive', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = await faceOf(host);
    const socket = net.createConnection({ host: '127.0.0.1', port: face.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.write(encodeFrame(42));
    while (replies.length === 0) await delay(2);
    expect(replies[0]?.['error']).toBe('E_PROTOCOL');
  });

  it('binds every interface when no host is given, and refuses to listen twice', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = new FrameFace({ listen: { port: 0 }, upstream: { port: host.port } });
    await face.listen();
    cleanup.push(() => face.close());
    await expect(face.listen()).rejects.toMatchObject({ code: 'E_CONFIG_INCONSISTENT' });
    await expect(clientOf(face.port).request('health')).resolves.toEqual({ alive: true });
  });

  it('serves a frame that carries no id', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = await faceOf(host);
    const socket = net.createConnection({ host: '127.0.0.1', port: face.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.write(encodeFrame({ cmd: 'health' }));
    while (replies.length === 0) await delay(2);
    expect(replies[0]).toMatchObject({ ok: true });
  });

  it('sizes itself for a tuned pipeline, and refuses a mismatched pair', async () => {
    const host = await hostOf(countingPort(0).port);
    const tuned = new FrameFace({
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: host.port },
      queue: { maxInFlight: 32 },
      cluster: { submitPipelineMax: 32 },
    });
    await tuned.listen();
    cleanup.push(() => tuned.close());
    expect(() => {
      new FrameFace({
        listen: { host: '127.0.0.1', port: 0 },
        upstream: { host: '127.0.0.1', port: host.port },
        queue: { maxInFlight: 32 },
      });
    }).toThrowError(/E_CONFIG_INCONSISTENT|must equal cluster\.submitPipelineMax/);
    await expect(clientOf(tuned.port).request('health')).resolves.toEqual({ alive: true });
  });

  it('refuses a busy port, and the same instance can bind it once it is free', async () => {
    const host = await hostOf(countingPort(0).port);
    const face = await faceOf(host);
    const busy = face.port;
    const clash = new FrameFace({
      listen: { host: '127.0.0.1', port: busy },
      upstream: { host: '127.0.0.1', port: host.port },
    });
    await expect(clash.listen()).rejects.toMatchObject({ code: 'E_CONFIG_INCONSISTENT' });
    cleanup.push(() => clash.close());

    // A failed bind must not leave the instance believing it is listening: the
    // same object retries and succeeds once the port is free.
    await face.close();
    await expect(clash.listen()).resolves.toEqual({ port: busy });
    await expect(clientOf(busy).request('health')).resolves.toEqual({ alive: true });
  });
});
