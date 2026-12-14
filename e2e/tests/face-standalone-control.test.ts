/**
 * E2E — a stand-alone access face, and the commands its supervisor sends it.
 *
 * What this suite is for
 * ----------------------
 * `edge-face.mjs` is the deployment the face exists for: a process that owns an admission
 * queue and nothing else, in front of a state owner it reaches over TCP. Its IPC surface is
 * six commands — `status`, `drain`, `reload`, `stop`, an unknown one that must be ignored,
 * and the two signals a container runtime sends — and every one of them is an operational
 * claim an operator relies on:
 *
 *   drain   a deploy that cannot drain drops the requests it already admitted.
 *   reload  a face that cannot be repointed is a face you must restart to move a shard,
 *           which is a new port for every client.
 *   stop    a supervisor that must SIGKILL to stop loses the graceful half of a restart.
 *
 * The campaign measured this file at 75.86 % lines and 66.66 % functions, and the reason is
 * the same one `edge-node.mjs` had: the face that served the whole control plane was the one
 * a failover case killed on purpose, and a `SIGKILL`ed child writes no V8 dump. These cases
 * therefore drive the control plane on faces that end through the paths they are asserting —
 * `stop`, `SIGTERM`, or a refusal — so the measurement and the acceptance are the same run.
 *
 * Acceptance criteria:
 *   AC-E18 a face answers its own control plane, and the numbers it reports are its own
 *   AC-E19 a drain refuses new work by name, keeps the port, and says what it drained
 *   AC-E20 a reload swaps the upstream without dropping the listener
 *   AC-E21 a reload that cannot be applied answers with an error and leaves the face as it was
 *   AC-E22 a message the face does not understand is ignored, and the face keeps serving
 *   AC-E23 a stop command closes the face and ends the process with 0
 *   AC-E24 SIGTERM ends a face with 0, which is what a supervisor sends
 *   AC-E25 a face that cannot start says so — no configuration, or a port already taken
 *   AC-E26 a supervisor started without a configuration refuses to run, naming it
 *   AC-E27 a face that cannot bind stops the supervisor with a named fatal, exit 1
 *   AC-E28 SIGTERM stops the supervisor and the face with it — no orphan on the port
 *   AC-E31 the supervisor answers its addresses over IPC and stops on command
 *   AC-E32 a face that stops answering is reported as a timeout, not waited on forever
 *   AC-E33 a face that answers `error` is reported by the supervisor with its sentence
 *
 * Everything is a real OS process over real TCP: the upstreams are one-voter Raft groups with
 * their own frame hosts, the client speaks frames, and nothing is stubbed.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FramedClient } from '@agentix-e/db-cluster/edge';

import {
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnEdgeFace,
  spawnEdgeNode,
  spawnFaceSupervisor,
  waitUntil,
  type ChildNode,
  type EdgeNodeSpec,
} from '../harness/support';

const dirs: string[] = [];
const children: ChildNode[] = [];

afterAll(async () => {
  // `terminate()`, not SIGKILL: the cases below end their faces through the paths they
  // assert, and a teardown that kills the rest would delete the dumps that measured them.
  await Promise.all(children.map((child) => (child.exited ? undefined : child.terminate().catch(() => undefined))));
  for (const dir of dirs) removeTempDir(dir);
});

/** One process running a Raft group and its frame host, which is all a face needs upstream. */
async function startUpstream(label: string): Promise<{ node: ChildNode; edgePort: number }> {
  const base = makeTempDir(label);
  dirs.push(base);
  const [raftPort, edgePort] = await getFreePorts(2);
  const certs = makeCertificates(1);
  const spec: EdgeNodeSpec = {
    id: 1,
    host: '127.0.0.1',
    port: raftPort!,
    dataDir: join(base, 'node-1'),
    cert: { cert: certs.nodes[0]!.cert, key: certs.nodes[0]!.key, ca: certs.caPem },
    peers: [],
    edgePort: edgePort!,
    edgePeers: {},
    electionTick: 10,
    heartbeatTick: 3,
    tickIntervalMs: 40,
    snapshotInterval: 1000,
  };
  const node = spawnEdgeNode(spec);
  children.push(node);
  await node.waitForType('ready', 90_000);
  // Ready is a listener; a write also needs a leader. The one voter elects itself, but the
  // face's first `apply` does not wait for that, and a suite that wrote on `ready` would be
  // measuring an election it did not name.
  await waitUntil(
    async () => (await node.status<{ isLeader: boolean }>()).isLeader,
    60_000,
    `${label} to elect itself`,
  );
  return { node, edgePort: edgePort! };
}

/** One HTTP exchange with a supervisor's control plane, parsed when it has a body. */
function control(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        host: '127.0.0.1',
        port,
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
          let parsed: unknown;
          try {
            parsed = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = text;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** A face on its own port in front of `upstreamPort`, ready to answer frames. */
async function startFace(upstreamPort: number, login = 'face'): Promise<{ face: ChildNode; port: number }> {
  void login;
  const [port] = await getFreePorts(1);
  const face = spawnEdgeFace({ listenPort: port!, upstreamPort, graceMs: 2_000 });
  children.push(face);
  await face.waitForType('ready', 60_000);
  return { face, port: port! };
}

interface FaceStats {
  pid: number;
  port: number;
  served: number;
  rejected: number;
  draining: boolean;
  inFlight: number;
  queueDepth: number;
  upstreamPort: number;
}

/**
 * The name of the refusal a frame produced, if it produced one.
 *
 * Written as a try/catch rather than `.catch(...)` on the request: the client's promise
 * resolves with the reply and rejects with the refusal, so a union of the two has no `.code`
 * a caller can read, and a cast would hide which half arrived.
 */
async function refusalOf(
  client: FramedClient,
  cmd: string,
  payload: Record<string, unknown>,
): Promise<string | undefined> {
  try {
    await client.request(cmd, payload);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe('the stand-alone face — its own control plane, in its own process', () => {
  it('AC-E18: a face answers its own control plane, and the numbers it reports are its own', async () => {
    const { edgePort } = await startUpstream('face-control-upstream');
    const { face, port } = await startFace(edgePort);

    const before = await face.request<FaceStats>('status', {}, 'status');
    expect(before.pid).toBe(face.process.pid);
    expect(before.port).toBe(port);
    expect(before.upstreamPort).toBe(edgePort);
    expect(before.draining).toBe(false);
    expect(before.served).toBe(0);

    // The `served` counter is only a fact about this process if traffic moves it, so one
    // frame goes through the port the message named rather than a port a test chose.
    const client = new FramedClient({ port: before.port, requestTimeoutMs: 30_000 });
    try {
      await client.request('apply', { key: 'counted', value: '1' });
      const after = await face.request<FaceStats>('status', {}, 'status');
      expect(after.served).toBe(1);
      expect(after.pid).toBe(before.pid);
    } finally {
      client.close();
      await face.request('stop', {}, 'stopped');
    }
  });

  it('AC-E19: a drain refuses new work by name, keeps the port, and says what it drained', async () => {
    const { edgePort } = await startUpstream('face-drain-upstream');
    const { face, port } = await startFace(edgePort);

    const verdict = await face.request<{ drained: boolean; inFlight: number; queueDepth: number }>(
      'drain',
      { timeoutMs: 2_000 },
      'drained',
    );
    // Nothing was admitted, so this is the quiet case — and it is still an answer, not a
    // timeout: a caller draining before a restart needs "yes" from an idle face instantly.
    expect(verdict).toEqual({ drained: true, inFlight: 0, queueDepth: 0 });

    const client = new FramedClient({ port, requestTimeoutMs: 30_000 });
    try {
      expect(await refusalOf(client, 'apply', { key: 'too-late', value: '1' })).toBe('E_FACE_DRAINING');
    } finally {
      client.close();
    }

    // Still listening: that is what makes it a drain rather than a shutdown, and a
    // supervisor that replaced the port here would be restarting the face it meant to keep.
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    expect(connected).toBe(true);

    const stats = await face.request<FaceStats>('status', {}, 'status');
    expect(stats.draining).toBe(true);
    expect(stats.rejected).toBe(1);

    await face.request('stop', {}, 'stopped');
  });

  it('AC-E20: a reload swaps the upstream without dropping the listener', async () => {
    const first = await startUpstream('face-reload-a');
    const second = await startUpstream('face-reload-b');
    const { face, port } = await startFace(first.edgePort);

    const client = new FramedClient({ port, requestTimeoutMs: 30_000 });
    try {
      await client.request('apply', { key: 'only-in-a', value: 'a' });
      // Written straight to the second state owner, so its presence through the face can
      // only come from the reload having taken effect.
      const direct = new FramedClient({ port: second.edgePort, requestTimeoutMs: 30_000 });
      try {
        await direct.request('apply', { key: 'only-in-b', value: 'b' });
      } finally {
        direct.close();
      }

      const outcome = await face.request<{ applied: boolean }>(
        'reload',
        { options: { upstream: { host: '127.0.0.1', port: second.edgePort } } },
        'reloaded',
      );
      expect(outcome).toEqual({ applied: true });

      const fromB = await client.request<{ value: string | null }>('query', { op: 'get', key: 'only-in-b' });
      expect(fromB.value).toBe('b');
      const fromA = await client.request<{ value: string | null }>('query', { op: 'get', key: 'only-in-a' });
      expect(fromA.value).toBeNull();

      // The client never reconnected: same port, new state owner behind it.
      const stats = await face.request<FaceStats>('status', {}, 'status');
      expect(stats.port).toBe(port);
      expect(stats.upstreamPort).toBe(second.edgePort);
    } finally {
      client.close();
      await face.request('stop', {}, 'stopped');
    }
  });

  it('AC-E21: a reload that cannot be applied answers with an error and leaves the face as it was', async () => {
    const { edgePort } = await startUpstream('face-reload-bad');
    const { face, port } = await startFace(edgePort);

    const before = await face.request<FaceStats>('status', {}, 'status');
    const failure = await face.request<unknown>('reload', { options: { queue: { maxQueueDepth: -1 } } }, 'error');
    // The face answers the error rather than dying on it: `edge-face.mjs` catches around the
    // whole command, and a supervisor's request must not be able to end the process it asked.
    expect(String(failure)).toMatch(/queue\.maxQueueDepth must be a non-negative integer/);

    const after = await face.request<FaceStats>('status', {}, 'status');
    expect(after.upstreamPort).toBe(before.upstreamPort);
    expect(after.draining).toBe(false);
    expect(after.pid).toBe(before.pid);

    // And it is still a working face: the refusal was about the window, not about serving.
    const client = new FramedClient({ port, requestTimeoutMs: 30_000 });
    try {
      await client.request('apply', { key: 'still-serving', value: '1' });
      const read = await client.request<{ value: string | null }>('query', { op: 'get', key: 'still-serving' });
      expect(read.value).toBe('1');
    } finally {
      client.close();
      await face.request('stop', {}, 'stopped');
    }
  });

  it('AC-E22: a message the face does not understand is ignored, and the face keeps serving', async () => {
    const { edgePort } = await startUpstream('face-ignorant');
    const { face } = await startFace(edgePort);

    const start = face.messages.length;
    face.send({ cmd: 'teleport' });
    face.send({});
    // Something that is answered, so the assertion is about the two before it rather than
    // about a sleep: if either had produced a reply, this would be the second message.
    const stats = await face.request<FaceStats>('status', {}, 'status');
    const heard = face.messages.slice(start);
    expect(heard.map((message) => message.type)).toEqual(['status']);
    expect(stats.pid).toBe(face.process.pid);

    await face.request('stop', {}, 'stopped');
  });

  it('AC-E23: a stop command closes the face and ends the process with 0', async () => {
    const { edgePort } = await startUpstream('face-stop');
    const { face, port } = await startFace(edgePort);

    const answered = await face.request<unknown>('stop', {}, 'stopped');
    expect(answered).toBeUndefined();
    await waitUntil(async () => face.exited, 20_000, 'the face to exit after stop');
    expect(face.process.exitCode).toBe(0);

    // The port is released, which is the half a supervisor needs to start the replacement.
    const free = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('error', () => resolve(true));
    });
    expect(free).toBe(true);
  });

  it('AC-E24: SIGTERM ends a face with 0, which is what a supervisor sends', async () => {
    const { edgePort } = await startUpstream('face-sigterm');
    const { face } = await startFace(edgePort);

    face.process.kill('SIGTERM');
    await waitUntil(async () => face.exited, 20_000, 'the face to honour SIGTERM');
    expect(face.process.exitCode).toBe(0);
  });

  it('AC-E25: a face that cannot start says so — no configuration, or a port already taken', async () => {
    // No configuration: the message names the variable, because the alternative is a face
    // that reads `undefined` and fails somewhere else with a stack about a port.
    const unconfigured = await runProgram('edge-face.mjs', 'FACE_CONFIG');
    expect(unconfigured.code).toBe(2);
    expect(unconfigured.stderr).toContain('FACE_CONFIG missing');

    // A taken port: the bind is the first thing the face does, and its failure is the
    // difference between an operator reading one line and a supervisor restarting a face
    // that will never bind.
    const [taken] = await getFreePorts(1);
    const holder = net.createServer(() => {});
    await new Promise<void>((resolve) => holder.listen(taken!, '127.0.0.1', () => resolve()));
    try {
      const clash = await runProgram(
        'edge-face.mjs',
        'FACE_CONFIG',
        JSON.stringify({ listenPort: taken, upstreamPort: taken }),
      );
      expect(clash.code).toBe(1);
      expect(clash.stderr).toContain('[edge-face] fatal');
      expect(clash.stderr).toMatch(/EADDRINUSE|cannot listen/);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });
});

describe('the supervisor that owns the face — its boot refusals and its signals', () => {
  it('AC-E26: no SUPERVISOR_CONFIG exits 2, naming it', async () => {
    const outcome = await runProgram('face-supervisor.mjs', 'SUPERVISOR_CONFIG');
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain('SUPERVISOR_CONFIG missing');
  });

  it('AC-E27: a face that cannot bind stops the supervisor with a fatal error, exit 1', async () => {
    const [taken, upstream] = await getFreePorts(2);
    const holder = net.createServer(() => {});
    await new Promise<void>((resolve) => holder.listen(taken!, '127.0.0.1', () => resolve()));
    try {
      const supervisor = spawnFaceSupervisor({ listenPort: taken!, upstreamPort: upstream!, reloadTo: upstream! });
      children.push(supervisor);

      // The face's bind fails, so the face exits before it is ready, so the supervisor's
      // first `await` rejects. The alternative to this named fatal is a supervisor that sits
      // there reporting a face it never started.
      const failure = await supervisor.waitForType('error', 60_000).catch((error: Error) => error);
      expect(failure).toMatchObject({ fatal: true });
      await waitUntil(async () => supervisor.exited, 20_000, 'the supervisor to give up');
      expect(supervisor.process.exitCode).toBe(1);
      expect(supervisor.stderrTail.join('\n')).toContain('before becoming ready');
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  it('AC-E28: SIGTERM stops the supervisor and the face with it', async () => {
    const [listenPort, upstream] = await getFreePorts(2);
    const supervisor = spawnFaceSupervisor({ listenPort: listenPort!, upstreamPort: upstream!, reloadTo: upstream! });
    children.push(supervisor);
    const ready = await supervisor.waitForType('ready', 60_000);
    const facePid = (ready.data as { facePid: number }).facePid;
    // A supervisor reporting its own pid as the face's would pass a restart test and prove
    // nothing about process boundaries.
    expect(facePid).not.toBe(supervisor.process.pid);

    supervisor.process.kill('SIGTERM');
    await waitUntil(async () => supervisor.exited, 20_000, 'the supervisor to honour SIGTERM');
    expect(supervisor.process.exitCode).toBe(0);
    // The face is the child the supervisor promised to end: one that exits and leaves it
    // bound turns the next start into an `EADDRINUSE`.
    await waitUntil(async () => !running(facePid), 20_000, `face ${facePid} to be gone`);
  });

  it('AC-E31: the supervisor answers its addresses over IPC, ignores noise, and stops on command', async () => {
    const [listenPort, upstream] = await getFreePorts(2);
    const supervisor = spawnFaceSupervisor({ listenPort: listenPort!, upstreamPort: upstream!, reloadTo: upstream! });
    children.push(supervisor);
    const ready = await supervisor.waitForType('ready', 60_000);
    const readyData = ready.data as { controlPort: number; facePort: number; facePid: number };

    // Messages without a command are framing noise and must not disturb the reply below.
    supervisor.send({});
    supervisor.send({ cmd: '' });
    const addresses = await supervisor.request<{ controlPort: number; facePort: number; facePid: number }>(
      'addresses',
      {},
      'addresses',
    );
    expect(addresses).toMatchObject({
      controlPort: readyData.controlPort,
      facePort: readyData.facePort,
      facePid: readyData.facePid,
    });

    supervisor.send({ cmd: 'stop' });
    await supervisor.waitForType('stopped', 20_000);
    await waitUntil(async () => supervisor.exited, 20_000, 'the supervisor to stop on command');
    expect(supervisor.process.exitCode).toBe(0);
    await waitUntil(async () => !running(addresses.facePid), 20_000, `face ${addresses.facePid} to be gone`);
  }, 60_000);

  it('AC-E32: a face that stops answering is reported as a timeout, not waited on forever', async () => {
    const [listenPort, upstream] = await getFreePorts(2);
    const supervisor = spawnFaceSupervisor({ listenPort: listenPort!, upstreamPort: upstream!, reloadTo: upstream! });
    children.push(supervisor);
    const ready = await supervisor.waitForType('ready', 60_000);
    const { controlPort, facePid } = ready.data as { controlPort: number; facePid: number };

    // SIGSTOP makes the face stop reading its IPC channel without ending it: a hung
    // face is the one shape a deadline exists for, and only the OS can produce it.
    process.kill(facePid, 'SIGSTOP');
    try {
      const refused = await control(controlPort, 'POST', '/control/faces/edge-a/drain', { timeoutMs: 100 });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(refused.body)).toMatch(/did not answer a drain within 1100 ms/);
    } finally {
      process.kill(facePid, 'SIGCONT');
      supervisor.send({ cmd: 'stop' });
      await supervisor.waitForExit(30_000).catch(() => undefined);
    }
  }, 60_000);

  it('AC-E33: a face that answers error is reported by the supervisor with its sentence', async () => {
    const [listenPort, upstream] = await getFreePorts(2);
    const supervisor = spawnFaceSupervisor({
      listenPort: listenPort!,
      upstreamPort: upstream!,
      reloadTo: upstream!,
      reloadQueue: { maxQueueDepth: -1 },
    });
    children.push(supervisor);
    const ready = await supervisor.waitForType('ready', 60_000);
    const { controlPort } = ready.data as { controlPort: number };

    try {
      const refused = await control(controlPort, 'POST', '/control/faces/edge-a/reload');
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(refused.body)).toMatch(/queue\.maxQueueDepth must be a non-negative integer/);
    } finally {
      supervisor.send({ cmd: 'stop' });
      await supervisor.waitForExit(30_000).catch(() => undefined);
    }
  }, 60_000);
});

/** Whether a pid exists, without signalling it. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn a harness program with its configuration variable absent, or set to `config`.
 *
 * The cases that use it are about a process that never serves, so there is no port to wait
 * on and no message to wait for: the exit code and stderr are the whole answer.
 */
function runProgram(
  program: string,
  variable: string,
  config?: string,
): Promise<{ code: number | null; stderr: string }> {
  const env = { ...process.env };
  delete env[variable];
  if (config !== undefined) env[variable] = config;
  const child = spawn(process.execPath, [fileURLToPath(new URL(`../harness/${program}`, import.meta.url))], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stderr }));
  });
}
