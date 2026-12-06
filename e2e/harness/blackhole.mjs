/**
 * A peer that completes TCP handshakes only while its backlog lasts.
 *
 * The connect-timeout branch of the framed client is the one line of the access
 * layer that a well-behaved peer can never exercise: every real listener answers
 * or refuses a SYN immediately. What the timer protects against is the third
 * case — a SYN that is *dropped* — and reproducing that without privileges is the
 * whole trick here.
 *
 * `listen(backlog)` makes the kernel complete handshakes on the application's
 * behalf and park them in the accept queue. The application normally drains that
 * queue; this one freezes its event loop the moment it starts listening, so the
 * queue fills and the kernel starts dropping further SYNs (Linux,
 * `tcp_abort_on_overflow=0`, the default). A client that dials past the backlog
 * gets no RST, no ICMP unreachable and no connection: it waits, which is exactly
 * the condition the timeout exists for.
 *
 * The freeze is `Atomics.wait` on a buffer nobody will ever write. The process is
 * killed with SIGKILL by the harness — an orderly signal is no use to a process
 * that has stopped running its event loop.
 */

import net from 'node:net';

const port = Number(process.argv[2]);
const backlog = Number(process.argv[3] ?? 1);

const server = net.createServer(() => {
  // Never reached: the event loop stops before libuv can accept.
});

server.on('error', (error) => {
  process.stderr.write(`[blackhole] listen failed: ${error.message}\n`);
  process.exit(1);
});

server.listen({ port, host: '127.0.0.1', backlog }, () => {
  process.send?.({ type: 'ready', data: { port, backlog } });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
