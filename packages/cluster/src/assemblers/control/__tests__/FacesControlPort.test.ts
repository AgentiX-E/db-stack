/**
 * C-06 … C-10, assembled from what a host can actually answer.
 *
 * Two things are being asserted, and only one of them is about forwarding. The
 * other is absence: a restart needs a process supervisor, so a port built without
 * one must leave `restart` off rather than supply a callback that reports a pid it
 * never changed. The control plane turns an absent member into `501
 * E_CAPABILITY_GAP`, which is the truth; a fabricated answer would be a lie an
 * operator only discovers during an incident.
 *
 * The counts in `describe` come from a real `FrameFace` over a real socket, so
 * "maxObservedInFlight is what the face observed" is a measurement rather than a
 * restatement.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { FrameFace } from '../../../edge/face.js';
import { encodeFrame } from '../../../edge/framing.js';
import { startWireServer, type WireServer } from '../../../edge/__tests__/wire-server.js';
import { facesControlPort, frameFacePort } from '../FacesControlPort.js';

const running: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.();
  }
});

async function upstream(label: string): Promise<WireServer> {
  const server = await startWireServer(async (message, socket) => {
    socket.write(encodeFrame({ id: message['id'], ok: true, data: { answeredBy: label } }));
  });
  running.push(() => server.close());
  return server;
}

async function faceOf(upstreamPort: number): Promise<FrameFace> {
  const face = new FrameFace({
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { host: '127.0.0.1', port: upstreamPort },
    requestTimeoutMs: 2_000,
  });
  await face.listen();
  running.push(() => face.close(100));
  return face;
}

describe('facesControlPort', () => {
  it('leaves out every member the host did not supply', () => {
    const port = facesControlPort({
      faces: () => [],
      describe: () => null,
    });

    // Presence is the claim. A host that cannot restart a process must not answer
    // C-09 at all: the endpoint's whole value is that a 501 means "this deployment
    // cannot do it", not "it failed when asked".
    expect(Object.keys(port).sort()).toEqual(['describe', 'list']);
    expect(port.drain).toBeUndefined();
    expect(port.restart).toBeUndefined();
    expect(port.reload).toBeUndefined();
  });

  it('passes the drain deadline through unchanged, including its absence', async () => {
    const seen: Array<{ timeoutMs?: number }> = [];
    const port = facesControlPort({
      faces: () => [],
      describe: () => null,
      drain: (_faceId, options) => {
        seen.push(options);
        return { drained: true, inFlight: 0, queueDepth: 0 };
      },
    });

    await port.drain!('edge-a', {});
    await port.drain!('edge-a', { timeoutMs: 750 });

    expect(seen).toEqual([{}, { timeoutMs: 750 }]);
  });

  it('supplies exactly the members that were given, in every combination', async () => {
    // A supervisor owns `restart` and nothing else it can answer; a host that only
    // reloads has a different deployment. Presence per member is the claim, so every
    // combination has to produce the same rule rather than a merged and/or chain.
    const onlyRestart = facesControlPort({
      faces: () => [],
      describe: () => null,
      restart: () => ({ oldPid: 1, newPid: 2, port: 7_000 }),
    });
    expect(Object.keys(onlyRestart).sort()).toEqual(['describe', 'list', 'restart']);

    const everything = facesControlPort({
      faces: () => [{ faceId: 'edge-a', codec: 'frame', port: 1, pid: 2, stateKeys: [], currentPort: 3, redirects: 0 }],
      describe: () => ({ faceId: 'edge-a', maxObservedInFlight: 0, queueDepth: 0, upstreamErrors: 0 }),
      drain: () => ({ drained: true, inFlight: 0, queueDepth: 0 }),
      restart: () => ({ oldPid: 1, newPid: 2, port: 7_000 }),
      reload: () => ({ applied: true }),
    });
    expect(Object.keys(everything).sort()).toEqual(['describe', 'drain', 'list', 'reload', 'restart']);
    expect(await everything.restart!('edge-a')).toEqual({ oldPid: 1, newPid: 2, port: 7_000 });
    expect(await everything.reload!('edge-a')).toEqual({ applied: true });

    // With no `drain`, the member is absent rather than a callback that answers a
    // default — the control plane's 501 names the thing the host did not wire.
    const withoutDrain = facesControlPort({ faces: () => [], describe: () => null, reload: () => ({ applied: true }) });
    expect(withoutDrain.drain).toBeUndefined();
    expect(withoutDrain.reload).toBeDefined();
  });
});

describe('frameFacePort', () => {
  it('reports the counters the face observed, and no application state', async () => {
    const behind = await upstream('a');
    const face = await faceOf(behind.port);
    const port = frameFacePort({ faceId: 'edge-a', face });

    const [summary] = (await port.list!()) as unknown as Array<Record<string, unknown>>;
    expect(summary).toEqual({
      faceId: 'edge-a',
      codec: 'frame',
      port: face.port,
      pid: process.pid,
      // A face owns a queue and nothing else. The empty list is the property, and
      // the face's own `cachedStateEntries: 0` is the same fact as a number.
      stateKeys: [],
      currentPort: behind.port,
      redirects: 0,
    });

    expect(await port.describe!('edge-a')).toEqual({
      faceId: 'edge-a',
      maxObservedInFlight: 0,
      queueDepth: 0,
      upstreamErrors: 0,
    });
    expect(await port.describe!('elsewhere')).toBeNull();
  });

  it('reports a face that has not bound yet with no port, rather than port 0', async () => {
    // `port: 0` is what the kernel was asked for, not a port anybody can dial. A
    // summary that reported it would name an address that does not exist.
    const behind = await upstream('a');
    const face = new FrameFace({
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: behind.port },
    });
    running.push(() => face.close(10));
    const port = frameFacePort({ faceId: 'edge-a', face });

    const [summary] = (await port.list!()) as unknown as Array<Record<string, unknown>>;
    expect(summary?.port).toBeNull();
  });

  it('drains the face it owns and answers null for one it does not', async () => {
    const behind = await upstream('a');
    const face = await faceOf(behind.port);
    const port = frameFacePort({ faceId: 'edge-a', face });

    expect(await port.drain!('edge-a', { timeoutMs: 50 })).toEqual({
      drained: true,
      inFlight: 0,
      queueDepth: 0,
    });
    // No deadline is a request for the face's own grace period, and it must reach
    // `drain()` as `undefined` rather than as a zero that would expire immediately.
    expect(await port.drain!('edge-a', {})).toEqual({ drained: true, inFlight: 0, queueDepth: 0 });
    expect(await port.drain!('elsewhere', {})).toBeNull();
  });

  it('forwards the caller’s deadline to the face as given, and absence as absence', async () => {
    // The assertions above compare the face's *answer*, and an idle face answers the
    // same way for a deadline of 50 ms and for no deadline at all — which is how a
    // mutant that dropped the argument survived this file. The wrapper records what
    // actually crossed the boundary into `FrameFace.drain`; the face itself is the
    // real one, and the recording is the only thing added.
    const behind = await upstream('a');
    const face = await faceOf(behind.port);
    const original = face.drain.bind(face);
    const seen: Array<number | undefined> = [];
    face.drain = (timeoutMs?: number) => {
      seen.push(timeoutMs);
      return original(timeoutMs);
    };

    const port = frameFacePort({ faceId: 'edge-a', face });
    await port.drain!('edge-a', { timeoutMs: 50 });
    await port.drain!('edge-a', {});

    // `undefined` is the documented "use the face's own grace period"; a `0` would
    // mean "expire now" and is a different request, so the two must stay distinct.
    expect(seen).toEqual([50, undefined]);
  });

  it('reloads through the host callback, and only when the host has one', async () => {
    const first = await upstream('first');
    const second = await upstream('second');
    const face = await faceOf(first.port);

    // Without `next` there is nothing to reload to, and the endpoint is absent
    // rather than answering `applied: false` — a reload the host never defined is
    // a deployment that cannot do it, which is 501, not a temporary refusal.
    const withoutNext = frameFacePort({ faceId: 'edge-a', face });
    expect(withoutNext.reload).toBeUndefined();
    expect(withoutNext.restart).toBeUndefined();

    const withNext = frameFacePort({
      faceId: 'edge-a',
      face,
      next: () => ({ upstream: { host: '127.0.0.1', port: second.port } }),
    });
    expect(await withNext.reload!('edge-a')).toEqual({ applied: true });
    expect(face.stats().upstreamPort).toBe(second.port);
    expect(await withNext.reload!('elsewhere')).toBeNull();
  });

  it('answers a host with nothing to change rather than claiming a refusal', async () => {
    const behind = await upstream('a');
    const face = await faceOf(behind.port);

    // `next()` returning null means the configuration did not change, not that the
    // reload failed. The face was asked, it accepted, and nothing moved.
    const port = frameFacePort({ faceId: 'edge-a', face, next: () => null });
    expect(await port.reload!('edge-a')).toEqual({ applied: true });
    expect(face.stats().upstreamPort).toBe(behind.port);
  });
});
