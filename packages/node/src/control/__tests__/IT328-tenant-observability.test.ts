/**
 * IT-328 — every tenant, every resource, every status, attribute and metric.
 *
 * The management plane cannot say what it does not model. These cases pin the
 * four tenant endpoints and the two pure projections behind them:
 *
 *   - `C-43` lists every tenant with its status, attributes, metrics and count;
 *   - `C-44` describes one tenant with every resource it holds;
 *   - `C-45` lists one tenant's resources, narrowed by `type` and `status`;
 *   - `C-46` describes one resource in full.
 *
 * The host is engine-agnostic and supplies four optional callbacks. A missing
 * member refuses by name; a `null` describe answer is a 404 naming the
 * identifier; every attribute and every metric the host reports is forwarded
 * unchanged — nested objects, arrays, `null`, zero, negative and fractional
 * values included. The last case drives the same port through a real mTLS
 * listener, so routing, query parsing and problem documents are exercised on a
 * socket rather than only at the handler.
 */

import { request as httpsRequest } from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';

import { CONTROL_ROUTES } from '../controlApi.js';
import type { ControlReply, ControlRequestContext } from '../server/ControlServer.js';
import { ControlServer } from '../server/ControlServer.js';
import { buildControlHandlers } from '../surface.js';
import { selectTenantResources, tenantSummaryOf } from '../tenancy.js';
import type { ControlHostPorts, TenancyPort, TenantDetail, TenantResourceView, TenantSummary } from '../ports.js';
import { testCertificates } from './test-certs.js';

const ACME_RESOURCES: readonly TenantResourceView[] = [
  {
    resourceId: 'table.orders',
    type: 'novadb.table',
    status: 'ready',
    attributes: { pii: true, owner: 'ops', labels: ['orders', 'eu'], note: null, nested: { shards: 4 } },
    metrics: { rows: 10, bytes: 100, errors: 0 },
  },
  {
    resourceId: 'llm.default',
    type: 'novadb.extension.llm',
    status: 'degraded',
    attributes: { provider: 'llm', region: null },
    metrics: { errors: 2, latency_ms: 0.5, drift: -1 },
  },
];

const ACME: TenantDetail = {
  tenantId: 'acme',
  status: 'active',
  attributes: { tier: 'gold', region: 'eu', flags: ['beta'], retiredAt: null },
  metrics: { queries: 12, storage_bytes: 2_048, cache_ratio: 0.75, errors: 0 },
  resources: ACME_RESOURCES,
};

const BETA: TenantDetail = {
  tenantId: 'beta',
  status: 'suspended',
  attributes: { tier: 'free' },
  metrics: { queries: 0 },
  resources: [],
};

const SUMMARIES: readonly TenantSummary[] = [tenantSummaryOf(ACME), tenantSummaryOf(BETA)];

function tenancy(overrides: Partial<TenancyPort> = {}): TenancyPort {
  return {
    list: async () => SUMMARIES,
    tenant: async (tenantId) => (tenantId === 'acme' ? ACME : tenantId === 'beta' ? BETA : null),
    resources: async (tenantId) => (tenantId === 'acme' ? ACME_RESOURCES : tenantId === 'beta' ? [] : null),
    resource: async (tenantId, resourceId) => {
      if (tenantId !== 'acme') return null;
      return ACME_RESOURCES.find((resource) => resource.resourceId === resourceId) ?? null;
    },
    ...overrides,
  };
}

async function callHandler(
  ports: ControlHostPorts,
  id: string,
  options: { params?: Record<string, string>; query?: Record<string, string> } = {},
): Promise<ControlReply> {
  const route = CONTROL_ROUTES.find((candidate) => candidate.id === id)!;
  const handler = buildControlHandlers(ports)[id]!;
  const context: ControlRequestContext = {
    route,
    params: options.params ?? {},
    query: options.query ?? {},
    body: undefined,
    peer: { authenticated: true, subject: 'operator' },
  };
  return handler(context);
}

describe('IT-328 · the pure projections', () => {
  it('narrows by type, by status and by both without copying or reordering rows', () => {
    const unfiltered = selectTenantResources(ACME_RESOURCES, {});
    expect(unfiltered).toEqual(ACME_RESOURCES);
    expect(unfiltered[0]).toBe(ACME_RESOURCES[0]);
    const byType = selectTenantResources(ACME_RESOURCES, { type: 'novadb.table' });
    expect(byType).toHaveLength(1);
    expect(byType[0]).toBe(ACME_RESOURCES[0]);

    const byStatus = selectTenantResources(ACME_RESOURCES, { status: 'degraded' });
    expect(byStatus.map((row) => row.resourceId)).toEqual(['llm.default']);

    expect(selectTenantResources(ACME_RESOURCES, { type: 'novadb.table', status: 'degraded' })).toEqual([]);
    expect(selectTenantResources(ACME_RESOURCES, { type: 'missing' })).toEqual([]);
    expect(selectTenantResources(ACME_RESOURCES, { status: 'missing' })).toEqual([]);
  });

  it('projects a detail onto a summary by reference and counts every resource', () => {
    const summary = tenantSummaryOf(ACME);
    expect(summary).toEqual({
      tenantId: 'acme',
      status: 'active',
      attributes: ACME.attributes,
      metrics: ACME.metrics,
      resourceCount: 2,
    });
    expect(summary.attributes).toBe(ACME.attributes);
    expect(summary.metrics).toBe(ACME.metrics);
    expect(tenantSummaryOf(BETA).resourceCount).toBe(0);
  });
});

describe('IT-328 · C-43 lists every tenant', () => {
  it('returns each tenant with its status, attributes, metrics and resource count from an async port', async () => {
    const reply = await callHandler({ tenants: tenancy() }, 'C-43');

    expect(reply.status).toBeUndefined();
    expect(reply.body).toEqual([
      {
        tenantId: 'acme',
        status: 'active',
        attributes: ACME.attributes,
        metrics: ACME.metrics,
        resourceCount: 2,
      },
      {
        tenantId: 'beta',
        status: 'suspended',
        attributes: { tier: 'free' },
        metrics: { queries: 0 },
        resourceCount: 0,
      },
    ]);
  });

  it('refuses by name when the list callback is absent', async () => {
    const reply = await callHandler({ tenants: tenancy({ list: undefined }) }, 'C-43');

    expect(reply.status).toBe(501);
    expect(reply.body).toMatchObject({
      code: 'E_CAPABILITY_GAP',
      detail: expect.stringContaining('tenants.list'),
    });
  });
});

describe('IT-328 · C-44 describes one tenant in full', () => {
  it('forwards every attribute and metric of the tenant and every resource it holds', async () => {
    const reply = await callHandler({ tenants: tenancy() }, 'C-44', { params: { tenantId: 'acme' } });

    expect(reply.status).toBeUndefined();
    expect(reply.body).toEqual(ACME);
    const resources = (reply.body as TenantDetail).resources;
    expect(resources[0]!.attributes).toEqual(ACME_RESOURCES[0]!.attributes);
    expect(resources[0]!.metrics).toEqual(ACME_RESOURCES[0]!.metrics);
    expect(resources[1]!.status).toBe('degraded');
  });

  it('answers 404 naming the tenant when the port returns null', async () => {
    const reply = await callHandler({ tenants: tenancy() }, 'C-44', { params: { tenantId: 'nobody' } });

    expect(reply.status).toBe(404);
    expect(reply.body).toMatchObject({
      code: 'E_NOT_FOUND',
      instance: '/control/tenants/{tenantId}',
      detail: expect.stringContaining('nobody'),
    });
  });

  it('refuses a missing path parameter before calling the port', async () => {
    let calls = 0;
    const reply = await callHandler({ tenants: tenancy({ tenant: async () => ((calls += 1), null) }) }, 'C-44', {
      params: {},
    });

    expect(calls).toBe(0);
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ code: 'E_PROTOCOL', detail: expect.stringContaining('tenantId') });
  });

  it('refuses by name when the describe callback is absent', async () => {
    const reply = await callHandler({ tenants: tenancy({ tenant: undefined }) }, 'C-44', {
      params: { tenantId: 'acme' },
    });

    expect(reply.status).toBe(501);
    expect(reply.body).toMatchObject({
      code: 'E_CAPABILITY_GAP',
      detail: expect.stringContaining('tenants.tenant'),
    });
  });
});

describe('IT-328 · C-45 lists a tenant’s resources', () => {
  it('returns every resource unchanged, and an empty list for a tenant that holds none', async () => {
    const all = await callHandler({ tenants: tenancy() }, 'C-45', { params: { tenantId: 'acme' } });
    expect(all.status).toBeUndefined();
    expect(all.body).toEqual(ACME_RESOURCES);

    const none = await callHandler({ tenants: tenancy() }, 'C-45', { params: { tenantId: 'beta' } });
    expect(none.status).toBeUndefined();
    expect(none.body).toEqual([]);
  });

  it('narrows by type, by status and by both without dropping attributes or metrics', async () => {
    const byType = await callHandler({ tenants: tenancy() }, 'C-45', {
      params: { tenantId: 'acme' },
      query: { type: 'novadb.table' },
    });
    expect(byType.body).toEqual([ACME_RESOURCES[0]]);

    const byStatus = await callHandler({ tenants: tenancy() }, 'C-45', {
      params: { tenantId: 'acme' },
      query: { status: 'degraded' },
    });
    expect(byStatus.body).toEqual([ACME_RESOURCES[1]]);

    const both = await callHandler({ tenants: tenancy() }, 'C-45', {
      params: { tenantId: 'acme' },
      query: { type: 'novadb.table', status: 'degraded' },
    });
    expect(both.body).toEqual([]);
  });

  it('refuses empty filter values instead of treating them as no filter', async () => {
    const emptyType = await callHandler({ tenants: tenancy() }, 'C-45', {
      params: { tenantId: 'acme' },
      query: { type: '' },
    });
    expect(emptyType.status).toBe(400);
    expect(emptyType.body).toMatchObject({ code: 'E_PROTOCOL', detail: expect.stringContaining('"type"') });

    const emptyStatus = await callHandler({ tenants: tenancy() }, 'C-45', {
      params: { tenantId: 'acme' },
      query: { status: '' },
    });
    expect(emptyStatus.status).toBe(400);
    expect(emptyStatus.body).toMatchObject({ code: 'E_PROTOCOL', detail: expect.stringContaining('"status"') });
  });

  it('answers 404 naming an unknown tenant, and refuses a missing one', async () => {
    const unknown = await callHandler({ tenants: tenancy() }, 'C-45', { params: { tenantId: 'nobody' } });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({
      code: 'E_NOT_FOUND',
      detail: expect.stringContaining('nobody'),
    });

    const missing = await callHandler({ tenants: tenancy() }, 'C-45', { params: {} });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ code: 'E_PROTOCOL' });
  });

  it('refuses by name when the resources callback is absent', async () => {
    const reply = await callHandler({ tenants: tenancy({ resources: undefined }) }, 'C-45', {
      params: { tenantId: 'acme' },
    });

    expect(reply.status).toBe(501);
    expect(reply.body).toMatchObject({
      code: 'E_CAPABILITY_GAP',
      detail: expect.stringContaining('tenants.resources'),
    });
  });
});

describe('IT-328 · C-46 describes one resource', () => {
  it('returns the resource with its status, every attribute and every metric', async () => {
    const reply = await callHandler({ tenants: tenancy() }, 'C-46', {
      params: { tenantId: 'acme', resourceId: 'table.orders' },
    });

    expect(reply.status).toBeUndefined();
    expect(reply.body).toEqual(ACME_RESOURCES[0]);
  });

  it('answers 404 naming both identifiers when the resource is absent', async () => {
    const reply = await callHandler({ tenants: tenancy() }, 'C-46', {
      params: { tenantId: 'acme', resourceId: 'table.missing' },
    });

    expect(reply.status).toBe(404);
    expect(reply.body).toMatchObject({
      code: 'E_NOT_FOUND',
      detail: expect.stringContaining('table.missing'),
    });
    expect((reply.body as { detail: string }).detail).toContain('acme');
  });

  it('refuses a missing tenant or resource parameter before calling the port', async () => {
    let calls = 0;
    const port = tenancy({ resource: async () => ((calls += 1), null) });

    const missingTenant = await callHandler({ tenants: port }, 'C-46', { params: { resourceId: 'x' } });
    expect(missingTenant.status).toBe(400);
    expect((missingTenant.body as { detail: string }).detail).toContain('tenantId');

    const missingResource = await callHandler({ tenants: port }, 'C-46', { params: { tenantId: 'acme' } });
    expect(missingResource.status).toBe(400);
    expect((missingResource.body as { detail: string }).detail).toContain('resourceId');

    expect(calls).toBe(0);
  });

  it('refuses by name when the resource callback is absent', async () => {
    const reply = await callHandler({ tenants: tenancy({ resource: undefined }) }, 'C-46', {
      params: { tenantId: 'acme', resourceId: 'table.orders' },
    });

    expect(reply.status).toBe(501);
    expect(reply.body).toMatchObject({
      code: 'E_CAPABILITY_GAP',
      detail: expect.stringContaining('tenants.resource'),
    });
  });
});

describe('IT-328 · the tenant endpoints through a real mTLS listener', () => {
  const certificates = testCertificates();
  const servers: ControlServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
  });

  function getTls(
    port: number,
    path: string,
    tls: { ca: Buffer; cert: Buffer; key: Buffer; servername: string },
  ): Promise<{ status: number; json: unknown; text: string }> {
    return new Promise((resolve, reject) => {
      const request = httpsRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'GET',
          path,
          ...tls,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: response.statusCode ?? 0, json: JSON.parse(text) as unknown, text });
          });
        },
      );
      request.on('error', reject);
      request.end();
    });
  }

  it('serves filtered resources, one resource detail and a 404 problem document over TLS', async () => {
    const clientTls = {
      ca: certificates.ca,
      cert: certificates.clientCert,
      key: certificates.clientKey,
      servername: 'localhost',
    };
    const server = new ControlServer({
      port: 0,
      tls: { key: certificates.serverKey, cert: certificates.serverCert, ca: certificates.ca },
      authorize: (peer) => (peer.authenticated ? ['read'] : []),
      capabilities: { tenants: tenancy() },
    });
    await server.start();
    servers.push(server);

    const filtered = await getTls(server.port!, '/control/tenants/acme/resources?status=ready', clientTls);
    expect(filtered.status).toBe(200);
    expect(filtered.json).toEqual([ACME_RESOURCES[0]]);

    const detail = await getTls(server.port!, '/control/tenants/acme/resources/llm.default', clientTls);
    expect(detail.status).toBe(200);
    expect(detail.json).toEqual(ACME_RESOURCES[1]);

    const absent = await getTls(server.port!, '/control/tenants/nobody', clientTls);
    expect(absent.status).toBe(404);
    expect(absent.json).toMatchObject({ code: 'E_NOT_FOUND', status: 404 });
  });
});
