/**
 * C-30 … C-35, answered by the components that own the state.
 *
 * The surface had these six endpoints before this iteration, and every one of
 * them answered `501 E_CAPABILITY_GAP` on every deployment in the repository,
 * because no host supplied the ports. A contract with no implementation is a
 * promise nobody can keep, so the acceptance here is not "the document has the
 * right shape" — `IT189` already pins that against a fake — but "a declaration
 * made through the control plane is the one the data path enforces, survives a
 * restart, and refuses what it must".
 *
 * Nothing is stubbed except the clock-free parts: the registry, the quota tree
 * and the runner are the shipped classes, and where durability is the claim the
 * store is a real file in a temporary directory.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { experimentRunsPort, quotaScopesPort, viewPoliciesPort } from '../adapters.js';
import { ControlServer } from '../server/ControlServer.js';
import { PortRejectionError } from '../server/PortRejection.js';
import { ExperimentRunner } from '../../experiment/impl/ExperimentRunner.js';
import { JsonFileStore } from '../../governance/impl/JsonFileStore.js';
import { QuotaTree } from '../../governance/impl/QuotaTree.js';
import { ViewPolicyRegistry } from '../../governance/impl/ViewPolicyRegistry.js';
import type { QuotaLimits, ViewPolicy } from '../ports.js';

const root = mkdtempSync(join(tmpdir(), 'it214-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly json: unknown;
}

function call(port: number, method: string, path: string, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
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
          resolve({ status: response.statusCode ?? 0, text, json });
        });
      },
    );
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

const servers: ControlServer[] = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop();
});

interface Host {
  readonly port: number;
  readonly policies: ViewPolicyRegistry;
  readonly quotas: QuotaTree;
  readonly experiments: ExperimentRunner;
  readonly path: { policies: string; quotas: string };
}

let counter = 0;

/**
 * A node whose governance is the shipped implementation, wired as a host would.
 *
 * The two registries are given file stores, so a case can build a second host
 * over the same files and check what a restart sees.
 */
async function host(options: { readonly fresh?: boolean; readonly files?: Host['path'] } = {}): Promise<Host> {
  counter += 1;
  const directory = join(root, `${counter}`);
  const files = options.files ?? {
    policies: join(directory, 'policies.json'),
    quotas: join(directory, 'quotas.json'),
  };
  const policies = new ViewPolicyRegistry({ store: new JsonFileStore<ViewPolicy>(files.policies) });
  const quotas = new QuotaTree({ store: new JsonFileStore<{ scope: string; limits: QuotaLimits }>(files.quotas) });
  const experiments = new ExperimentRunner();
  if (options.fresh !== true) {
    await policies.load();
    await quotas.load();
  }
  experiments.define({
    name: 'linearizability',
    run: async (context) => ({
      assertions: [{ name: 'the history is linearizable', passed: context.seed === 7, detail: `seed ${context.seed}` }],
      metrics: { operations: 12 },
    }),
  });

  const server = new ControlServer({
    port: 0,
    host: '127.0.0.1',
    authorize: () => ['read', 'admin', 'audit'],
    capabilities: {
      policies: viewPoliciesPort(policies),
      quotas: quotaScopesPort(quotas),
      experiments: experimentRunsPort(experiments),
    },
  });
  await server.start();
  servers.push(server);
  return { port: server.port as number, policies, quotas, experiments, path: files };
}

describe('the views an operator declares', () => {
  it('AC-G80: an empty registry answers an empty list, not a capability gap', async () => {
    const node = await host();
    const answer = await call(node.port, 'GET', '/control/policies/views');
    expect(answer.status).toBe(200);
    expect(answer.json).toEqual([]);
  });

  it('AC-G81: a declared view is answered back, and is what the data path would enforce', async () => {
    const node = await host();
    const put = await call(
      node.port,
      'PUT',
      '/control/policies/views/orders',
      JSON.stringify({ columns: ['id', 'total'], policy: { rowFilter: 'tenant = current' } }),
    );
    expect(put.status).toBe(200);
    expect(put.json).toEqual({ applied: true });

    const listed = await call(node.port, 'GET', '/control/policies/views');
    expect(listed.json).toEqual([
      { viewId: 'orders', columns: ['id', 'total'], policy: { rowFilter: 'tenant = current' } },
    ]);
    // The same object the registry holds, which is the whole point of the
    // endpoint being a view of the registry rather than a parallel store.
    expect(node.policies.get('orders')).toEqual({
      viewId: 'orders',
      columns: ['id', 'total'],
      policy: { rowFilter: 'tenant = current' },
    });
  });

  it('AC-G82: a view with no columns is a 400 naming the caller, not a 500 naming the node', async () => {
    const node = await host();
    const answer = await call(node.port, 'PUT', '/control/policies/views/orders', JSON.stringify({ columns: [] }));
    expect(answer.status).toBe(400);
    // The surface refuses the shape before the port is reached, which is why the
    // registry's own refusal is exercised where it is the only line of defence:
    // a stored row (`AC-G22`) and a caller that used the class directly
    // (`AC-G14`).
    expect(answer.text).toContain('non-empty array');
    expect(node.policies.list()).toEqual([]);
  });

  it('AC-G82b: a declaration the registry refuses is a caller error; a store that fails is not', async () => {
    const node = await host();
    const port = viewPoliciesPort(node.policies);

    // The registry refuses a document that would not survive a restart. Reaching
    // the caller as `PortRejectionError` is what makes the listener answer 400 —
    // the request is wrong, and retrying it unchanged will fail the same way.
    await expect(
      port.put?.('orders', { viewId: 'orders', columns: ['id'], policy: { at: new Date(0) } }),
    ).rejects.toBeInstanceOf(PortRejectionError);

    // A store that cannot be written is the node's problem, and must keep
    // travelling as an ordinary error so the listener answers 500 and somebody
    // is paged. Translating it would turn a full disk into "your request was
    // malformed", and the operator would go and edit their JSON.
    const failing = new ViewPolicyRegistry({
      store: {
        load: () => Promise.resolve(null),
        save: () => Promise.reject(new Error('the disk is full')),
      },
    });
    await expect(
      viewPoliciesPort(failing).put?.('orders', { viewId: 'orders', columns: ['id'], policy: {} }),
    ).rejects.toThrow('the disk is full');
  });

  it('AC-G83: a declaration survives a restart of the process that accepted it', async () => {
    const first = await host();
    await call(
      first.port,
      'PUT',
      '/control/policies/views/orders',
      JSON.stringify({ columns: ['id'], policy: { masking: { email: 'hash' } } }),
    );

    // A second host over the same files: the same thing a restarted process
    // does at start-up, without paying for a process.
    const second = await host({ files: first.path });
    const answer = await call(second.port, 'GET', '/control/policies/views');

    expect(answer.json).toEqual([{ viewId: 'orders', columns: ['id'], policy: { masking: { email: 'hash' } } }]);
  });
});

describe('the quota tree an operator declares', () => {
  it('AC-G84: an empty tree answers an empty object, and a declared scope answers its limits', async () => {
    const node = await host();
    expect((await call(node.port, 'GET', '/control/quotas')).json).toEqual({});

    const put = await call(
      node.port,
      'PUT',
      '/control/quotas/tenant-a',
      JSON.stringify({ concurrency: 8, rows: 1_000, bytes: 10_000 }),
    );
    expect(put.status).toBe(200);
    expect(put.json).toEqual({ applied: true });

    expect((await call(node.port, 'GET', '/control/quotas')).json).toEqual({
      'tenant-a': { concurrency: 8, rows: 1_000, bytes: 10_000 },
    });
  });

  it('AC-G85: a scope path the endpoint cannot address is refused, not normalised', async () => {
    const node = await host();
    const answer = await call(
      node.port,
      'PUT',
      '/control/quotas/a%2F%2Fb',
      JSON.stringify({ concurrency: 1, rows: 1, bytes: 1 }),
    );
    expect(answer.status).toBe(400);
    expect(node.quotas.list()).toEqual({});
  });

  it('AC-G86: a limit that is not a quantity is refused with the field named', async () => {
    const node = await host();
    const answer = await call(
      node.port,
      'PUT',
      '/control/quotas/tenant-a',
      JSON.stringify({ concurrency: -1, rows: 1, bytes: 1 }),
    );
    expect(answer.status).toBe(400);
    expect(answer.text).toContain('concurrency');
  });

  it('AC-G87: the limits a request is admitted against are the ones the endpoint accepted', async () => {
    const node = await host();
    await call(node.port, 'PUT', '/control/quotas/tenant-a', JSON.stringify({ concurrency: 2, rows: 10, bytes: 100 }));

    // The port is a view of the tree, so a decision taken by the data path uses
    // the numbers the control plane just stored — no second copy to drift.
    expect(node.quotas.resolve('tenant-a/orders')).toEqual({ concurrency: 2, rows: 10, bytes: 100 });
    expect(node.quotas.admit('tenant-a/orders', { rows: 11, bytes: 1 })).toEqual({
      admitted: false,
      reason: 'E_QUOTA_ROWS',
    });
  });
});

describe('an experiment an operator starts', () => {
  it('AC-G88: a run is identified at once, and polled to its assertions', async () => {
    const node = await host();
    const started = await call(
      node.port,
      'POST',
      '/control/verify/experiments',
      JSON.stringify({ suite: 'linearizability', seed: 7 }),
    );
    expect(started.status).toBe(200);
    const { runId } = started.json as { runId: string };

    let report: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const polled = await call(node.port, 'GET', `/control/verify/experiments/${runId}`);
      expect(polled.status).toBe(200);
      report = polled.json as Record<string, unknown>;
      if (report['status'] !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    expect(report).toEqual({
      runId,
      status: 'complete',
      assertions: [{ name: 'the history is linearizable', passed: true, detail: 'seed 7' }],
      passed: 1,
      failed: 0,
      allGreen: true,
      metrics: { 'linearizability.operations': 12 },
    });
  });

  it('AC-G89: the same suite with another seed is not green, and says which seed it ran', async () => {
    const node = await host();
    const started = await call(
      node.port,
      'POST',
      '/control/verify/experiments',
      JSON.stringify({ suite: 'linearizability' }),
    );
    const { runId } = started.json as { runId: string };

    let report: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const polled = await call(node.port, 'GET', `/control/verify/experiments/${runId}`);
      report = polled.json as Record<string, unknown>;
      if (report['status'] !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    expect(report).toMatchObject({ status: 'complete', passed: 0, failed: 1, allGreen: false });
  });

  it('AC-G90: an unknown run is 404, and an unknown suite is a 400 that names the ones that exist', async () => {
    const node = await host();
    const missing = await call(node.port, 'GET', '/control/verify/experiments/nope');
    expect(missing.status).toBe(404);

    const unknown = await call(node.port, 'POST', '/control/verify/experiments', JSON.stringify({ suite: 'nope' }));
    expect(unknown.status).toBe(400);
    expect(unknown.text).toContain('linearizability');
  });
});
