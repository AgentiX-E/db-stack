/**
 * The control listener.
 *
 * A separate socket from the data face, serving the endpoints declared in
 * `controlApi.ts`. Three properties are structural rather than configurable:
 *
 *   1. **Derived, not duplicated.** Routing walks the contract table. An
 *      endpoint the contract does not declare cannot be reached, and one it
 *      declares is reachable in the same commit.
 *   2. **Fail-closed.** A missing authorization port, a missing handler, an
 *      unreadable manifest — each is a named problem document, never a silent
 *      success with an empty body.
 *   3. **Zero new dependencies.** `node:http`, `node:https` and `node:tls` are
 *      enough for mTLS, routing, streaming and problem documents.
 *
 * The listener holds no engine handle: every effect arrives through an injected
 * handler, so the same server fronts any engine the host runs.
 */

import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpsServer } from 'node:https';
import type { TLSSocket } from 'node:tls';

import { CONTROL_ROUTES, type ControlRoute, type ControlScope } from '../controlApi.js';
import { buildControlHandlers } from '../surface.js';
import type { ControlHostPorts } from '../ports.js';
import type { MetricsSnapshot } from '../../core/types.js';
import type { SuperAdminGate } from '../../auth/identity/SuperAdminGate.js';
import { isControlProblem, problem, type ControlProblem } from './Problem.js';
import { PortConflictError, PortRejectionError } from './PortRejection.js';
import { manifestDependencies, type ControlDependency } from './dependencies.js';
import { renderPrometheus } from './prometheus.js';

/** TLS material for the listener. `ca` is required: client certificates are verified against it. */
export interface ControlTlsOptions {
  readonly key: string | Buffer;
  readonly cert: string | Buffer;
  readonly ca: string | Buffer;
  /** Refuse a client that presents no valid certificate. Default: true. */
  readonly rejectUnauthorized?: boolean;
}

/** What the listener knows about the caller. */
export interface ControlPeer {
  /** True when the connection is mutually authenticated. */
  readonly authenticated: boolean;
  /** Client certificate subject common name, or `null` when the caller has none. */
  readonly subject: string | null;
}

/** Everything a handler receives. */
export interface ControlRequestContext {
  readonly route: ControlRoute;
  /** Path parameters, decoded, keyed by the template name. */
  readonly params: Readonly<Record<string, string>>;
  /** Query-string parameters, decoded. A repeated name keeps its last value. */
  readonly query: Readonly<Record<string, string>>;
  /** Parsed JSON body, or `undefined` for a request without one. */
  readonly body: unknown;
  readonly peer: ControlPeer;
}

/** What a handler returns. */
export interface ControlReply {
  readonly status?: number;
  readonly body?: unknown;
  readonly contentType?: string;
}

/**
 * An endpoint implementation.
 *
 * Throwing produces `E_HANDLER_FAILED`, with one exception: a `PortRejectionError`
 * is the port blaming the request, and becomes `400 E_PROTOCOL` instead. The two
 * are deliberately not the same answer — see `PortRejection.ts`.
 */
export type ControlHandler = (context: ControlRequestContext) => ControlReply | Promise<ControlReply>;

/** How the listener is configured. */
export interface ControlServerOptions {
  /** Port to bind; `0` binds an ephemeral one, which `start()` reports. */
  readonly port: number;
  readonly host?: string;
  /** When supplied, the listener requires mTLS. */
  readonly tls?: ControlTlsOptions;
  /**
   * Scopes the caller holds. Absent means no caller holds any: every endpoint
   * refuses with `E_CAPABILITY_GAP` rather than assuming trust.
   */
  readonly authorize?: (
    peer: ControlPeer,
    route: ControlRoute,
  ) => readonly ControlScope[] | Promise<readonly ControlScope[]>;
  /**
   * The SuperAdmin gate for routes whose scope is `superadmin`.
   *
   * Such a route is never decided by `authorize`: it requires this gate to name
   * the caller's principal as a SuperAdmin (`SuperAdminGate.requireSuperAdmin`).
   * Absent means nobody is a SuperAdmin, and every `superadmin` route refuses
   * with `E_SUPERADMIN_REQUIRED` — the default-deny side of the gate.
   */
  readonly superAdmin?: SuperAdminGate;
  /**
   * The principal identity the SuperAdmin gate is asked about. Defaults to the
   * mTLS client certificate subject (`ControlPeer.subject`), which is `null`
   * over plain HTTP.
   */
  readonly principal?: (peer: ControlPeer) => string | null;
  /** Handlers keyed by route id (`C-01` …). Overrides the built-ins. */
  readonly handlers?: Readonly<Record<string, ControlHandler>>;
  /**
   * The capabilities this host can answer.
   *
   * Supplying ports installs a handler for every non-built-in endpoint; each
   * one refuses by name where its callback is absent. Absent ports leave the
   * surface unimplemented, which is also a named refusal (`E_CAPABILITY_GAP`).
   */
  readonly capabilities?: ControlHostPorts;
  /** Source for `/control/metrics`. */
  readonly metrics?: () => MetricsSnapshot;
  /** Source for `/control/dependencies`. Defaults to this package's manifest. */
  readonly dependencies?: () => ControlDependency[];
  /** Identity reported by `/control/health`. */
  readonly identity?: {
    readonly role?: string;
    readonly pid?: number;
    /**
     * The modules this host loaded, by name.
     *
     * C-01 answers with their count. It used to answer `handlers.size` — the number
     * of endpoints installed — which is not a fact about modules at all: a node with
     * one face and one group reported the same number as an empty one, because both
     * serve the same thirty-six routes. A count of nothing is better than a count of
     * the wrong thing, and a host that knows what it loaded says so here.
     */
    readonly modules?: readonly string[];
  };
  /** Request body limit. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
}

const DEFAULT_MAX_BODY = 1024 * 1024;

/** Outcome of reading a request body: either the value or the refusal to send. */
type BodyRead =
  { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly problem: ControlProblem };

/** Split a path into segments, ignoring the leading and trailing slash. */
function segmentsOf(path: string): string[] {
  return path.split('/').filter((part) => part.length > 0);
}

/**
 * An empty string map with no prototype.
 *
 * Both a query string and a path template name properties, and a caller is free to
 * name `__proto__` or `constructor`. On an ordinary object that assignment reaches the
 * prototype chain, so one request would either write into a shared prototype or read a
 * built-in function as though it were a filter value. A map with nothing above it has
 * nowhere for such a name to go: both names arrive as ordinary keys, and a handler that
 * asks for a parameter it was not given still reads `undefined`.
 */
function emptyMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

/**
 * Decode a query string, or `null` when an escape is malformed.
 *
 * A malformed escape cannot name a filter, and silently dropping it would turn
 * "the last twenty events" into "the first twenty" — so it is refused.
 */
function queryOf(instance: string): Record<string, string> | null {
  const index = instance.indexOf('?');
  if (index < 0) return emptyMap();
  const query = emptyMap();
  for (const pair of instance.slice(index + 1).split('&')) {
    if (pair.length === 0) continue;
    const equals = pair.indexOf('=');
    const name = equals < 0 ? pair : pair.slice(0, equals);
    const value = equals < 0 ? '' : pair.slice(equals + 1);
    try {
      query[decodeURIComponent(name)] = decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      return null;
    }
  }
  return query;
}

/** Match one route template against the request path. */
function matchPath(template: string, path: string): Record<string, string> | null {
  const templateParts = segmentsOf(template);
  const pathParts = segmentsOf(path);
  if (templateParts.length !== pathParts.length) return null;
  // The same map the query string uses, for the same reason: a parameter name is a
  // property key, and `{}` would let a template named `{__proto__}` reach the prototype
  // chain. Templates are written by the deployment rather than by a request, so this is
  // the cheap half of the rule — but a handler that reads a parameter and a handler that
  // reads a filter should not disagree about what a map is.
  const params = emptyMap();
  for (let i = 0; i < templateParts.length; i++) {
    const part = templateParts[i]!;
    const actual = pathParts[i]!;
    if (part.startsWith('{') && part.endsWith('}')) {
      try {
        params[part.slice(1, -1)] = decodeURIComponent(actual);
      } catch {
        // A malformed percent escape cannot name a resource; treat it as no match.
        return null;
      }
    } else if (part !== actual) {
      return null;
    }
  }
  return params;
}

/** The control listener. Construct, `start()`, serve, `stop()`. */
export class ControlServer {
  private readonly options: ControlServerOptions;
  private readonly handlers: Map<string, ControlHandler>;
  private server: Server | null = null;
  private boundPort: number | null = null;
  private startedAt = 0;
  private dependenciesCache: ControlDependency[] | null = null;

  constructor(options: ControlServerOptions) {
    this.options = options;
    this.handlers = new Map();
    if (options.capabilities !== undefined) {
      for (const [id, handler] of Object.entries(buildControlHandlers(options.capabilities))) {
        this.handlers.set(id, handler);
      }
    }
    this.installBuiltIns();
    // Explicit handlers win over both the surface and the built-ins: a
    // deployment replacing one endpoint should not have to replace the rest.
    for (const [id, handler] of Object.entries(options.handlers ?? {})) {
      this.handlers.set(id, handler);
    }
  }

  /** The port the listener actually bound, or `null` before `start()`. */
  get port(): number | null {
    return this.boundPort;
  }

  /** Whether the listener is bound. */
  get listening(): boolean {
    return this.server !== null && this.boundPort !== null;
  }

  /** Bind and begin serving. Resolves once the socket is listening. */
  async start(): Promise<number> {
    if (this.server !== null) throw new Error('ControlServer: already started');
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      void this.handle(request, response);
    };
    const server =
      this.options.tls === undefined
        ? createHttpServer(handler)
        : createHttpsServer(
            {
              key: this.options.tls.key,
              cert: this.options.tls.cert,
              ca: this.options.tls.ca,
              requestCert: true,
              rejectUnauthorized: this.options.tls.rejectUnauthorized ?? true,
            },
            handler,
          );

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.options.port, this.options.host);
    });

    // The listener is always TCP, so the address is always an AddressInfo.
    const port = (server.address() as AddressInfo).port;
    this.boundPort = port;
    this.startedAt = this.clock();
    this.server = server;
    return port;
  }

  /** Close the listener and wait for open connections to end. */
  async stop(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    this.boundPort = null;
    await new Promise<void>((resolve) => {
      // `close()` only reports an error when the server was not running, which
      // the guard above already excludes.
      server.close(() => {
        resolve();
      });
    });
  }

  // ── Request handling ──────────────────────────────────────

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // `node:http` sets both for every parsed request; the types are optional
    // because a socket can be handed over before parsing completes.
    const instance = request.url as string;
    const path = instance.split('?')[0] as string;
    const method = (request.method as string).toUpperCase();

    let matched: { route: ControlRoute; params: Record<string, string> } | null = null;
    const allowed: string[] = [];
    for (const route of CONTROL_ROUTES) {
      const params = matchPath(route.path, path);
      if (params === null) continue;
      if (route.method === method) {
        matched = { route, params };
        break;
      }
      allowed.push(route.method);
    }

    if (matched === null) {
      if (allowed.length > 0) {
        response.setHeader('allow', [...new Set(allowed)].join(', '));
        this.sendProblem(response, problem('E_METHOD_NOT_ALLOWED', 405, `${method} is not defined on ${path}`, path));
        return;
      }
      this.sendProblem(response, problem('E_UNKNOWN_ENDPOINT', 404, `no endpoint is defined at ${path}`, path));
      return;
    }

    const peer = this.peerOf(request);
    const query = queryOf(instance);
    if (query === null) {
      this.sendProblem(
        response,
        problem('E_PROTOCOL', 400, 'the query string contains a malformed percent escape', path),
      );
      return;
    }
    const handler = this.handlers.get(matched.route.id);
    if (handler === undefined) {
      this.sendProblem(
        response,
        problem('E_CAPABILITY_GAP', 501, `endpoint ${matched.route.id} has no handler in this build`, path),
      );
      return;
    }

    if (this.options.authorize === undefined) {
      this.sendProblem(
        response,
        problem('E_CAPABILITY_GAP', 501, 'no authorization port is registered: no caller holds any scope', path),
      );
      return;
    }

    // Everything below runs under one guard, including the authorization call and
    // the body read. The listener is invoked with `void`, so a rejection raised
    // outside this block has no owner: the caller waits for an answer that never
    // comes and Node's unhandled-rejection policy terminates the process — one
    // unreadable policy store would take the control plane of a live node with it.
    try {
      if (matched.route.scope === 'superadmin') {
        const refusal = this.superAdminRefusal(matched.route, peer, path);
        if (refusal !== null) {
          this.sendProblem(response, refusal);
          return;
        }
      } else {
        const scopes = await this.options.authorize(peer, matched.route);
        if (!scopes.includes(matched.route.scope)) {
          this.sendProblem(
            response,
            problem('E_SCOPE_DENIED', 403, `${matched.route.id} requires the "${matched.route.scope}" scope`, path),
          );
          return;
        }
      }

      const read = await this.readBody(request);
      if (!read.ok) {
        this.sendProblem(response, read.problem);
        return;
      }

      const reply = await handler({
        route: matched.route,
        params: matched.params,
        query,
        body: read.body,
        peer,
      });
      this.send(response, reply);
    } catch (error) {
      // A port that refuses the caller's own input is not a node failure. The
      // distinction has to be made here, at the only place that sees every
      // exception on its way to a status line. A plain `Error` from the audit
      // adapter meant that "your cursor is not an offset" reached callers as
      // `500 E_HANDLER_FAILED` — a lie about the node, a 5xx on the alerting
      // path, and a client that retries a request only it can fix.
      if (error instanceof PortConflictError) {
        this.sendProblem(response, problem('E_CONFLICT', 409, error.message, path));
        return;
      }
      if (error instanceof PortRejectionError) {
        this.sendProblem(response, problem('E_PROTOCOL', 400, error.message, path));
        return;
      }
      this.sendProblem(
        response,
        problem('E_HANDLER_FAILED', 500, `endpoint ${matched.route.id} failed: ${(error as Error).message}`, path),
      );
    }
  }

  /** Why a `superadmin` route refuses this caller, or `null` when the gate admits it. */
  private superAdminRefusal(route: ControlRoute, peer: ControlPeer, path: string): ControlProblem | null {
    const gate = this.options.superAdmin;
    if (gate === undefined) {
      return problem(
        'E_SUPERADMIN_REQUIRED',
        403,
        `${route.id} requires a SuperAdmin principal, and this listener has no SuperAdmin gate configured`,
        path,
      );
    }
    const principal = this.options.principal === undefined ? peer.subject : this.options.principal(peer);
    if (principal === null) {
      return problem('E_SUPERADMIN_REQUIRED', 403, `${route.id} requires an authenticated principal`, path);
    }
    const verdict = gate.requireSuperAdmin(principal, route.id);
    if (!verdict.allowed) {
      return problem(
        'E_SUPERADMIN_REQUIRED',
        403,
        `${route.id} requires a SuperAdmin principal; "${principal}" is not one`,
        path,
      );
    }
    return null;
  }

  /** Caller identity from the TLS socket; anonymous when the listener is plain HTTP. */
  private peerOf(request: IncomingMessage): ControlPeer {
    if (this.options.tls === undefined) return { authenticated: true, subject: null };
    const socket = request.socket as TLSSocket;
    const certificate = socket.getPeerCertificate();
    const subject = certificate.subject.CN;
    return {
      authenticated: socket.authorized !== false,
      subject: typeof subject === 'string' ? subject : null,
    };
  }

  /** Read and parse a JSON body. A refusal is returned, never thrown. */
  private async readBody(request: IncomingMessage): Promise<BodyRead> {
    const limit = this.options.maxBodyBytes ?? DEFAULT_MAX_BODY;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.from(chunk as Buffer);
      total += buffer.length;
      if (total > limit) {
        return {
          ok: false,
          problem: problem('E_REQUEST_TOO_LARGE', 413, `the request body exceeds ${String(limit)} bytes`),
        };
      }
      chunks.push(buffer);
    }
    if (total === 0) return { ok: true, body: undefined };
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return { ok: true, body: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, problem: problem('E_PROTOCOL', 400, 'the request body is not valid JSON') };
    }
  }

  // ── Responses ─────────────────────────────────────────────

  private send(response: ServerResponse, reply: ControlReply): void {
    const status = reply.status ?? 200;
    const contentType = reply.contentType ?? 'application/json; charset=utf-8';
    // A handler that returns no body answers with `null`, which is valid JSON
    // and keeps the content length honest.
    const payload = reply.body === undefined ? null : reply.body;
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    response.writeHead(status, { 'content-type': contentType, 'content-length': Buffer.byteLength(body) });
    response.end(body);
  }

  private sendProblem(response: ServerResponse, document: ControlProblem): void {
    const body = JSON.stringify(document);
    response.writeHead(document.status, {
      'content-type': 'application/problem+json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    });
    response.end(body);
  }

  // ── Built-in endpoints ────────────────────────────────────

  private installBuiltIns(): void {
    const install = (id: string, handler: ControlHandler): void => {
      if (!this.handlers.has(id)) this.handlers.set(id, handler);
    };

    install('C-01', () => ({
      body: {
        alive: true,
        pid: this.options.identity?.pid ?? process.pid,
        role: this.options.identity?.role ?? 'node',
        uptimeMs: this.clock() - this.startedAt,
        // Declared modules, not installed handlers. The two were the same field for
        // as long as nobody read it closely; a health answer that moves when an
        // endpoint is added is answering a different question than the one asked.
        modules: this.options.identity?.modules?.length ?? 0,
      },
    }));

    const metrics = this.options.metrics;
    if (metrics !== undefined) {
      install('C-28', () => ({
        contentType: 'text/plain; version=0.0.4; charset=utf-8',
        body: renderPrometheus(metrics()),
      }));
    }

    install('C-36', () => ({ body: this.dependencies() }));
  }

  /** Dependency rows, read from the manifest once and then reused. */
  private dependencies(): ControlDependency[] {
    if (this.dependenciesCache === null) {
      this.dependenciesCache =
        this.options.dependencies !== undefined ? this.options.dependencies() : manifestDependencies();
    }
    return this.dependenciesCache;
  }

  private clock(): number {
    return this.options.now !== undefined ? this.options.now() : Date.now();
  }

  /** Whether a value is a problem document, re-exported for handler authors. */
  static isProblem(value: unknown): value is ControlProblem {
    return isControlProblem(value);
  }
}
