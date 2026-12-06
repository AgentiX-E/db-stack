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
