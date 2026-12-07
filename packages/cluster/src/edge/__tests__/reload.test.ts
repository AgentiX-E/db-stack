/**
 * Pointing a running face somewhere else without dropping its listener.
 *
 * Reload is the operation that exists because a face's port is what clients hold
 * and its upstream is what changes underneath it. These cases are about the two
 * promises that makes: the client's connection survives, and a request already in
 * flight is answered by the upstream it started on rather than by an exception.
 *
 * Both upstreams are real `net.Server`s speaking the frame protocol, so "which
 * upstream answered" is a fact about a socket rather than about a field the face
 * set for itself.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { FramedClient } from '../client';
import { FrameFace } from '../face';
import { encodeFrame } from '../framing';
import { startWireServer, type WireServer } from './wire-server';

const running: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.();
  }
});

/** An upstream that names itself in every answer. */
async function upstream(label: string, holdMs = 0): Promise<WireServer> {
  const server = await startWireServer(async (message, socket) => {
    if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
    socket.write(encodeFrame({ id: message['id'], ok: true, data: { answeredBy: label } }));
  });
  running.push(() => server.close());
  return server;
}

async function faceOf(upstreamPort: number, queue?: { maxInFlight?: number }): Promise<FrameFace> {
  const face = new FrameFace({
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { host: '127.0.0.1', port: upstreamPort },
    ...(queue === undefined ? {} : { queue }),
    requestTimeoutMs: 2_000,
  });
  await face.listen();
  running.push(() => face.close(100));
  return face;
}

function clientOf(port: number): FramedClient {
  const client = new FramedClient({ port, requestTimeoutMs: 2_000 });
  running.push(() => client.close());
  return client;
}

describe('reloading a face', () => {
  it('moves subsequent requests to the new upstream without a new client connection', async () => {
    const first = await upstream('first');
    const second = await upstream('second');
    const face = await faceOf(first.port);
    const client = clientOf(face.port);

    expect(await client.request('health', {})).toEqual({ answeredBy: 'first' });
    const reload = face.reload({ upstream: { host: '127.0.0.1', port: second.port } });
    expect(reload.applied).toBe(true);
    expect(await client.request('health', {})).toEqual({ answeredBy: 'second' });

    // The listener was never closed and reopened: the client is the same socket it
    // was, which is the whole point of a reload over a restart.
    expect(first.connections()).toBe(1);
    expect(second.connections()).toBe(1);
    expect(face.stats().upstreamPort).toBe(second.port);
  });

  it('answers a request already in flight from the upstream it started on', async () => {
    // The first upstream holds the call long enough for the reload to land inside
    // it. A reload that closed the old client would turn this request into an
    // upstream error; a reload that retires it returns the first upstream's answer.
    const slow = await upstream('slow', 250);
    const fast = await upstream('fast');
    const face = await faceOf(slow.port);
    const client = clientOf(face.port);

    const inFlight = client.request('health', {});
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(face.reload({ upstream: { host: '127.0.0.1', port: fast.port } }).applied).toBe(true);

    expect(await inFlight).toEqual({ answeredBy: 'slow' });
    expect(await client.request('health', {})).toEqual({ answeredBy: 'fast' });
  });

  it('refuses while draining, and says so instead of half-applying', async () => {
    const first = await upstream('first');
    const second = await upstream('second');
    const face = await faceOf(first.port);

    // A drain with nothing in flight returns immediately, which is what an operator
    // sees on a quiet face — and the reload that follows must not quietly take
    // effect behind the promise the drain just made.
    expect((await face.drain(10)).drained).toBe(true);
    expect(face.reload({ upstream: { host: '127.0.0.1', port: second.port } })).toEqual({ applied: false });
    expect(face.stats().upstreamPort).toBe(first.port);
  });

  it('refuses after close', async () => {
    const first = await upstream('first');
    const face = await faceOf(first.port);
    await face.close(10);

    expect(face.reload({ upstream: { port: 1 } }).applied).toBe(false);
  });

  it('applies a new admission window, and refuses a malformed one with the face untouched', async () => {
    const first = await upstream('first');
    const face = await faceOf(first.port);

    // The window and the commit pipeline are the same number by construction: a
    // face that admits more than the pipeline accepts either starves it or hides
    // its saturation, so both move together.
    expect(face.reload({ queue: { maxInFlight: 2 }, cluster: { submitPipelineMax: 2 } }).applied).toBe(true);

    // A refused window must leave the previous one in place: a reload that
    // partially applied would leave the face sizing itself from a config nobody
    // validated.
    expect(() => face.reload({ queue: { maxInFlight: 0 } })).toThrow();
    expect(face.stats().queueDepth).toBe(0);
  });

  it('reports an empty reload as accepted, because it asks whether a reload is possible', async () => {
    const first = await upstream('first');
    const face = await faceOf(first.port);

    // A supervisor asks this before deciding to stop a process: "would you take a
    // reload right now?" — and a face that is listening answers yes.
    expect(face.reload()).toEqual({ applied: true });
  });
});
