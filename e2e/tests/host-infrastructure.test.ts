/**
 * E2E — host-infrastructure evidence on the Runner (no product code involved).
 *
 * Three capabilities were deliberately kept out of the engine-agnostic packages
 * because they need host infrastructure: OIDC/JWKS signature verification,
 * PostgreSQL row-level security, and differential corpora against independent
 * processes. This suite supplies that infrastructure at the test layer only:
 *   AC-J4  a real HTTPS JWKS provider issues a token the host verifier accepts,
 *          and a forged one it refuses
 *   AC-D5  two independent TLS processes replay the same corpus and agree on a
 *          digest; an injected mutant is detected
 *   AC-R4  a real PostgreSQL server enforces RLS so two tenants cannot read
 *          each other's rows (RUNNER ONLY, gated on DBSTACK_PG_URL)
 *
 * Nothing here imports or modifies a product module. The engine packages stay
 * engine-agnostic; this is the evidence that the host boundary is testable.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import https from 'node:https';
import tls from 'node:tls';
import { ChildNode, getFreePorts, makeCertificates } from '../harness/support';
import { makeCorpora, compareRuns, stateDigest, applyCorpora } from '../harness/differential';
import { jwkToPem, verifyJwt, type Jwk } from '../harness/oidc-jwks';
import { buildRlsPolicy, classifyVisibility } from '../harness/rls';

const HARNESS = resolve(import.meta.dirname, '../harness');

function spawnWith(envKey: string, script: string, config: object, label: string): ChildNode {
  return new ChildNode(
    label,
    spawn(process.execPath, [join(HARNESS, script)], {
      env: { ...process.env, [envKey]: JSON.stringify(config) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    }),
  );
}

const children: ChildNode[] = [];
const track = (child: ChildNode): ChildNode => {
  children.push(child);
  return child;
};

afterAll(async () => {
  await Promise.all(children.map((child) => child.terminate()));
});

describe('OIDC/JWKS over a real HTTPS provider', () => {
  const certs = makeCertificates(1);
  let provider: ChildNode;
  let port = 0;
  let kid = '';
  let issuer = '';
  let audience = '';

  beforeAll(async () => {
    port = (await getFreePorts(1))[0]!;
    provider = track(
      spawnWith(
        'JWKS_PROVIDER_CONFIG',
        'jwks-provider.mjs',
        { port, host: '127.0.0.1', cert: certs.nodes[0], kid: 'provider-key-1' },
        'jwks-provider',
      ),
    );
    const ready = await provider.waitForType('ready', 30_000);
    const data = ready.data as { port: number; kid: string; issuer: string; audience: string };
    port = data.port;
    kid = data.kid;
    issuer = data.issuer;
    audience = data.audience;
  }, 60_000);

  const get = (path: string): Promise<string> =>
    new Promise((resolveBody, reject) => {
      https
        .get(
          {
            host: '127.0.0.1',
            port,
            path,
            ca: certs.caPem,
            servername: 'raft-node-1',
            rejectUnauthorized: true,
            minVersion: 'TLSv1.3',
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () => resolveBody(body));
          },
        )
        .on('error', reject);
    });

  it('AC-J4: fetches a real JWKS over TLS and verifies the issued token', async () => {
    const jwks = JSON.parse(await get('/.well-known/jwks.json')) as { keys: Jwk[] };
    expect(jwks.keys.length).toBe(1);
    expect(jwks.keys[0]!.kid).toBe(kid);
    const pem = jwkToPem(jwks.keys[0]!);

    const token = await get('/token?sub=alice');
    const result = verifyJwt(
      token,
      { [kid]: jwks.keys[0]! },
      {
        issuer,
        audience,
        nowMs: Date.now(),
        algorithms: ['RS256'],
      },
    );
    expect(result).toEqual({ valid: true });
  }, 30_000);

  const statusOf = (path: string): Promise<number> =>
    new Promise((resolveStatus, reject) => {
      https
        .get(
          {
            host: '127.0.0.1',
            port,
            path,
            ca: certs.caPem,
            servername: 'raft-node-1',
            rejectUnauthorized: true,
            minVersion: 'TLSv1.3',
          },
          (res) => {
            res.resume();
            res.on('end', () => resolveStatus(res.statusCode ?? 0));
          },
        )
        .on('error', reject);
    });

  it('AC-J4: an unknown path answers 404 over TLS', async () => {
    // The provider serves two routes and refuses every other path with a real HTTP
    // status rather than leaving a client to time out on an unanswered request.
    expect(await statusOf('/not-a-provider-route')).toBe(404);
  });

  it('AC-J4: a provider started without its configuration names the variable and exits 2', async () => {
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== 'JWKS_PROVIDER_CONFIG'),
    );
    const child = new ChildNode(
      'jwks-provider-bare',
      spawn(process.execPath, [join(HARNESS, 'jwks-provider.mjs')], {
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    );
    await child.waitForExit(15_000);
    expect(child.exitStatus).toBe(2);
    expect(child.stderrTail.join('\n')).toContain('JWKS_PROVIDER_CONFIG');
  });

  it('AC-J4: a second provider on an occupied port reports EADDRINUSE and stops cleanly', async () => {
    // The bind failure is reported as an error message over IPC, not an uncaught
    // exception, and the stop command still ends the process with status 0.
    const second = track(
      spawnWith(
        'JWKS_PROVIDER_CONFIG',
        'jwks-provider.mjs',
        { port, host: '127.0.0.1', cert: certs.nodes[0] },
        'jwks-provider-busy',
      ),
    );
    const error = await second.waitForType('error', 30_000);
    expect((error.data as { message: string }).message).toContain('EADDRINUSE');
    second.send({ cmd: 'stop' });
    await second.waitForExit(15_000);
    expect(second.exitStatus).toBe(0);
  });

  it('AC-J4: a token from another key is refused against this provider JWKS', async () => {
    const jwks = JSON.parse(await get('/.well-known/jwks.json')) as { keys: Jwk[] };
    const token = await get('/token?sub=bob');
    const parts = token.split('.');
    // Corrupt the signature while keeping the header/payload intact.
    const forged = `${parts[0]}.${parts[1]}.${'A'.repeat(parts[2]!.length)}`;
    const result = verifyJwt(
      forged,
      { [kid]: jwks.keys[0]! },
      {
        issuer,
        audience,
        nowMs: Date.now(),
        algorithms: ['RS256'],
      },
    );
    expect(result.valid).toBe(false);
  }, 30_000);
});

describe('Differential corpora over independent TLS processes', () => {
  const certs = makeCertificates(3);
  const workers: Array<{ child: ChildNode; port: number }> = [];
  const corpus = makeCorpora(2026, 300);

  beforeAll(async () => {
    const ports = await getFreePorts(3);
    for (let i = 0; i < 3; i += 1) {
      const child = track(
        spawnWith(
          'DIFFERENTIAL_WORKER_CONFIG',
          'differential-worker.mjs',
          { port: ports[i], host: '127.0.0.1', cert: certs.nodes[i] },
          `diff-worker-${i + 1}`,
        ),
      );
      await child.waitForType('ready', 30_000);
      workers.push({ child, port: ports[i]! });
    }
  }, 90_000);

  const replay = (index: number, mutate: boolean): Promise<{ digest: string; applied: number }> =>
    new Promise((resolveResult, reject) => {
      const target = workers[index]!;
      const socket = tls.connect(
        {
          host: '127.0.0.1',
          port: target.port,
          servername: `raft-node-${index + 1}`,
          cert: certs.nodes[0]!.cert,
          key: certs.nodes[0]!.key,
          ca: certs.caPem,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.3',
        },
        () => socket.write(`${JSON.stringify({ id: index, corpus, mutate })}\n`),
      );
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const answer = JSON.parse(buffer.slice(0, newline)) as {
          digest?: string;
          applied?: number;
          error?: string;
        };
        socket.end();
        if (answer.digest !== undefined && answer.applied !== undefined) {
          resolveResult({ digest: answer.digest, applied: answer.applied });
        } else {
          reject(new Error(answer.error ?? 'worker returned no digest'));
        }
      });
      socket.on('error', reject);
    });

  it('AC-D5: two independent processes agree on the corpus digest over TLS', async () => {
    const [a, b] = await Promise.all([replay(0, false), replay(1, false)]);
    expect(a!.applied).toBe(corpus.length);
    expect(b!.applied).toBe(corpus.length);
    expect(a!.digest).toBe(b!.digest);
    // Cross-check against the in-process fold: the processes really replayed it.
    expect(a!.digest).toBe(stateDigest(applyCorpora(corpus)));
  }, 60_000);

  it('AC-D5: blank lines are skipped, a malformed line is answered with an error, and the next request still works', async () => {
    // The wire protocol is newline-delimited JSON. A blank line between frames is
    // framing noise; a malformed line is answered with an error object rather than
    // terminating the worker, and the same connection still serves a real corpus.
    const target = workers[0]!;
    const answers = await new Promise<Array<{ digest?: string; error?: string; id?: string | number }>>(
      (resolveAnswers, reject) => {
        const collected: Array<{ digest?: string; error?: string; id?: string | number }> = [];
        const socket = tls.connect(
          {
            host: '127.0.0.1',
            port: target.port,
            servername: 'raft-node-1',
            cert: certs.nodes[0]!.cert,
            key: certs.nodes[0]!.key,
            ca: certs.caPem,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.3',
          },
          () => {
            const valid = JSON.stringify({ id: 7, corpus, mutate: false });
            socket.write(`\n\nnot-json\n${valid}\n`);
          },
        );
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          buffer += chunk;
          let newline = buffer.indexOf('\n');
          while (newline >= 0) {
            collected.push(JSON.parse(buffer.slice(0, newline)));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf('\n');
          }
          if (collected.length >= 2) {
            socket.end();
            resolveAnswers(collected);
          }
        });
        socket.on('error', reject);
      },
    );
    expect(answers).toHaveLength(2);
    expect(answers[0]!.id).toBe('error');
    expect(String(answers[0]!.error).length).toBeGreaterThan(0);
    expect(answers[1]!.digest).toBe(stateDigest(applyCorpora(corpus)));
  }, 60_000);

  it('AC-D5: a worker started without its configuration names the variable and exits 2', async () => {
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== 'DIFFERENTIAL_WORKER_CONFIG'),
    );
    const child = new ChildNode(
      'diff-worker-bare',
      spawn(process.execPath, [join(HARNESS, 'differential-worker.mjs')], {
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    );
    await child.waitForExit(15_000);
    expect(child.exitStatus).toBe(2);
    expect(child.stderrTail.join('\n')).toContain('DIFFERENTIAL_WORKER_CONFIG');
  });

  it('AC-D5: a second worker on an occupied port reports EADDRINUSE and stops cleanly', async () => {
    const second = track(
      spawnWith(
        'DIFFERENTIAL_WORKER_CONFIG',
        'differential-worker.mjs',
        { port: workers[0]!.port, host: '127.0.0.1', cert: certs.nodes[0] },
        'diff-worker-busy',
      ),
    );
    const error = await second.waitForType('error', 30_000);
    expect((error.data as { message: string }).message).toContain('EADDRINUSE');
    second.send({ cmd: 'stop' });
    await second.waitForExit(15_000);
    expect(second.exitStatus).toBe(0);
  });

  it('AC-D5: an injected mutant in a third process is detected', async () => {
    const [clean, mutant] = await Promise.all([replay(0, false), replay(2, true)]);
    expect(compareRuns({ digest: clean!.digest }, { digest: mutant!.digest }).equal).toBe(false);
    expect(mutant!.digest).not.toBe(clean!.digest);
  }, 60_000);
});

// The RLS case needs a real PostgreSQL service. On the Runner the dedicated job
// provides DBSTACK_PG_URL; elsewhere the precondition is declared, not hidden.
const PG_URL = process.env.DBSTACK_PG_URL;

describe.runIf(Boolean(PG_URL))('PostgreSQL RLS against a real server', () => {
  let client: ChildNode;

  beforeAll(async () => {
    client = track(
      spawnWith('PG_RLS_CLIENT_CONFIG', 'pg-rls-client.mjs', { connectionString: PG_URL }, 'pg-rls-client'),
    );
    await client.waitForType('ready', 30_000);
  }, 60_000);

  it('AC-R4: the database enforces RLS and tenants cannot read each other', async () => {
    const result = await client.request<{
      table: string;
      acme: string[];
      globex: string[];
      rlsEnabled: boolean;
    }>('run', {}, 'result', 30_000);
    expect(result.rlsEnabled).toBe(true);
    expect(result.acme).toEqual(['a1', 'a2']);
    expect(result.globex).toEqual(['g1']);
    // The pure classifier must agree with what the real database enforced.
    const rows = [
      { id: 1, tenant: 'acme', value: 'a1' },
      { id: 2, tenant: 'globex', value: 'g1' },
      { id: 3, tenant: 'acme', value: 'a2' },
    ];
    expect(classifyVisibility(rows, 'acme').visible.map((r) => r.value)).toEqual(result.acme);
    expect(buildRlsPolicy({ table: result.table, tenantColumn: 'tenant_id', setting: 'app.tenant' })).toContain(
      'ENABLE ROW LEVEL SECURITY',
    );
  }, 60_000);
});

describe('PostgreSQL RLS client refusals', () => {
  it('AC-R5: a client started without PG_RLS_CLIENT_CONFIG names the variable and exits 2', async () => {
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== 'PG_RLS_CLIENT_CONFIG'),
    );
    const child = new ChildNode(
      'pg-rls-client-bare',
      spawn(process.execPath, [join(HARNESS, 'pg-rls-client.mjs')], {
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    );
    await child.waitForExit(15_000);
    expect(child.exitStatus).toBe(2);
    expect(child.stderrTail.join('\n')).toContain('PG_RLS_CLIENT_CONFIG');
  });

  it('AC-R5: an unreachable server is reported as an error, IPC noise is ignored, and stop exits 0', async () => {
    const [closedPort] = await getFreePorts(1);
    const client = track(
      spawnWith(
        'PG_RLS_CLIENT_CONFIG',
        'pg-rls-client.mjs',
        { connectionString: `postgresql://postgres:testpass@127.0.0.1:${closedPort}/dbstack_test` },
        'pg-rls-client-unreachable',
      ),
    );
    await client.waitForType('ready', 30_000);
    client.send({});
    client.send({ cmd: '' });
    const failure = await client.request<{ message: string }>('run', {}, 'error', 30_000);
    expect(failure.message).toContain('ECONNREFUSED');
    client.send({ cmd: 'stop' });
    await client.waitForExit(15_000);
    expect(client.exitStatus).toBe(0);
  }, 60_000);
});
