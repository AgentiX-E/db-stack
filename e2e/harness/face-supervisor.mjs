/**
 * A process supervisor with a control plane, in its own OS process.
 *
 * This is the deployment C-06 … C-10 were written for: the control plane answers
 * over HTTP, the face it describes is a *different* process it can end and start,
 * and the state owner behind that face is a third. Nothing here shares memory with
 * what it reports, which is the property the whole design turns on — a face that
 * restarted inside the control plane's own process would prove nothing about a
 * process that can crash.
 *
 * The five endpoints are assembled by `facesControlPort` from
 * `@agentix-e/db-cluster/assemblers`, so the adapter under test is the one a host
 * would use. `restart` is the one callback the middleware cannot supply and this
 * process can: it kills the child, starts another, and reports both pids.
 *
 * IPC contract
 * ------------
 *   parent → supervisor : { cmd: 'addresses' } | { cmd: 'stop' }
 *   supervisor → parent : { type: 'ready', data: { controlPort, facePort, facePid } }
 *                         { type: 'addresses', data: { controlPort, facePort, facePid } }
 *                         { type: 'stopped' } | { type: 'error', data }
 *
 * The supervisor also speaks to its own face child:
 *   supervisor → face : { cmd: 'status' | 'drain' | 'reload' | 'stop' }
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { facesControlPort } from '@agentix-e/db-cluster/assemblers';
import { ControlServer } from '@agentix-e/db-node/control';

const HERE = dirname(fileURLToPath(import.meta.url));
const RAW = process.env.SUPERVISOR_CONFIG;
if (!RAW) {
  process.stderr.write('[face-supervisor] SUPERVISOR_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

function send(message) {
  process.send?.(message);
}

/** One request/response exchange with the face child, bounded by `timeoutMs`. */
function ask(child, message, expect, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      reject(new Error(`the face did not answer a ${message.cmd} within ${timeoutMs} ms`));
    }, timeoutMs);
    const onMessage = (reply) => {
      if (!reply || reply.type !== expect) {
        // An `error` reply is still an answer, and a supervisor that ignored it
        // would wait out the deadline instead of reporting what the face said.
        if (reply && reply.type === 'error') {
          clearTimeout(timer);
          child.off('message', onMessage);
          reject(new Error(String(reply.data)));
        }
        return;
      }
      clearTimeout(timer);
      child.off('message', onMessage);
      resolve(reply.data);
    };
    child.on('message', onMessage);
    child.send(message);
  });
}

/** Start one face child and wait for the port it bound. */
function startFace() {
  const child = spawn(process.execPath, [join(HERE, 'edge-face.mjs')], {
    env: {
      ...process.env,
      FACE_CONFIG: JSON.stringify({
        listenPort: cfg.listenPort ?? 0,
        upstreamPort: cfg.upstreamPort,
        ...(cfg.maxQueueDepth === undefined ? {} : { maxQueueDepth: cfg.maxQueueDepth }),
        ...(cfg.graceMs === undefined ? {} : { graceMs: cfg.graceMs }),
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.stderr?.on('data', (chunk) => process.stderr.write(`[face] ${chunk}`));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the face did not become ready within 20 s')), 20_000);
    child.on('message', (reply) => {
      if (!reply || reply.type !== 'ready') return;
      clearTimeout(timer);
      resolve(reply.data);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the face exited with ${code} before becoming ready`));
    });
  });
  return { child, ready };
}

const faceId = cfg.faceId ?? 'edge-a';

async function main() {
  let current = startFace();
  const first = await current.ready;

  /** Read the face's counters over IPC; a dead child has no counters to read. */
  const stats = () => ask(current.child, { cmd: 'status' }, 'status');

  const port = facesControlPort({
    faces: async () => {
      const s = await stats();
      return [
        {
          faceId,
          codec: 'frame',
          port: s.port === 0 ? null : s.port,
          pid: s.pid,
          stateKeys: [],
          currentPort: s.upstreamPort,
          redirects: s.redirects,
        },
      ];
    },
    describe: async (requested) => {
      if (requested !== faceId) return null;
      const s = await stats();
      return {
        faceId,
        maxObservedInFlight: s.maxObservedInFlight,
        queueDepth: s.queueDepth,
        upstreamErrors: s.upstreamErrors,
      };
    },
    drain: async (requested, options) => {
      if (requested !== faceId) return null;
      // The answer may wait out the requested drain window; the IPC deadline must sit
      // above it rather than cutting a drain the operator asked to be patient with.
      return ask(
        current.child,
        { cmd: 'drain', timeoutMs: options.timeoutMs },
        'drained',
        (options.timeoutMs ?? 5_000) + 1_000,
      );
    },
    restart: async (requested) => {
      if (requested !== faceId) return null;
      const before = await stats();
      // Ask politely first, then make sure. A face that ignores SIGTERM would
      // otherwise leave two processes bound to the same port, and the *new* one
      // would be the one that fails.
      current.child.removeAllListeners('message');
      current.child.kill('SIGKILL');
      await new Promise((resolve) => current.child.once('exit', resolve));
      current = startFace();
      const after = await current.ready;
      return { oldPid: before.pid, newPid: after.pid, port: after.port };
    },
    reload: async (requested) => {
      if (requested !== faceId) return null;
      return ask(
        current.child,
        {
          cmd: 'reload',
          options: {
            upstream: { host: '127.0.0.1', port: cfg.reloadTo },
            ...(cfg.reloadQueue === undefined ? {} : { queue: cfg.reloadQueue }),
          },
        },
        'reloaded',
      );
    },
  });

  const server = new ControlServer({
    port: 0,
    host: '127.0.0.1',
    // The control plane's own scopes. This process is the whole deployment, so it
    // grants itself read and admin — the property under test is the endpoints, not
    // the authorization model, which has its own cases.
    authorize: () => ['read', 'admin'],
    capabilities: { faces: port },
    identity: { role: 'supervisor', pid: process.pid },
  });
  const controlPort = await server.start();

  const addresses = { controlPort, facePort: first.port, facePid: first.pid };

  const stop = async () => {
    await server.stop();
    current.child.removeAllListeners('message');
    current.child.kill('SIGKILL');
  };

  /**
   * The signals, installed *before* the `ready` that follows.
   *
   * They used to be registered at the end of this function, after `ready` had already
   * gone out — so a supervisor that announced itself and was then sent SIGTERM in the
   * same millisecond died from the signal's default action instead of running `stop`,
   * which is the one thing the announcement promised: the face goes with it. Measured
   * as a flake in `AC-E28`, one run in a few hundred: the parent saw `exitCode` `null`
   * rather than `0`, because a process killed by a signal has no exit code. The window
   * is not hypothetical — it is every millisecond between two statements in this file,
   * and a container runtime that starts and immediately stops a pod hits it.
   */
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      void stop().finally(() => process.exit(0));
    });
  }

  send({ type: 'ready', data: addresses });

  process.on('message', async (msg) => {
    if (!msg || !msg.cmd) return;
    try {
      if (msg.cmd === 'addresses') {
        const s = await stats();
        send({ type: 'addresses', data: { ...addresses, facePort: s.port, facePid: s.pid } });
      } else if (msg.cmd === 'stop') {
        await stop();
        send({ type: 'stopped' });
        setTimeout(() => process.exit(0), 50);
      }
    } catch (error) {
      send({ type: 'error', data: String(error instanceof Error ? error.message : error) });
    }
  });
}

main().catch((error) => {
  process.stderr.write(`[face-supervisor] fatal: ${error?.stack ?? error}\n`);
  send({ type: 'error', data: String(error?.message ?? error), fatal: true });
  process.exit(1);
});
