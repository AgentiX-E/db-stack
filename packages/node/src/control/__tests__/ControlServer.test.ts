/**
 * The control listener, exercised over a real socket.
 *
 * Every case binds an ephemeral port, sends a real HTTP request and reads a
 * real response: the assertions are about status lines, headers and bodies, not
 * about calls made to a fake. The mTLS cases use certificates generated at test
 * time so the handshake is the deployment handshake.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';

import { CONTROL_ROUTES } from '../controlApi.js';
import { ControlServer, type ControlPeer } from '../server/ControlServer.js';
import { PortRejectionError } from '../server/PortRejection.js';
import { testCertificates } from './test-certs.js';

interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  readonly json: unknown;
}

interface CallOptions {
  readonly method?: string;
  readonly path: string;
  readonly body?: string;
  readonly tls?: { ca: Buffer; cert: Buffer; key: Buffer; servername: string };
}

function call(port: number, options: CallOptions): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const send = options.tls === undefined ? httpRequest : httpsRequest;
    const request = send(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        ...(options.body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
        ...(options.tls ?? {}),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json });
        });
      },
    );
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

const servers: ControlServer[] = [];

async function listening(options: ConstructorParameters<typeof ControlServer>[0]): Promise<ControlServer> {
  const server = new ControlServer(options);
  await server.start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
});

const readOnly = (): readonly ['read'] => ['read'] as const;
const admin = (): readonly ['read', 'admin'] => ['read', 'admin'] as const;

describe('what the listener does with a request', () => {
  it('answers health with the identity it was given and a monotonic uptime', async () => {
    let clock = 5_000;
    const server = await listening({
      port: 0,
      identity: { role: 'witness', pid: 4_242, modules: ['cluster', 'control'] },
      authorize: readOnly,
      now: () => clock,
    });
    clock = 5_250;

    const answer = await call(server.port!, { path: '/control/health' });

    expect(answer.status).toBe(200);
    expect(answer.json).toEqual({
      alive: true,
      pid: 4_242,
      role: 'witness',
      uptimeMs: 250,
      // The modules the host declared, not the endpoints this listener installed:
      // the two numbers coincidentally matched for as long as nobody read the field.
      modules: 2,
    });
    expect(answer.headers['content-type']).toBe('application/json; charset=utf-8');
  });

  it('reports zero modules for a host that declared none, never the route count', async () => {
    const server = await listening({ port: 0, authorize: readOnly });

    const answer = await call(server.port!, { path: '/control/health' });

    // This listener serves every route without a single capability port, so a count
    // of handlers would be large and a count of modules is zero. The second is the
    // only one of the two that is a fact about the process.
    const modules = (answer.json as { modules: number }).modules;
    expect(modules).toBe(0);
    expect(modules).not.toBe(CONTROL_ROUTES.length);
  });

  it('refuses an unknown path with a problem document, not an empty 200', async () => {
    const server = await listening({ port: 0, authorize: admin });
    const answer = await call(server.port!, { path: '/control/nope' });

    expect(answer.status).toBe(404);
    expect(answer.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(answer.json).toMatchObject({ code: 'E_UNKNOWN_ENDPOINT', status: 404, instance: '/control/nope' });
  });

  it('names the permitted methods when the path exists but the method does not', async () => {
    const server = await listening({ port: 0, authorize: admin });
    const answer = await call(server.port!, { method: 'DELETE', path: '/control/health' });

    expect(answer.status).toBe(405);
    expect(answer.headers.allow).toBe('GET');
    expect(answer.json).toMatchObject({ code: 'E_METHOD_NOT_ALLOWED' });
  });

  it('ignores a query string and a fragment when matching the path', async () => {
    const server = await listening({ port: 0, authorize: readOnly });
    const answer = await call(server.port!, { path: '/control/health?verbose=1' });
    expect(answer.status).toBe(200);
  });

  it('keeps a query parameter named __proto__ out of the prototype chain', async () => {
    const server = await listening({
      port: 0,
      authorize: readOnly,
      handlers: {
        'C-01': (context) => ({
          body: {
            // The parameter is a parameter: it arrives as an own key...
            own: Object.prototype.hasOwnProperty.call(context.query, '__proto__'),
            value: context.query['__proto__'],
            // ...and the map it arrives in has nothing above it to reach.
            prototype: Object.getPrototypeOf(context.query),
          },
        }),
      },
    });

    const answer = await call(server.port!, {
      path: '/control/health?__proto__=polluted&constructor=boom',
    });

    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ own: true, value: 'polluted', prototype: null });
    // The write did not reach a shared prototype, so no object gained the key.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('fails closed when no authorization port is registered', async () => {
    const server = await listening({ port: 0 });
    const answer = await call(server.port!, { path: '/control/health' });

    expect(answer.status).toBe(501);
    expect(answer.json).toMatchObject({ code: 'E_CAPABILITY_GAP' });
    expect(String((answer.json as { detail: string }).detail)).toContain('authorization port');
  });

  it('refuses a scope the caller does not hold, and allows one it does', async () => {
    const server = await listening({
      port: 0,
      authorize: readOnly,
      handlers: { 'C-04': () => ({ body: { applied: true } }) },
    });

    const refused = await call(server.port!, { method: 'PUT', path: '/control/config', body: '{}' });
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject({ code: 'E_SCOPE_DENIED', detail: expect.stringContaining('admin') });

    const allowed = await call(server.port!, { path: '/control/health' });
    expect(allowed.status).toBe(200);
  });

  it('refuses an endpoint the build has no handler for', async () => {
    const server = await listening({ port: 0, authorize: admin });
    const answer = await call(server.port!, { path: '/control/status' });

    expect(answer.status).toBe(501);
    expect(answer.json).toMatchObject({ code: 'E_CAPABILITY_GAP', detail: expect.stringContaining('C-02') });
  });

  it('reports a throwing handler as a named failure instead of dropping the connection', async () => {
    const server = await listening({
      port: 0,
      authorize: admin,
      handlers: {
        'C-02': () => {
          throw new Error('engine went away');
        },
      },
    });
    const answer = await call(server.port!, { path: '/control/status' });

    expect(answer.status).toBe(500);
    expect(answer.json).toMatchObject({
      code: 'E_HANDLER_FAILED',
      detail: expect.stringContaining('engine went away'),
    });
  });

  it('reports a port that blames the caller as a malformed request, not a failure', async () => {
    const server = await listening({
      port: 0,
      authorize: () => ['read', 'admin', 'audit'] as const,
      handlers: {
        'C-29': () => {
          throw new PortRejectionError('the cursor "abc" is not one this node issued');
        },
      },
    });
    const answer = await call(server.port!, { path: '/control/audit/events?cursor=abc' });

    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({
      status: 400,
      code: 'E_PROTOCOL',
      title: 'Malformed request',
      instance: '/control/audit/events',
      detail: expect.stringContaining('the cursor "abc"'),
    });
  });

  it('keeps an untyped throw a failure, so the two are not confused', async () => {
    const server = await listening({
      port: 0,
      authorize: () => ['read', 'admin', 'audit'] as const,
      handlers: {
        'C-29': () => {
          throw Object.assign(new Error('the cursor "abc" is not one this node issued'), { status: 400 });
        },
      },
    });
    const answer = await call(server.port!, { path: '/control/audit/events?cursor=abc' });

    // An error object that merely *looks* like a refusal is still a handler fault:
    // the mapping keys on the class, so a host cannot turn a crash into a 400 by
    // decorating the exception with a status.
    expect(answer.status).toBe(500);
    expect(answer.json).toMatchObject({ code: 'E_HANDLER_FAILED' });
  });

  it('answers a request whose authorization port throws, and keeps serving', async () => {
    let calls = 0;
    const server = await listening({
      port: 0,
      authorize: () => {
        calls += 1;
        if (calls === 1) throw new Error('the policy store is unreadable');
        return ['read'] as const;
      },
      handlers: { 'C-01': () => ({ body: { alive: true } }) },
    });

    // The authorize callback is awaited outside any guard in a listener that is
    // invoked with `void`, so a throwing policy backend used to reject into
    // nowhere: the caller waited for a response that never came, and Node's
    // default unhandled-rejection policy took the process down. Both halves are
    // asserted here — the first request is answered as a failure, the second is
    // answered as work, on the same listener.
    const first = await call(server.port!, { path: '/control/health' });
    expect(first.status).toBe(500);
    expect(first.json).toMatchObject({
      code: 'E_HANDLER_FAILED',
      detail: expect.stringContaining('the policy store is unreadable'),
    });

    const second = await call(server.port!, { path: '/control/health' });
    expect(second.status).toBe(200);
    expect(second.json).toEqual({ alive: true });
  });

  it('hands a handler its path parameters and its parsed body', async () => {
    let observed: { faceId?: string; body?: unknown } = {};
    const server = await listening({
      port: 0,
      authorize: admin,
      handlers: {
        'C-08': (context) => {
          observed = { faceId: context.params.faceId, body: context.body };
          return { body: { drained: true, inFlight: 0, queueDepth: 0 } };
        },
      },
    });

    const answer = await call(server.port!, {
      method: 'POST',
      path: '/control/faces/edge-a/drain',
      body: JSON.stringify({ timeoutMs: 5_000 }),
    });

    expect(answer.status).toBe(200);
    expect(answer.json).toEqual({ drained: true, inFlight: 0, queueDepth: 0 });
    expect(observed).toEqual({ faceId: 'edge-a', body: { timeoutMs: 5_000 } });
  });

  it('decodes a percent-escaped path parameter', async () => {
    let faceId: string | undefined;
    const server = await listening({
      port: 0,
      authorize: readOnly,
      handlers: {
        'C-07': (context) => {
          faceId = context.params.faceId;
          return { body: {} };
        },
      },
    });
    await call(server.port!, { path: '/control/faces/edge%20a' });
    expect(faceId).toBe('edge a');
  });

  it('treats a malformed percent escape as no match rather than crashing', async () => {
    const server = await listening({ port: 0, authorize: readOnly });
    const answer = await call(server.port!, { path: '/control/faces/%E0%A4%A' });
    expect(answer.status).toBe(404);
    expect(answer.json).toMatchObject({ code: 'E_UNKNOWN_ENDPOINT' });
  });

  it('rejects a second listener on a port that is already taken', async () => {
    const first = await listening({ port: 0, authorize: readOnly });
    const second = new ControlServer({ port: first.port!, authorize: readOnly });
    await expect(second.start()).rejects.toThrow(/EADDRINUSE/);
    // The failed listener holds nothing, so a later stop is a no-op.
    await second.stop();
    expect(second.listening).toBe(false);
  });

  it('refuses a body that is not JSON, and one that is too large', async () => {
    const server = await listening({
      port: 0,
      authorize: admin,
      maxBodyBytes: 32,
      handlers: { 'C-04': () => ({ body: { applied: true } }) },
    });

    const malformed = await call(server.port!, { method: 'PUT', path: '/control/config', body: '{not json' });
    expect(malformed.status).toBe(400);
    expect(malformed.json).toMatchObject({ code: 'E_PROTOCOL' });

    const large = await call(server.port!, {
      method: 'PUT',
      path: '/control/config',
      body: JSON.stringify({ padding: 'x'.repeat(200) }),
    });
    expect(large.status).toBe(413);
    expect(large.json).toMatchObject({ code: 'E_REQUEST_TOO_LARGE', detail: expect.stringContaining('32') });
  });

  it('answers a request without a body with an undefined body rather than an empty object', async () => {
    let body: unknown = 'not-called';
    const server = await listening({
      port: 0,
      authorize: admin,
      handlers: {
        'C-15': (context) => {
          body = context.body;
          return { body: { version: 1 } };
        },
      },
    });
    await call(server.port!, { method: 'POST', path: '/control/cluster/checkpoint' });
    expect(body).toBeUndefined();
  });

  it('answers a handler that returns no body with null, and the status it chose', async () => {
    const server = await listening({
      port: 0,
      authorize: admin,
      handlers: { 'C-18': () => ({ status: 204, body: undefined }) },
    });
    const answer = await call(server.port!, { method: 'DELETE', path: '/control/cluster/partitions/p1' });
    expect(answer.status).toBe(204);
    expect(answer.text).toBe('');
  });

  it('reports its own lifecycle: port, listening, and a second start refused', async () => {
    const server = new ControlServer({ port: 0, authorize: readOnly });
    expect(server.port).toBeNull();
    expect(server.listening).toBe(false);

    const port = await server.start();
    expect(port).toBeGreaterThan(0);
    expect(server.listening).toBe(true);
    await expect(server.start()).rejects.toThrow(/already started/);

    await server.stop();
    expect(server.port).toBeNull();
    expect(server.listening).toBe(false);
    await server.stop(); // idempotent
  });

  it('exposes the problem predicate to handler authors', () => {
    expect(ControlServer.isProblem({ code: 'E_PROTOCOL', status: 400, title: 't', detail: 'd' })).toBe(true);
    expect(ControlServer.isProblem({})).toBe(false);
  });
});

describe('the built-in endpoints', () => {
  it('serves Prometheus text from the metrics port, with the right content type', async () => {
    const server = await listening({
      port: 0,
      authorize: readOnly,
      metrics: () => ({
        capturedAt: 1,
        points: [
          { name: 'writes_total', type: 'counter', value: 7, labels: [{ key: 'group', value: 'g1' }], timestamp: 1 },
        ],
      }),
    });

    const answer = await call(server.port!, { path: '/control/metrics' });
    expect(answer.status).toBe(200);
    expect(answer.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(answer.text).toBe('# TYPE writes_total counter\nwrites_total{group="g1"} 7\n');
  });

  it('refuses metrics when no registry was supplied', async () => {
    const server = await listening({ port: 0, authorize: readOnly });
    const answer = await call(server.port!, { path: '/control/metrics' });
    expect(answer.status).toBe(501);
    expect(answer.json).toMatchObject({ code: 'E_CAPABILITY_GAP', detail: expect.stringContaining('C-28') });
  });

  it('reports the dependencies this package declares, with their role', async () => {
    const server = await listening({ port: 0, authorize: readOnly });
    const answer = await call(server.port!, { path: '/control/dependencies' });

    expect(answer.status).toBe(200);
    const rows = answer.json as Array<{ name: string; kind: string; required: boolean; purpose: string | null }>;
    expect(rows.length).toBeGreaterThan(0);
    // Read from the real manifest, so a dependency added without a note shows up
    // here as `purpose: null` rather than silently.
    const s3 = rows.find((row) => row.name === '@aws-sdk/client-s3');
    expect(s3).toMatchObject({ kind: 'optional', required: false, purpose: 'Backup object storage' });
    const staging = rows.find((row) => row.name === '@aws-sdk/lib-storage');
    expect(staging).toMatchObject({ kind: 'optional', required: false });
    expect(rows).toEqual([...rows].sort((a, b) => (a.name < b.name ? -1 : 1)));
  });

  it('prefers a supplied dependency source over the manifest', async () => {
    const server = await listening({
      port: 0,
      authorize: readOnly,
      dependencies: () => [{ name: 'engine', kind: 'peer', required: true, purpose: 'host-provided store' }],
    });
    const answer = await call(server.port!, { path: '/control/dependencies' });
    expect(answer.json).toEqual([{ name: 'engine', kind: 'peer', required: true, purpose: 'host-provided store' }]);
  });
});

describe('mutual TLS', () => {
  const certificates = testCertificates();

  async function tlsServer(identityCheck?: (peer: ControlPeer) => void): Promise<ControlServer> {
    return listening({
      port: 0,
      tls: { key: certificates.serverKey, cert: certificates.serverCert, ca: certificates.ca },
      authorize: (peer, route) => {
        identityCheck?.(peer);
        return peer.authenticated ? admin() : [];
      },
      handlers: {
        'C-07': (context) => ({ body: { subject: context.peer.subject ?? null } }),
      },
    });
  }

  it('accepts a client that presents a certificate signed by the CA', async () => {
    let seen: ControlPeer | undefined;
    const server = await tlsServer((peer) => {
      seen = peer;
    });

    const answer = await call(server.port!, {
      path: '/control/faces/edge-a',
      tls: {
        ca: certificates.ca,
        cert: certificates.clientCert,
        key: certificates.clientKey,
        servername: 'localhost',
      },
    });

    expect(answer.status).toBe(200);
    expect(seen).toMatchObject({ authenticated: true, subject: 'operator' });
    expect(answer.json).toEqual({ subject: 'operator' });
  });

  it('refuses a client that presents no certificate at the handshake', async () => {
    const server = await tlsServer();

    await expect(
      call(server.port!, {
        path: '/control/health',
        tls: { ca: certificates.ca, cert: Buffer.alloc(0), key: Buffer.alloc(0), servername: 'localhost' },
      }),
    ).rejects.toThrow();
  });

  it('refuses a client certificate signed by a different CA', async () => {
    const server = await tlsServer();
    const foreign = testCertificates('foreign');
    await expect(
      call(server.port!, {
        path: '/control/health',
        tls: { ca: certificates.ca, cert: foreign.clientCert, key: foreign.clientKey, servername: 'localhost' },
      }),
    ).rejects.toThrow();
  });

  it('authenticates a certificate without a common name, and reports it as unnamed', async () => {
    let seen: ControlPeer | undefined;
    const server = await tlsServer((peer) => {
      seen = peer;
    });

    const answer = await call(server.port!, {
      path: '/control/health',
      tls: {
        ca: certificates.ca,
        cert: certificates.unnamedCert,
        key: certificates.unnamedKey,
        servername: 'localhost',
      },
    });

    expect(answer.status).toBe(200);
    expect(seen).toEqual({ authenticated: true, subject: null });
  });
});
