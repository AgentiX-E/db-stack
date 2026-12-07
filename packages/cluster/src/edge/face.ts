/**
 * The access face — a separate process, a bounded queue, and no state of its own.
 *
 * A face exists for one reason: to absorb a burst that the commit pipeline
 * cannot. The pipeline accepts {@link SUBMIT_PIPELINE_MAX} proposals at a time
 * because that is what one raft-core pipeline can carry; everything above that
 * has to wait *somewhere*, and the place it waits decides what an operator sees.
 * Waiting inside the core means the refusal surfaces as a timeout with no
 * cause. Waiting in the face means the face knows how many are waiting, refuses
 * with `E_PIPELINE_FULL` when the queue is full, and keeps the core's latency
 * flat. So the face's admission window is sized from the same constant the core
 * uses — {@link resolveEdgeConfig} refuses to build a face where they disagree.
 *
 * Three more rules shape the implementation:
 *
 *   **Every request gets an answer.** A handler failure, a malformed frame, a
 *   closed upstream — all of them become a response frame. A request that hangs
 *   is worse than a request that fails, because the caller cannot tell it apart
 *   from a slow success.
 *
 *   **The face holds no application state.** It caches no values, remembers no
 *   positions and writes nothing to disk. Every read goes upstream, so a face can
 *   be killed, replaced or scaled without touching the authority the cluster
 *   already has.
 *
 *   **Shutdown is drain-then-close.** New work is refused with
 *   `E_FACE_DRAINING`, in-flight work finishes, and only then does the listener
 *   close. That is what makes a rolling restart of one face invisible to the
 *   other.
 */

import net from 'node:net';

import { FramedClient } from './client';
import { resolveEdgeConfig, type EdgeConfigInput, type EdgeQueueSettings } from './config';
import { asEdgeError, EdgeError, toErrorFrame } from './errors';
import { writeFrame, FrameDecoder } from './framing';

/** Where the face listens and where it forwards. */
export interface FrameFaceOptions {
  readonly listen: { readonly host?: string; readonly port: number };
  /** An upstream address, or an already-constructed client the caller owns. */
  readonly upstream: { readonly host?: string; readonly port: number } | FramedClient;
  /** Admission settings. Validated against the commit pipeline on construction. */
  readonly queue?: {
    readonly maxInFlight?: number;
    readonly maxQueueDepth?: number;
    readonly overflowPolicy?: 'reject' | 'shed-oldest';
  };
  /**
   * The commit pipeline this face fronts.
   *
   * Only needed when the pipeline is not at its default ceiling; the pair
   * (`queue.maxInFlight`, `cluster.submitPipelineMax`) is validated together, so
   * a face can be sized for a tuned cluster without restating the ceiling.
   */
  readonly cluster?: { readonly submitPipelineMax?: number };
  readonly requestTimeoutMs?: number;
  /** How long a graceful close waits for in-flight work. */
  readonly graceMs?: number;
}

/** What a face reports about itself. Counters only; no application state. */
export interface FaceStats {
  readonly pid: number;
  readonly port: number;
  readonly served: number;
  readonly rejected: number;
  readonly upstreamErrors: number;
  readonly redirects: number;
  readonly maxObservedInFlight: number;
  readonly inFlight: number;
  readonly queueDepth: number;
  readonly draining: boolean;
  /**
   * The upstream this face is forwarding to right now.
   *
   * A face always has one, so this is a position rather than an option — and it is
   * the field that changes when a reload takes effect. A supervisor that reported
   * "port 7001" without saying which upstream it points at would be describing half
   * of what a reload changes.
   */
  readonly upstreamPort: number;
  /**
   * Entries of application state held by this process. Structurally zero: the
   * face owns no cache, no position and no snapshot. It is reported rather than
   * assumed so a test can assert the property instead of reading the source.
   */
  readonly cachedStateEntries: 0;
}

/**
 * What {@link FrameFace.reload} may change about a running face.
 *
 * Everything is optional, and an empty object is a valid request: it asks the face
 * whether it would accept a reload right now, which is the question a supervisor
 * wants answered before it decides to stop a process.
 */
export interface FaceReloadOptions {
  /** The upstream to forward to from now on. Omitted keeps the current one. */
  readonly upstream?: { readonly host?: string; readonly port: number };
  /**
   * The admission window new work is measured against. Omitted keeps the current
   * one.
   *
   * Partial in the same way construction is: a reload that only changes the queue
   * depth must not be forced to restate the window it is not touching, because the
   * value it would restate is the one it read a moment ago and a caller that gets it
   * wrong moves the window by accident.
   */
  readonly queue?: EdgeConfigInput['queue'];
  /** The cluster-derived ceiling the queue is sized against, when the face uses one. */
  readonly cluster?: { readonly submitPipelineMax?: number };
}

/** Whether a reload took effect. `false` is a face that is draining or closed. */
export interface FaceReloadOutcome {
  readonly applied: boolean;
}

interface QueuedRequest {
  readonly socket: net.Socket;
  readonly message: Record<string, unknown>;
}

const DEFAULT_GRACE_MS = 5_000;

/**
 * An independent, engine-agnostic protocol face.
 *
 * It speaks the frame protocol to clients and the same frame protocol upstream;
 * it understands neither SQL nor Raft. Every command is forwarded verbatim, so
 * a new command is a host-side change and never a face-side one.
 */
export class FrameFace {
  private readonly listenHost: string;
  private readonly listenPort: number;
  private queueSettings: EdgeQueueSettings;
  private readonly requestTimeoutMs: number;
  private readonly graceMs: number;
  private client: FramedClient;
  private ownsClient: boolean;
  /**
   * Upstreams replaced by {@link reload} while requests were still using them.
   * Closed as soon as the face is idle. See {@link retire}.
   */
  private readonly retired: FramedClient[] = [];

  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly queued: QueuedRequest[] = [];
  private inFlight = 0;
  private maxObservedInFlight = 0;
  private served = 0;
  private rejected = 0;
  private upstreamErrors = 0;
  private draining = false;
  private closed = false;
  private boundPort = 0;

  constructor(options: FrameFaceOptions) {
    this.listenHost = options.listen.host ?? '0.0.0.0';
    this.listenPort = options.listen.port;
    this.queueSettings = resolveEdgeConfig({
      queue: options.queue,
      ...(options.cluster === undefined ? {} : { cluster: options.cluster }),
    });
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    if (options.upstream instanceof FramedClient) {
      this.client = options.upstream;
      this.ownsClient = false;
    } else {
      this.client = new FramedClient({
        port: options.upstream.port,
        ...(options.upstream.host === undefined ? {} : { host: options.upstream.host }),
        requestTimeoutMs: this.requestTimeoutMs,
      });
      this.ownsClient = true;
    }
  }

  /** The port actually bound. Meaningful after {@link listen}. */
  get port(): number {
    return this.boundPort;
  }

  /** Counter snapshot for a health probe. */
  stats(): FaceStats {
    return {
      pid: process.pid,
      port: this.boundPort,
      served: this.served,
      rejected: this.rejected,
      upstreamErrors: this.upstreamErrors,
      redirects: this.client.stats().redirects,
      maxObservedInFlight: this.maxObservedInFlight,
      inFlight: this.inFlight,
      queueDepth: this.queued.length,
      draining: this.draining,
      upstreamPort: this.client.stats().targetPort,
      cachedStateEntries: 0,
    };
  }

  /** Bind and start accepting. Resolves once the listener is up. */
  async listen(): Promise<{ port: number }> {
    // `close` releases the upstream this face owns, so a closed face has nothing
    // to forward to. Refusing here is the difference between an operator seeing
    // "construct a new face" and seeing every request fail with `E_FACE_DRAINING`
    // on a socket the face was happy to accept.
    if (this.closed)
      throw new EdgeError('E_CONFIG_INCONSISTENT', 'face is closed; construct a new face to listen again');
    if (this.server) throw new EdgeError('E_CONFIG_INCONSISTENT', 'face is already listening');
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

  /**
   * Stop admitting new work and wait for what is already admitted.
   *
   * Resolves with `drained: false` on timeout rather than throwing: a caller
   * draining as part of a restart needs to know whether it is safe to stop, and
   * "no" is an answer, not an exception.
   */
  async drain(timeoutMs: number = this.graceMs): Promise<{ drained: boolean; inFlight: number; queueDepth: number }> {
    this.draining = true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && (this.inFlight > 0 || this.queued.length > 0)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return {
      drained: this.inFlight === 0 && this.queued.length === 0,
      inFlight: this.inFlight,
      queueDepth: this.queued.length,
    };
  }

  /** Drain, close the listener and the upstream. Resolves when the port is released. */
  async close(graceMs: number = this.graceMs): Promise<void> {
    this.closed = true;
    await this.drain(graceMs);
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.retireIdleClients();
    if (this.ownsClient) this.client.close();
    this.boundPort = 0;
  }

  /**
   * Point this face at a different upstream, or resize its admission window,
   * without dropping a single listener.
   *
   * The listener is the part clients hold and the upstream is the part that
   * changes when a state owner is replaced — a rolling upgrade, a failover, a
   * shard moving between groups. Rebuilding the face would hand clients a new port
   * to discover; a reload keeps the port and swaps what is behind it.
   *
   * A request already in flight is not interrupted. The upstream it is using is
   * retired rather than closed: it stays open, and keeps answering the requests it
   * already accepted, until the face has nothing left in flight. That is the
   * difference between a reload an operator can do during traffic and one they can
   * only do at a quiet moment.
   *
   * Refused while draining or closed, with `applied: false`. A face that has
   * promised to finish its work has no business starting new work somewhere else,
   * and a reload that took effect mid-drain would be the face quietly breaking
   * that promise. The refusal is an answer, not an exception — the same rule the
   * drain itself follows.
   */
  reload(options: FaceReloadOptions = {}): FaceReloadOutcome {
    if (this.closed || this.draining) return { applied: false };

    if (options.queue !== undefined) {
      // Resolved before anything is committed to, so a bad window is refused with
      // the face untouched rather than half-reloaded.
      this.queueSettings = resolveEdgeConfig({
        queue: options.queue,
        ...(options.cluster === undefined ? {} : { cluster: options.cluster }),
      });
    }

    if (options.upstream !== undefined) {
      const previous = this.client;
      const ownsPrevious = this.ownsClient;
      this.client = new FramedClient({
        port: options.upstream.port,
        ...(options.upstream.host === undefined ? {} : { host: options.upstream.host }),
        requestTimeoutMs: this.requestTimeoutMs,
      });
      this.ownsClient = true;
      // A client the caller handed over keeps its own lifetime: closing it would
      // end a connection this face was only ever borrowing.
      if (ownsPrevious) this.retire(previous);
    }

    return { applied: true };
  }

  /**
   * Park an upstream until the face is idle, then close it.
   *
   * `retired` is a list and not a slot: two reloads inside one long-running
   * request would otherwise drop the first retired client on the floor, and a
   * socket nobody closes is a peer that never learns the connection ended.
   */
  private retire(client: FramedClient): void {
    if (this.inFlight === 0 && this.queued.length === 0) {
      client.close();
      return;
    }
    this.retired.push(client);
  }

  /** Close every parked upstream once there is nothing left that could be using it. */
  private retireIdleClients(): void {
    if (this.inFlight > 0 || this.queued.length > 0) return;
    for (const client of this.retired.splice(0)) client.close();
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
        // The stream cannot be resynchronised: a length-prefixed reader that
        // cannot trust the prefix has no next frame. Answer, then hang up.
        this.respond(socket, toErrorFrame(null, asEdgeError(error, 'E_PROTOCOL')));
        socket.destroy();
        return;
      }
      for (const message of messages) this.admit(socket, message);
    });
    socket.on('error', () => {
      // 'close' follows; nothing else to do for a client-side reset.
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
    });
  }

  private admit(socket: net.Socket, message: unknown): void {
    if (message === null || typeof message !== 'object') {
      this.respond(socket, toErrorFrame(null, new EdgeError('E_PROTOCOL', 'frame body must be a JSON object')));
      return;
    }
    const request = message as Record<string, unknown>;
    if (typeof request['cmd'] !== 'string' || request['cmd'].length === 0) {
      this.respond(socket, toErrorFrame(request['id'] ?? null, new EdgeError('E_PROTOCOL', 'frame is missing a cmd')));
      return;
    }
    if (this.draining) {
      this.rejected += 1;
      this.respond(socket, toErrorFrame(request['id'], new EdgeError('E_FACE_DRAINING', 'face is draining')));
      return;
    }
    if (this.inFlight < this.queueSettings.maxInFlight) {
      void this.run({ socket, message: request });
      return;
    }
    if (this.queued.length >= this.queueSettings.maxQueueDepth) {
      if (this.queueSettings.overflowPolicy === 'shed-oldest' && this.queued.length > 0) {
        const shed = this.queued.shift();
        if (shed) {
          this.rejected += 1;
          this.respond(
            shed.socket,
            toErrorFrame(shed.message['id'], new EdgeError('E_PIPELINE_FULL', 'shed the oldest queued request')),
          );
        }
        this.queued.push({ socket, message: request });
        return;
      }
      this.rejected += 1;
      this.respond(
        socket,
        toErrorFrame(
          request['id'],
          new EdgeError(
            'E_PIPELINE_FULL',
            `in-flight window (${this.queueSettings.maxInFlight}) and queue (${this.queueSettings.maxQueueDepth}) are full`,
          ),
        ),
      );
      return;
    }
    this.queued.push({ socket, message: request });
  }

  private pump(): void {
    while (this.inFlight < this.queueSettings.maxInFlight && this.queued.length > 0) {
      // `queued.length > 0` is the loop condition, so the shift cannot be empty.
      void this.run(this.queued.shift() as QueuedRequest);
    }
  }

  private async run({ socket, message }: QueuedRequest): Promise<void> {
    this.inFlight += 1;
    if (this.inFlight > this.maxObservedInFlight) this.maxObservedInFlight = this.inFlight;
    const id = message['id'];
    const cmd = message['cmd'] as string;
    const payload: Record<string, unknown> = { ...message };
    delete payload['cmd'];
    delete payload['id'];
    try {
      const data = await this.client.request(cmd, payload);
      this.served += 1;
      this.respond(socket, { id, ok: true, data });
    } catch (error) {
      // Anything that is not an `EdgeError` is the face's own fault and gets the
      // face's own code, but it still gets an answer.
      const failure = asEdgeError(error, 'E_FACE_FAULT');
      if (failure.code === 'E_UPSTREAM_UNAVAILABLE') this.upstreamErrors += 1;
      this.respond(socket, toErrorFrame(id, failure));
    } finally {
      this.inFlight -= 1;
      this.pump();
      // Only now is a replaced upstream provably unused: every request that could
      // have been holding it has settled.
      this.retireIdleClients();
    }
  }

  private respond(socket: net.Socket, frame: unknown): void {
    writeFrame(socket, frame);
  }
}
