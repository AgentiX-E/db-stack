/**
 * E2E — C-06 … C-10 over HTTP, against a face the control plane can end.
 *
 * Acceptance criteria covered:
 *   AC-F1  C-06/C-07 report the face's own process, port and counters, read from
 *          the process that owns the queue rather than restated by the supervisor
 *   AC-F2  C-08 stops admission: the drain reports the work it finished, and the
 *          next request is refused by name rather than queued
 *   AC-F3  C-09 restarts the face process on the same port — `newPid !== oldPid`,
 *          `port` unchanged, which is what makes a restart invisible to clients
 *   AC-F4  C-10 moves the face to another upstream without dropping the listener,
 *          and the next request is answered by the new state owner
 *   AC-F5  an unknown face is 404 on every endpoint that writes, and `null` from
 *          the read one — not a drain that waits for a face that does not exist
 *
 * The control plane is reached over a real socket by a real HTTP client, and the
 * face is a real child process: `process.pid` in C-06 differs from the supervisor's
 * own, and after C-09 it differs from what it was.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'node:http';

import { FrameHost, FramedClient } from '@agentix-e/db-cluster/edge';
import { type ChildNode, getFreePorts, spawnFaceSupervisor } from '../harness/support';

const FACE_ID = 'edge-a';

interface Addresses {
  controlPort: number;
  facePort: number;
  facePid: number;
}

let supervisor: ChildNode;
let addresses: Addresses;
let firstUpstream: FrameHost;
let secondUpstream: FrameHost;
let reloadTo = 0;
let facePort = 0;
let facePid = 0;

/** One HTTP exchange, with the body parsed only when there is one. */
function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        host: '127.0.0.1',
        port: addresses.controlPort,
        method,
        path,
        headers:
          payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text.length === 0 ? null : JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/**
 * A state owner that names itself, so "which upstream answered" is a fact.
 *
 * The commands this suite does not send are implemented as refusals rather than as
 * silent successes: a face that forwarded a command nobody expected would otherwise
 * look like it worked, and the assertion about *which* upstream answered is what the
 * reload case hangs on.
 */
function upstreamOf(name: string): FrameHost {
  const unused = (command: string) => () => {
    throw new Error(`this upstream does not implement ${command}`);
  };
  const host = new FrameHost(
    {
      health: () => ({ alive: true, pid: process.pid }),
      role: () => ({ role: 'leader' }),
      apply: async () => ({ answeredBy: name }),
      applyBatch: unused('applyBatch'),
      query: unused('query'),
      verdict: unused('verdict'),
      position: unused('position'),
      snapshot: unused('snapshot'),
    },
    { listen: { host: '127.0.0.1', port: 0 } },
  );
  return host;
}

beforeAll(async () => {
  const ports = await getFreePorts(2);
  firstUpstream = upstreamOf('first');
  secondUpstream = upstreamOf('second');
  await firstUpstream.listen();
  await secondUpstream.listen();
  reloadTo = secondUpstream.port;

  supervisor = spawnFaceSupervisor({
    faceId: FACE_ID,
    listenPort: ports[0]!,
    upstreamPort: firstUpstream.port,
    reloadTo,
    // Long enough that a drain has time to report what it finished, short enough
    // that a wedged face fails the run instead of hanging it.
    graceMs: 2_000,
  });
  const ready = await supervisor.waitForType('ready', 30_000);
  addresses = ready.data as Addresses;
  facePort = addresses.facePort;
  facePid = addresses.facePid;
}, 120_000);

afterAll(async () => {
  supervisor?.send({ cmd: 'stop' });
  await supervisor?.waitForExit(30_000).catch(() => undefined);
  await firstUpstream?.close().catch(() => undefined);
  await secondUpstream?.close().catch(() => undefined);
});

describe('a control plane driving a face it does not share memory with', () => {
  it('AC-F1: reports the face process, its port and the counters it observed', async () => {
    const list = await call('GET', '/control/faces');
    expect(list.status).toBe(200);
    expect(list.body).toEqual([
      {
        faceId: FACE_ID,
        codec: 'frame',
        port: facePort,
        pid: facePid,
        // A face owns a queue and no application state; the empty list is the claim.
        stateKeys: [],
        currentPort: firstUpstream.port,
        redirects: 0,
      },
    ]);
    // The face's pid is not this process's, and not the test's: it is the child the
    // supervisor started, which is the only arrangement in which C-09 means anything.
    expect(list.body[0].pid).not.toBe(supervisor.process.pid);
    // And it is a live process, not a number the supervisor remembered: `kill 0`
    // succeeds for a pid the OS knows and throws ESRCH for one it does not.
    expect(() => process.kill(facePid, 0)).not.toThrow();

    const detail = await call('GET', `/control/faces/${FACE_ID}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      faceId: FACE_ID,
      maxObservedInFlight: 0,
      queueDepth: 0,
      upstreamErrors: 0,
    });

    // One request through the face, then the counters have something to report and
    // "observed" is a measurement rather than a zero.
    const client = new FramedClient({ port: facePort, requestTimeoutMs: 5_000 });
    try {
      expect(await client.request('apply', {})).toEqual({ answeredBy: 'first' });
      const after = await call('GET', `/control/faces/${FACE_ID}`);
      expect(after.body.maxObservedInFlight).toBe(1);
    } finally {
      client.close();
    }
  }, 60_000);

  it('AC-F5: an unknown face is 404 on every endpoint, and the read half says null', async () => {
    expect((await call('GET', '/control/faces/ghost')).status).toBe(404);
    // 404 rather than 200 `{ drained: false }`: waiting for a face that does not
    // exist here is not a drain that ran out of time.
    expect((await call('POST', '/control/faces/ghost/drain', { timeoutMs: 10 })).status).toBe(404);
    expect((await call('POST', '/control/faces/ghost/restart')).status).toBe(404);
    expect((await call('POST', '/control/faces/ghost/reload')).status).toBe(404);
  }, 60_000);

  it('AC-F2: drain stops admission, and the next request is refused by name', async () => {
    const drained = await call('POST', `/control/faces/${FACE_ID}/drain`, { timeoutMs: 2_000 });
    expect(drained.status).toBe(200);
    expect(drained.body).toEqual({ drained: true, inFlight: 0, queueDepth: 0 });

    // A drained face is still listening — that is what makes it a drain and not a
    // close — but the work it admits is none. The refusal is by name, so a client
    // can tell "come back later" from "the port is gone".
    const client = new FramedClient({ port: facePort, requestTimeoutMs: 5_000 });
    try {
      await expect(client.request('apply', {})).rejects.toMatchObject({ code: 'E_FACE_DRAINING' });
    } finally {
      client.close();
    }
  }, 60_000);

  it('AC-F3: restart replaces the process and keeps the port', async () => {
    const restarted = await call('POST', `/control/faces/${FACE_ID}/restart`);
    expect(restarted.status).toBe(200);
    expect(restarted.body).toEqual({ oldPid: facePid, newPid: expect.any(Number), port: facePort });
    // The point of a restart over a new deployment: clients keep their address. A
    // pid that did not change would be a method that returned without restarting.
    expect(restarted.body.newPid).not.toBe(facePid);
    // The old process is gone and the new one is running: a restart that reported a
    // new pid while leaving the old child alive would be two faces on one port, and
    // a restart that never started one would report a pid the OS does not know.
    expect(() => process.kill(restarted.body.oldPid, 0)).toThrow();
    expect(() => process.kill(restarted.body.newPid, 0)).not.toThrow();

    facePid = restarted.body.newPid;

    const client = new FramedClient({ port: facePort, requestTimeoutMs: 10_000 });
    try {
      expect(await client.request('apply', {})).toEqual({ answeredBy: 'first' });
    } finally {
      client.close();
    }
    // And the control plane agrees with the process it started.
    expect((await call('GET', `/control/faces/${FACE_ID}`)).body.faceId).toBe(FACE_ID);
  }, 90_000);

  it('AC-F4: reload moves the face to another upstream without dropping the listener', async () => {
    const client = new FramedClient({ port: facePort, requestTimeoutMs: 5_000 });
    try {
      expect(await client.request('apply', {})).toEqual({ answeredBy: 'first' });

      const reloaded = await call('POST', `/control/faces/${FACE_ID}/reload`);
      expect(reloaded.status).toBe(200);
      expect(reloaded.body).toEqual({ applied: true });

      // The same client, the same socket, a different state owner behind it.
      expect(await client.request('apply', {})).toEqual({ answeredBy: 'second' });
      expect((await call('GET', `/control/faces/${FACE_ID}`)).body).toEqual({
        faceId: FACE_ID,
        maxObservedInFlight: 1,
        queueDepth: 0,
        upstreamErrors: 0,
      });
    } finally {
      client.close();
    }
  }, 60_000);
});
