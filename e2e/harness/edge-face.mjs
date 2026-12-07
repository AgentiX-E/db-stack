/**
 * A stand-alone access face, in its own OS process.
 *
 * This is the deployment the face exists for: a process that owns an admission
 * queue and nothing else, in front of a state owner it can reach but does not
 * share memory with. It links only the face and its client — no Raft, no engine,
 * no storage — which is the isolation the source check in
 * `packages/cluster/src/edge/__tests__/isolation.test.ts` enforces at build time
 * and this process demonstrates at run time.
 *
 * IPC contract
 * ------------
 *   parent → face : { cmd: 'status' } | { cmd: 'stop' }
 *   face → parent : { type: 'ready' | 'status' | 'stopped' | 'error', ... }
 */

import { FrameFace } from '@agentix-e/db-cluster/edge';

const RAW = process.env.FACE_CONFIG;
if (!RAW) {
  process.stderr.write('[edge-face] FACE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

function send(message) {
  process.send?.(message);
}

let face;

async function main() {
  face = new FrameFace({
    listen: { host: '127.0.0.1', port: cfg.listenPort },
    upstream: { host: '127.0.0.1', port: cfg.upstreamPort },
    queue: {
      maxQueueDepth: cfg.maxQueueDepth ?? 4096,
      overflowPolicy: cfg.overflowPolicy ?? 'reject',
    },
    requestTimeoutMs: cfg.requestTimeoutMs ?? 30_000,
    graceMs: cfg.graceMs ?? 5_000,
  });

  const bound = await face.listen();
  send({ type: 'ready', data: { port: bound.port, pid: process.pid } });

  process.on('message', async (msg) => {
    if (!msg || !msg.cmd) return;
    try {
      if (msg.cmd === 'status') {
        send({ type: 'status', data: { ...face.stats(), pid: process.pid } });
      } else if (msg.cmd === 'drain') {
        send({ type: 'drained', data: await face.drain(msg.timeoutMs ?? 5_000) });
      } else if (msg.cmd === 'reload') {
        // The supervisor decides where to, because only it knows which state owner
        // replaced the one this face was pointed at.
        send({ type: 'reloaded', data: face.reload(msg.options ?? {}) });
      } else if (msg.cmd === 'stop') {
        await face.close(cfg.graceMs ?? 5_000);
        send({ type: 'stopped' });
        setTimeout(() => process.exit(0), 50);
      }
    } catch (error) {
      send({ type: 'error', data: String(error instanceof Error ? error.message : error) });
    }
  });
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => process.exit(0));
}

main().catch((error) => {
  process.stderr.write(`[edge-face] fatal: ${error?.stack ?? error}\n`);
  send({ type: 'error', data: String(error?.message ?? error), fatal: true });
  process.exit(1);
});
