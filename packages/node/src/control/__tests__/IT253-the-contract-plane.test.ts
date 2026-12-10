/**
 * IT-253 — the six contract-plane endpoints, answered from state that really exists.
 *
 * `C-37`–`C-42` are the endpoints that make the adjudication observable: what the
 * deployment declared, who implements it, what the last decisions were, what has been
 * refused. They are worth nothing as a shape, so this suite wires the real adapter to a
 * real catalog, a real registry and a real trace, and drives the real handlers.
 *
 * The cases that would fail without the adapter are the ones that matter: an
 * implementation published by a registry look-up appears under its contract, a refused
 * token becomes a warning, and a page of decisions carries the cursor that reads the
 * next page. A suite that only asserted the port's shape would pass with an adapter that
 * returned empty arrays.
 */

import { describe, expect, it } from 'vitest';

import { ContractCatalog } from '../../contract/catalog.js';
import { DecisionTrace } from '../../contract/trace.js';
import { contractsPort } from '../adapters.js';
import { CONTROL_ROUTES } from '../controlApi.js';
import type { ControlReply, ControlRequestContext } from '../server/ControlServer.js';
import { buildControlHandlers } from '../surface.js';
import { ProviderRegistry, token } from '../../core/provider.js';

interface IProbe {
  readonly id: string;
}

const IProbe = token<IProbe>('health.probe');

async function callAsync(
  ports: Parameters<typeof buildControlHandlers>[0],
  id: string,
  options: { query?: Record<string, string>; body?: unknown } = {},
): Promise<ControlReply> {
  const route = CONTROL_ROUTES.find((candidate) => candidate.id === id)!;
  const handler = buildControlHandlers(ports)[id]!;
  return handler({
    route,
    params: {},
    query: options.query ?? {},
    body: options.body,
    peer: { authenticated: true, subject: 'test' },
  });
}

/** A registry with one implementation, published to a catalog by one look-up. */
function wired(): {
  catalog: ContractCatalog;
  registry: ProviderRegistry;
  trace: DecisionTrace;
  ports: ReturnType<typeof contractsPort>;
} {
  const catalog = new ContractCatalog();
  const trace = new DecisionTrace(16);
  const registry = new ProviderRegistry({
    contract: {
      contractId: 'db-node.host' as never,
      contractVersion: '2.0.0',
      compatibilityLevel: 'exact',
      contractEpoch: 7,
      priorityCeiling: 10,
    },
    catalog,
    trace,
  });
  registry.register(IProbe, { id: 'probe' }, { name: 'health.sqlvec', engineType: 'sqlvec', priority: 5 });
  registry.decisionFor(IProbe);

  catalog.declare(
    {
      contractId: 'db-node.host' as never,
      contractVersion: '2.0.0',
      compatibilityLevel: 'exact',
      scope: 'process',
      ownedBy: '@agentix-e/db-node',
    },
    { packageName: '@agentix-e/db-node', manifestPath: '/repo/packages/node/package.json' },
  );

  return { catalog, registry, trace, ports: contractsPort({ catalog, registry, trace }) };
}

describe('C-37 answers what the deployment declared and who implements it', () => {
  it('returns the declaration with the implementation the registry published', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-37');

    expect(reply.status).toBeUndefined();
    expect(reply.body).toEqual([
      {
        contractId: 'db-node.host',
        contractVersion: '2.0.0',
        compatibilityLevel: 'exact',
        scope: 'process',
        ownedBy: '@agentix-e/db-node',
        declaredBy: ['@agentix-e/db-node'],
        implementations: [
          {
            token: 'health.probe',
            implId: 'health.sqlvec',
            contractVersion: '2.0.0',
            engineType: 'sqlvec',
            effectivePriority: 5,
            prioritySource: 'host-policy',
          },
        ],
      },
    ]);
  });

  it('answers an empty deployment with an empty page, not an error', async () => {
    const ports = contractsPort({ catalog: new ContractCatalog() });

    const reply = await callAsync({ contracts: ports }, 'C-37');

    expect(reply.body).toEqual([]);
  });

  it('names an unknown contract rather than answering nothing', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-37', { query: { contractId: 'nobody.serves' } });

    expect(reply.status).toBe(404);
    expect(reply.body).toMatchObject({ code: 'E_NOT_FOUND', detail: expect.stringContaining('nobody.serves') });
  });

  it('refuses an empty contractId instead of treating it as no filter', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-37', { query: { contractId: '' } });

    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ code: 'E_PROTOCOL' });
  });
});

describe('C-38 answers what was loaded and what was refused', () => {
  it('carries the refusal code, because an operator acts on the code', async () => {
    const { catalog, ports } = wired();
    catalog.recordExtension({
      extensionId: 'vector-search',
      version: '1.4.0',
      contractId: 'db-node.host',
      contractVersion: '1.0.0',
      verdict: 'refused',
      reason: 'E_EXTENSION_CONTRACT_MISMATCH',
    });

    const reply = await callAsync({ contracts: ports }, 'C-38');

    expect(reply.body).toEqual([
      {
        extensionId: 'vector-search',
        version: '1.4.0',
        contractId: 'db-node.host',
        contractVersion: '1.0.0',
        verdict: 'refused',
        reason: 'E_EXTENSION_CONTRACT_MISMATCH',
      },
    ]);
  });
});

describe('C-39 answers the priority the host actually gave', () => {
  it('reads the registry, so the row is the one get() would select', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-39', { query: { token: 'health.probe' } });

    expect(reply.body).toEqual([
      {
        token: 'health.probe',
        implId: 'health.sqlvec',
        contractVersion: '2.0.0',
        engineType: 'sqlvec',
        effectivePriority: 5,
        prioritySource: 'host-policy',
      },
    ]);
  });

  it('names a token nothing registered', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-39', { query: { token: 'store.put' } });

    expect(reply.status).toBe(404);
    expect(reply.body).toMatchObject({ detail: expect.stringContaining('store.put') });
  });

  it('falls back to the catalog when no registry was supplied', async () => {
    const { catalog } = wired();
    const ports = contractsPort({ catalog });

    const reply = await callAsync({ contracts: ports }, 'C-39', { query: { token: 'health.probe' } });

    expect(reply.body).toEqual([expect.objectContaining({ implId: 'health.sqlvec' })]);
  });
});

describe('C-40 answers the last decisions and how to read further', () => {
  it('returns the newest page first, with a cursor', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-40');

    expect(reply.body).toEqual({
      decisions: [
        {
          decisionId: expect.any(String),
          token: 'health.probe',
          catalog: 'db-node.host',
          contractId: 'db-node.host',
          contractEpoch: 7,
          reason: 'only-candidate',
          selected: 'health.sqlvec',
          degraded: false,
          candidates: ['health.sqlvec'],
        },
      ],
      nextCursor: '1',
      dropped: 0,
    });
  });

  it('pages forward from a cursor, oldest first', async () => {
    const { registry, ports } = wired();
    registry.decisionFor(IProbe);

    const reply = await callAsync({ contracts: ports }, 'C-40', { query: { since: '1', limit: '5' } });
    const body = reply.body as { decisions: unknown[]; nextCursor: string };

    expect(body.decisions).toHaveLength(1);
    expect(body.nextCursor).toBe('2');
  });

  it('answers an empty page when the host keeps no trace', async () => {
    const ports = contractsPort({ catalog: new ContractCatalog() });

    const reply = await callAsync({ contracts: ports }, 'C-40');

    expect(reply.body).toEqual({ decisions: [], nextCursor: null, dropped: 0 });
  });

  it('refuses a limit that is not a number, rather than ignoring it', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-40', { query: { limit: 'nope' } });

    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ detail: expect.stringContaining('"limit"') });
  });

  it('refuses a limit of zero and a negative cursor', async () => {
    const { ports } = wired();

    expect((await callAsync({ contracts: ports }, 'C-40', { query: { limit: '0' } })).status).toBe(400);
    expect((await callAsync({ contracts: ports }, 'C-40', { query: { since: '-1' } })).status).toBe(400);
  });
});

describe('C-41 and C-42 say what was looked up and what has to be fixed', () => {
  it('reports the counters the registry kept', async () => {
    const { ports } = wired();

    const reply = await callAsync({ contracts: ports }, 'C-41');

    expect(reply.body).toEqual([
      {
        token: 'health.probe',
        lookups: 1,
        missing: 0,
        refusals: 0,
        lastReason: 'only-candidate',
        lastDecisionId: expect.any(String),
      },
    ]);
  });

  it('turns a refused token into a warning carrying the reason', async () => {
    const { registry, ports } = wired();
    registry.register(IProbe, { id: 'second' }, { name: 'health.other', priority: 5 });
    expect(() => registry.get(IProbe)).toThrow();

    const reply = await callAsync({ contracts: ports }, 'C-42');
    const body = reply.body as readonly { code: string; subject: string; detail: string }[];

    expect(body).toEqual([
      expect.objectContaining({
        code: 'E_TIE_BROKEN',
        subject: 'health.probe',
        detail: expect.stringContaining('/control/decisions'),
      }),
    ]);
  });

  it('reports a declaration conflict from the catalog', async () => {
    const { catalog, ports } = wired();
    catalog.declare(
      {
        contractId: 'db-node.host' as never,
        contractVersion: '3.0.0',
        compatibilityLevel: 'exact',
        scope: 'process',
        ownedBy: '@agentix-e/db-extension',
      },
      { packageName: '@agentix-e/db-extension', manifestPath: null },
    );

    const reply = await callAsync({ contracts: ports }, 'C-42');

    expect(reply.body).toEqual([expect.objectContaining({ code: 'E_CONTRACT_DECLARATION_CONFLICT' })]);
  });
});

describe('a host that wires none of it gets a refusal that names each callback', () => {
  it('refuses every new endpoint by its port member', async () => {
    for (const id of ['C-37', 'C-38', 'C-39', 'C-40', 'C-41', 'C-42']) {
      const reply = await callAsync({}, id);
      expect(reply.status, id).toBe(501);
      expect(reply.body, id).toMatchObject({ code: 'E_CAPABILITY_GAP' });
    }
  });

  it('names the port and the member, so the operator knows what to wire', async () => {
    const reply = await callAsync({ contracts: {} }, 'C-42');

    expect(reply.body).toMatchObject({ detail: expect.stringContaining('contracts.warnings') });
  });
});
