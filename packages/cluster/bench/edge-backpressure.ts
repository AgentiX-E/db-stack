/**
 * Admission control, measured: a naive front end versus a bounded face.
 *
 * Run it with `pnpm --filter @agentix-e/db-cluster exec tsx bench/edge-backpressure.ts`.
 * The numbers it prints are the ones quoted in `docs/edge.md`; the suite in
 * `src/edge/__tests__/face.test.ts` asserts the same property, this script exists
 * so the comparison can be re-run by hand when a queue or window is retuned.
 *
 * Two front ends, identical in every way except admission control, drive the
 * same command port at the same burst size:
 *
 *   naive  — forwards every decoded frame immediately, like a proxy written
 *            without a queue
 *   face   — FrameFace, whose admission window equals the commit ceiling
 *
 * What is measured is the concurrency the state owner's apply handler actually
 * experiences, which is the quantity a queue exists to bound.
 */

import net from 'node:net';

import {
  encodeFrame,
  FrameDecoder,
  FrameFace,
  FrameHost,
  FramedClient,
  type FrameCommandPort,
} from '../src/edge/index';

const BURST = 500;
const HOLD_MS = 4;

let concurrent = 0;
let peak = 0;
let applied = 0;

const port: FrameCommandPort = {
  health: () => ({ alive: true }),
  role: () => ({ role: 'leader' }),
  apply: async () => {
    applied += 1;
    concurrent += 1;
    if (concurrent > peak) peak = concurrent;
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    concurrent -= 1;
    return { index: applied };
  },
  applyBatch: () => ({ index: applied }),
  query: () => ({ value: null }),
  verdict: () => ({ allowed: true }),
  position: () => ({ formatted: 'dc-a|0' }),
  snapshot: () => ({ bytes: 0 }),
};

async function naiveFront(upstreamPort: number): Promise<{ port: number; close: () => Promise<void> }> {
  const upstream = new FramedClient({ port: upstreamPort, requestTimeoutMs: 60_000 });
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const decoder = new FrameDecoder();
    socket.on('data', (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        const message = frame as { id: number; cmd: string };
        const payload = { ...message } as Record<string, unknown>;
        delete payload['cmd'];
        delete payload['id'];
        // No admission control: every frame becomes an upstream request at once.
        void upstream
          .request(message.cmd, payload)
          .then((data) => socket.write(encodeFrame({ id: message.id, ok: true, data })))
          .catch((error: Error) => socket.write(encodeFrame({ id: message.id, ok: false, error: error.message })));
      }
    });
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: async () => {
      upstream.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function run(label: string, frontPort: number): Promise<void> {
  concurrent = 0;
  peak = 0;
  applied = 0;
  const client = new FramedClient({ port: frontPort, requestTimeoutMs: 120_000 });
  const started = Date.now();
  const results = await Promise.allSettled(
    Array.from({ length: BURST }, (_, index) => client.request('apply', { key: `k${index}` })),
  );
  const elapsed = Date.now() - started;
  client.close();
  const ok = results.filter((result) => result.status === 'fulfilled').length;
  const refused = results.length - ok;
  console.log(`${label}: applied=${applied} ok=${ok} refused=${refused} peakConcurrency=${peak} elapsedMs=${elapsed}`);
}

const host = new FrameHost(port, { listen: { host: '127.0.0.1', port: 0 } });
await host.listen();

const naive = await naiveFront(host.port);
const face = new FrameFace({
  listen: { host: '127.0.0.1', port: 0 },
  upstream: { host: '127.0.0.1', port: host.port },
  queue: { maxQueueDepth: 4096 },
});
await face.listen();

console.log(`burst=${BURST} holdMs=${HOLD_MS} pipelineCeiling=16`);
await run('naive front end (no queue)', naive.port);
await run('FrameFace (window 16 + queue)', face.port);
await face.close();
await naive.close();
await host.close();
