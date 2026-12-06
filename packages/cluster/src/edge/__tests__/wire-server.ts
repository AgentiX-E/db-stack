/**
 * A real TCP peer for the frame protocol, used by the edge tests.
 *
 * It is a real `net.Server` on a real port: the client and face tests must
 * exercise socket behaviour (partial reads, resets, late answers) rather than a
 * function call that pretends to be one.
 */

import net from 'node:net';

import { encodeFrame, FrameDecoder } from '../framing';

/** A running test peer. */
export interface WireServer {
  readonly port: number;
  /** Total connections accepted since start. */
  connections(): number;
  close(): Promise<void>;
}

/** Handler for one decoded request frame. */
export type WireHandler = (message: Record<string, unknown>, socket: net.Socket) => void | Promise<void>;

/**
 * Start a peer on `port` (0 picks a free one).
 *
 * A handler that throws closes the connection, which is how a real peer behaves
 * when its own code faults.
 */
export async function startWireServer(handler: WireHandler, port = 0): Promise<WireServer> {
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  const server = net.createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.setNoDelay(true);
    const decoder = new FrameDecoder();
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) {
        void Promise.resolve(handler(message as Record<string, unknown>, socket)).catch(() => socket.destroy());
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => resolve());
    server.listen(port, '127.0.0.1');
  });
  const address = server.address();
  const bound = typeof address === 'object' && address !== null ? address.port : port;
  return {
    port: bound,
    connections: () => accepted,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Write one frame to a socket. */
export function send(socket: net.Socket, frame: unknown): void {
  socket.write(encodeFrame(frame));
}

/** Resolve after `ms`, unref'd so an idle timer never holds the process open. */
export async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
