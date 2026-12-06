/**
 * The frame host — the state owner's side of the wire.
 *
 * The host is an adapter, not an implementation. It owns a socket, a decoder
 * and a table of command names; everything a command *means* is supplied by the
 * caller through {@link FrameCommandPort}. That split is what keeps the protocol
 * engine-agnostic: a host can front a Raft group, a single-node engine or a
 * replay harness without the frame layer knowing which.
 *
 * Two rules are worth stating because they are easy to get wrong:
 *
 *   **Commands on one connection run concurrently.** The protocol multiplexes by
 *   `id`, so a face that admits sixteen requests must be able to have sixteen in
 *   flight upstream — serialising them per connection would cap the whole
 *   pipeline at one and make the face's admission window decorative. Ordering of
 *   *writes* is decided by consensus, not by arrival on a socket.
 *
 *   **A failed command never closes the connection.** The failure is a response
 *   frame, and the next command on the same socket is still served. Only a
 *   framing fault, which leaves the byte stream untrustworthy, hangs up.
 */

import net from 'node:net';

import { asEdgeError, EdgeError, toErrorFrame } from './errors';
import { writeFrame, FrameDecoder } from './framing';

/** One decoded request frame, with `cmd` and `id` already interpreted. */
export interface FrameCommandRequest {
  readonly cmd: string;
  readonly id?: unknown;
  readonly [key: string]: unknown;
}

/** The command handlers a host forwards to. Every one is caller-supplied. */
export interface FrameCommandPort {
  /** Liveness, pid, applied position, restore state, counters. */
  health(): unknown | Promise<unknown>;
  /** Term, role, leader id, commit and applied indices. */
  role(): unknown | Promise<unknown>;
  /** One write. Returns at least `{ index, term }`. */
  apply(request: FrameCommandRequest): unknown | Promise<unknown>;
  /** One Raft entry carrying several writes; sub-items deduplicate by msgId. */
  applyBatch(request: FrameCommandRequest): unknown | Promise<unknown>;
  /** Side-effect-free read. */
  query(request: FrameCommandRequest): unknown | Promise<unknown>;
  /** Read-safety verdict, with the witness values that produced it. */
  verdict(request: FrameCommandRequest): unknown | Promise<unknown>;
  /** `groupId|lsn` formatting and parsing. */
  position(request: FrameCommandRequest): unknown | Promise<unknown>;
  /** Take an envelope snapshot; returns at least `{ bytes }`. */
  snapshot(request: FrameCommandRequest): unknown | Promise<unknown>;
  /** Corrupt-a-byte negative case for the snapshot CRC. Optional. */
  snapshotIntegrity?(request: FrameCommandRequest): unknown | Promise<unknown>;
}

/** Construction options for {@link FrameHost}. */
export interface FrameHostOptions {
  readonly listen: { readonly host?: string; readonly port: number };
}

/** What a host reports about itself. */
export interface FrameHostStats {
  readonly connections: number;
  readonly requests: number;
  readonly failures: number;
  readonly port: number;
}

/**
 * A TCP server that decodes frames and forwards commands to a caller-supplied
 * port.
 */
export class FrameHost {
  private readonly commandPort: FrameCommandPort;
  private readonly listenHost: string;
  private readonly listenPort: number;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private requests = 0;
  private failures = 0;
  private boundPort = 0;

  constructor(port: FrameCommandPort, options: FrameHostOptions) {
    this.commandPort = port;
    this.listenHost = options.listen.host ?? '127.0.0.1';
    this.listenPort = options.listen.port;
  }

  /** The port actually bound. Meaningful after {@link listen}. */
  get port(): number {
    return this.boundPort;
  }

  stats(): FrameHostStats {
    return {
      connections: this.sockets.size,
      requests: this.requests,
      failures: this.failures,
      port: this.boundPort,
    };
  }

  /** Bind and start accepting. Resolves once the listener is up. */
  async listen(): Promise<{ port: number }> {
    if (this.server) throw new EdgeError('E_CONFIG_INCONSISTENT', 'host is already listening');
    const server = net.createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        // A failed bind must not leave the instance thinking it is listening:
        // that would make every later attempt answer "already listening" instead
        // of retrying the bind the operator asked for.
        if (this.server === server) this.server = null;
        reject(
          new EdgeError(
            'E_CONFIG_INCONSISTENT',
            `cannot listen on ${this.listenHost}:${this.listenPort}: ${error.message}`,
          ),
        );
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.listenPort, this.listenHost);
    });
    // A listening TCP server always has an address; the cast states that once
    // instead of writing a branch no socket can take.
    this.boundPort = (server.address() as net.AddressInfo).port;
    return { port: this.boundPort };
  }

  /** Close the listener and every client connection. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.boundPort = 0;
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.setNoDelay(true);
    const decoder = new FrameDecoder();
    socket.on('data', (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        // The decoder only ever throws `EdgeError`; the coercion keeps that an
        // assumption of the type system rather than a cast at every call site.
        this.respond(socket, toErrorFrame(null, asEdgeError(error, 'E_PROTOCOL')));
        socket.destroy();
        return;
      }
      for (const message of messages) {
        void this.handle(socket, message);
      }
    });
    socket.on('error', () => {
      // 'close' follows; nothing else to do for a client-side reset.
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
    });
  }

  private async handle(socket: net.Socket, message: unknown): Promise<void> {
    this.requests += 1;
    if (message === null || typeof message !== 'object') {
      this.failures += 1;
      this.respond(socket, toErrorFrame(null, new EdgeError('E_PROTOCOL', 'frame body must be a JSON object')));
      return;
    }
    const frame = message as Record<string, unknown>;
    const id = frame['id'] ?? null;
    const cmd = frame['cmd'];
    if (typeof cmd !== 'string' || cmd.length === 0) {
      this.failures += 1;
      this.respond(socket, toErrorFrame(id, new EdgeError('E_PROTOCOL', 'frame is missing a cmd')));
      return;
    }
    const request: FrameCommandRequest = { ...frame, cmd };
    try {
      const data = await this.dispatch(cmd, request);
      this.respond(socket, { id, ok: true, data });
    } catch (error) {
      this.failures += 1;
      this.respond(socket, toErrorFrame(id, asEdgeError(error)));
    }
  }

  private async dispatch(cmd: string, request: FrameCommandRequest): Promise<unknown> {
    switch (cmd) {
      case 'health':
        return await this.commandPort.health();
      case 'role':
        return await this.commandPort.role();
      case 'apply':
        return await this.commandPort.apply(request);
      case 'applyBatch':
        return await this.commandPort.applyBatch(request);
      case 'query':
        return await this.commandPort.query(request);
      case 'verdict':
        return await this.commandPort.verdict(request);
      case 'position':
        return await this.commandPort.position(request);
      case 'snapshot':
        return await this.commandPort.snapshot(request);
      case 'snapshotIntegrity': {
        // `call` rather than invoking the extracted reference: a handler is a
        // method on the port, and a class-based port reads its own fields through
        // `this`. Detaching it ran the body with `this === undefined`, so every
        // class-based port failed this command with a TypeError that looked like a
        // bug in the caller's handler.
        const handler = this.commandPort.snapshotIntegrity;
        if (!handler) {
          throw new EdgeError('E_UNKNOWN_COMMAND', 'this host does not implement snapshotIntegrity');
        }
        return await handler.call(this.commandPort, request);
      }
      default:
        throw new EdgeError('E_UNKNOWN_COMMAND', `unknown command: ${cmd}`);
    }
  }

  private respond(socket: net.Socket, frame: unknown): void {
    writeFrame(socket, frame);
  }
}
