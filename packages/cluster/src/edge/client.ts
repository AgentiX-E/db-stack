/**
 * The framed client — one long connection, many requests, one reconnect.
 *
 * This is the half of the contract that a process boundary makes hard. Four
 * behaviours are non-negotiable, and each one exists because its absence has a
 * specific failure mode:
 *
 *   **Multiplexing.** Requests are correlated by `id` on a single connection, so
 *   a face does not need a connection per concurrent caller. A response whose id
 *   nobody is waiting for is ignored rather than treated as a protocol fault:
 *   a request that timed out is still in flight upstream, and its answer must not
 *   poison the connection.
 *
 *   **Serialized reconnect.** Two callers that both notice a dead socket must
 *   share one connection attempt. Otherwise each builds a socket and the second
 *   assignment overwrites the first handle — the first socket is then unreachable
 *   and never closed, and requests written to it disappear. A single in-flight
 *   promise is the whole fix.
 *
 *   **Bounded requests.** A request resolves, refuses with a code, or times out;
 *   it never waits forever. The deadline covers connect *and* response, because
 *   an unreachable upstream is the case a caller most needs an answer for.
 *
 *   **Named refusals.** `E_NOT_LEADER` arrives with `leaderPort`, and the client
 *   follows it once. "Once" matters: an unbounded follow loop turns a
 *   misconfigured topology into a request that never returns.
 */

import net from 'node:net';

import { asEdgeError, EdgeError, type EdgeErrorCode } from './errors';
import { encodeFrame, FrameDecoder } from './framing';

/** Reconnect policy. `maxAttempts: 0` retries until the request deadline. */
export interface FramedClientReconnectOptions {
  readonly enabled?: boolean;
  /** Base backoff between attempts, in milliseconds. */
  readonly backoffMs?: number;
  /** Attempts before giving up; `0` means "until the request deadline". */
  readonly maxAttempts?: number;
}

/** Construction options for {@link FramedClient}. */
export interface FramedClientOptions {
  readonly host?: string;
  readonly port: number;
  /** Deadline for one request, connect included. */
  readonly requestTimeoutMs?: number;
  /** Deadline for one connect attempt. */
  readonly connectTimeoutMs?: number;
  readonly reconnect?: FramedClientReconnectOptions;
}

/** Observable counters, for a health endpoint or a test. */
export interface FramedClientStats {
  readonly connected: boolean;
  readonly targetPort: number;
  readonly redirects: number;
  readonly reconnectAttempts: number;
  readonly inFlight: number;
}

/** The `ok:true` half of a response frame. */
interface FrameSuccess {
  readonly ok: true;
  readonly data: unknown;
}

/** The `ok:false` half, as received off the wire. */
interface FrameFailure {
  readonly ok: false;
  readonly error: EdgeErrorCode;
  readonly detail?: string;
  readonly leaderPort?: number;
  readonly leaderId?: string;
}

type FrameResponse = FrameSuccess | FrameFailure;

interface PendingRequest {
  readonly resolve: (response: FrameResponse) => void;
  readonly reject: (error: Error) => void;
}

const DEFAULTS = {
  requestTimeoutMs: 10_000,
  connectTimeoutMs: 3_000,
  reconnectBackoffMs: 120,
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * A multiplexed, reconnecting, deadline-bounded client for the frame protocol.
 */
export class FramedClient {
  private readonly host: string;
  private readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly reconnect: Required<FramedClientReconnectOptions>;

  private socket: net.Socket | null = null;
  private decoder = new FrameDecoder();
  private connectPromise: Promise<net.Socket> | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 0;
  private targetPort: number;
  private redirects = 0;
  private reconnectAttempts = 0;
  private closed = false;

  constructor(options: FramedClientOptions) {
    this.host = options.host ?? '127.0.0.1';
    this.targetPort = options.port;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs;
    this.reconnect = {
      enabled: options.reconnect?.enabled ?? true,
      backoffMs: options.reconnect?.backoffMs ?? DEFAULTS.reconnectBackoffMs,
      maxAttempts: options.reconnect?.maxAttempts ?? 0,
    };
  }

  /** Where this client currently points. Changes when a leader redirect is followed. */
  get port(): number {
    return this.targetPort;
  }

  /** True while a live socket is attached. */
  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  stats(): FramedClientStats {
    return {
      connected: this.connected,
      targetPort: this.targetPort,
      redirects: this.redirects,
      reconnectAttempts: this.reconnectAttempts,
      inFlight: this.pending.size,
    };
  }

  /**
   * Send one command and await its data.
   *
   * `payload` is merged into the request frame beside `id` and `cmd`, so a
   * caller writes `request('query', { op: 'get', key: 'k' })` and the peer sees
   * the same shape it would from any other face.
   */
  async request<T = unknown>(cmd: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) {
      throw new EdgeError('E_UPSTREAM_UNAVAILABLE', 'client is closed');
    }
    const deadline = Date.now() + this.requestTimeoutMs;
    // Connect first, outside the response deadline: an upstream that never
    // accepts must be reported as unreachable, not as a request that timed out.
    // The distinction is the whole value of the named codes. A redirect retries
    // this through `exchange`, which reconnects to the new target.
    return (await this.exchange(cmd, payload, deadline)) as T;
  }

  /** Close the connection and refuse every outstanding request. */
  close(): void {
    this.closed = true;
    const socket = this.socket;
    this.socket = null;
    this.failAll(new EdgeError('E_UPSTREAM_UNAVAILABLE', 'client closed'));
    if (socket) socket.destroy();
  }

  private async awaitResponse(
    socket: net.Socket,
    message: Record<string, unknown>,
    id: number,
    timeoutMs: number,
  ): Promise<FrameResponse> {
    return await new Promise<FrameResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new EdgeError('E_TIMEOUT', `no response within ${this.requestTimeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.roundTrip(socket, message, id).then(
        (response) => {
          clearTimeout(timer);
          resolve(response);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private async exchange(cmd: string, payload: Record<string, unknown>, deadline: number, hops = 0): Promise<unknown> {
    const socket = await this.ensureConnected(deadline);
    const id = ++this.nextId;
    const remaining = deadline - Date.now();
    const response = await this.awaitResponse(socket, { id, cmd, ...payload }, id, remaining);
    if (response.ok) return response.data;

    const hints =
      response.leaderPort === undefined && response.leaderId === undefined
        ? {}
        : {
            ...(response.leaderPort === undefined ? {} : { leaderPort: response.leaderPort }),
            ...(response.leaderId === undefined ? {} : { leaderId: response.leaderId }),
          };
    const error = new EdgeError(response.error, response.detail ?? response.error, hints);

    // Follow the leader hint exactly once. A second `E_NOT_LEADER` on the new
    // port is a topology that disagrees with itself; looping would hide that.
    if (
      response.error === 'E_NOT_LEADER' &&
      response.leaderPort !== undefined &&
      response.leaderPort !== this.targetPort &&
      hops === 0
    ) {
      this.redirects += 1;
      this.retarget(response.leaderPort);
      return await this.exchange(cmd, payload, deadline, hops + 1);
    }
    throw error;
  }

  private roundTrip(socket: net.Socket, message: Record<string, unknown>, id: number): Promise<FrameResponse> {
    // The socket is handed in rather than read from the field: between connecting
    // and writing, another in-flight request may have followed a leader hint and
    // replaced the connection. Writing to the socket this request was admitted on
    // is the only correct target.
    return new Promise<FrameResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        // A write that fails asynchronously is not handled here: the socket then
        // closes, and the close handler refuses every pending request with
        // `E_UPSTREAM_UNAVAILABLE`. One path for one condition.
        socket.write(encodeFrame(message));
      } catch (error) {
        this.pending.delete(id);
        reject(asEdgeError(error, 'E_PROTOCOL'));
      }
    });
  }

  private retarget(port: number): void {
    this.targetPort = port;
    const socket = this.socket;
    this.socket = null;
    if (socket) socket.destroy();
  }

  /**
   * The socket a request may write on, connecting first if there is none.
   *
   * The socket is *returned* rather than read back from the field afterwards: a
   * close or a redirect can land while a connect is being awaited, and a caller
   * that re-read `this.socket` would then write on a connection it never
   * admitted the request on. Sharing one attempt is what keeps two callers from
   * building two sockets.
   */
  private async ensureConnected(deadline: number): Promise<net.Socket> {
    const live = this.socket;
    if (live && !live.destroyed) return live;
    return await (this.connectPromise ?? this.beginConnect(deadline));
  }

  private beginConnect(deadline: number): Promise<net.Socket> {
    const attempt = this.connect(deadline);
    this.connectPromise = attempt;
    // Both settle paths clear the shared promise: every later caller must see
    // either a connected socket or a fresh attempt, never a stale rejection.
    const clear = (): void => {
      if (this.connectPromise === attempt) this.connectPromise = null;
    };
    void attempt.then(clear, clear);
    return attempt;
  }

  private async connect(deadline: number): Promise<net.Socket> {
    let attempts = 0;
    for (;;) {
      attempts += 1;
      this.reconnectAttempts = attempts;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new EdgeError('E_UPSTREAM_UNAVAILABLE', `upstream still unreachable after ${attempts - 1} attempt(s)`);
      }
      try {
        const socket = await this.openSocket(Math.min(this.connectTimeoutMs, remaining));
        return this.attach(socket);
      } catch (error) {
        // A client closed while it dialled has nothing left to retry: the socket
        // `attach` just refused was the last one it will ever be allowed to
        // open, so another attempt would only produce the same refusal later.
        if (this.closed) throw asEdgeError(error, 'E_UPSTREAM_UNAVAILABLE');
        const detail = asEdgeError(error, 'E_UPSTREAM_UNAVAILABLE').message;
        const exhausted = this.reconnect.maxAttempts > 0 && attempts >= this.reconnect.maxAttempts;
        if (!this.reconnect.enabled || exhausted) {
          throw new EdgeError(
            'E_UPSTREAM_UNAVAILABLE',
            `upstream ${this.host}:${this.targetPort} unreachable after ${attempts} attempt(s): ${detail}`,
          );
        }
        const backoff = Math.min(this.reconnect.backoffMs * attempts, Math.max(0, deadline - Date.now()));
        if (backoff > 0) await sleep(backoff);
      }
    }
  }

  private openSocket(timeoutMs: number): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.targetPort });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new EdgeError('E_TIMEOUT', `connect to ${this.host}:${this.targetPort} timed out`));
      }, timeoutMs);
      timer.unref?.();
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(socket);
      });
      socket.once('error', (error: Error) => {
        clearTimeout(timer);
        reject(new EdgeError('E_UPSTREAM_UNAVAILABLE', error.message));
      });
    });
  }

  /**
   * Adopt a freshly connected socket, unless the client closed while it dialled.
   *
   * A close that lands mid-connect must win. Without this check the socket built
   * after the close would outlive the client that owns it — nothing left to
   * destroy it — and the request that triggered the dial would be served by a
   * client that has already promised to refuse it.
   */
  private attach(socket: net.Socket): net.Socket {
    if (this.closed) {
      socket.destroy();
      throw new EdgeError('E_UPSTREAM_UNAVAILABLE', 'client was closed while connecting');
    }
    this.socket = socket;
    this.decoder = new FrameDecoder();
    socket.on('data', (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = this.decoder.push(chunk);
      } catch (error) {
        this.failAll(asEdgeError(error, 'E_PROTOCOL'));
        socket.destroy();
        return;
      }
      for (const message of messages) this.settle(message);
    });
    socket.on('error', () => {
      // A 'close' follows, and that is where the pending requests are refused.
      // Listening here only prevents an unhandled 'error' event from throwing.
    });
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null;
      this.failAll(new EdgeError('E_UPSTREAM_UNAVAILABLE', 'connection closed'));
    });
    return socket;
  }

  private settle(message: unknown): void {
    if (message === null || typeof message !== 'object') return;
    const frame = message as Record<string, unknown>;
    const id = frame['id'];
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    // A late answer to a request that already timed out: discard it. The id is
    // never reused, so it cannot be mistaken for a newer request.
    if (!pending) return;
    this.pending.delete(id);
    if (frame['ok'] === true) {
      pending.resolve({ ok: true, data: frame['data'] });
      return;
    }
    const failure: FrameFailure = {
      ok: false,
      error: (typeof frame['error'] === 'string' ? frame['error'] : 'E_PROTOCOL') as EdgeErrorCode,
      ...(typeof frame['detail'] === 'string' ? { detail: frame['detail'] } : {}),
      ...(typeof frame['leaderPort'] === 'number' ? { leaderPort: frame['leaderPort'] } : {}),
      ...(typeof frame['leaderId'] === 'string' ? { leaderId: frame['leaderId'] } : {}),
    };
    pending.resolve(failure);
  }

  private failAll(error: Error): void {
    if (this.pending.size === 0) return;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) request.reject(error);
  }
}
