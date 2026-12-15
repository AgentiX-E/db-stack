/**
 * IT-325 — every branch of the contract-port adapter has an answer a case states.
 *
 * The node mutation run on `9c0b4c0` left 16 mutants in `control/adapters.ts`
 * alive. They were all in the same shape: a query filter whose constrained branch
 * no case passed, a fallback used only when a host wires no registry, and the
 * default refusal code and detail sentence of a warning. A filter that is never
 * asked a constrained question is a filter a `|| false` mutant deletes for free,
 * which is why the cases below call each port method with both an unconstrained
 * and a constrained query, with and without a registry, and with an empty trace.
 *
 * @module @agentix-e/db-node/control/__tests__
 */

import { describe, expect, it } from 'vitest';

import { ContractCatalog } from '../../contract/catalog.js';
import { DecisionTrace } from '../../contract/trace.js';
import { contractsPort } from '../adapters.js';
import { ProviderRegistry, token } from '../../core/provider.js';
import type { ProviderRegistry as RegistryType } from '../../core/provider.js';

interface IProbe {
  readonly id: string;
}

const IProbe = token<IProbe>('health.probe');
const IOther = token<IProbe>('health.other');

const CONTRACT = {
  contractId: 'db-node.host' as never,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact',
  scope: 'process',
  ownedBy: '@agentix-e/db-node',
} as const;

function wired(): {
  catalog: ContractCatalog;
  registry: ProviderRegistry;
  trace: DecisionTrace;
  port: ReturnType<typeof contractsPort>;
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
  registry.register(IOther, { id: 'other' }, { name: 'health.other', priority: 5 });
  registry.decisionFor(IProbe);
  registry.decisionFor(IOther);
  catalog.declare(CONTRACT, { packageName: '@agentix-e/db-node', manifestPath: '/repo/packages/node/package.json' });
  return { catalog, registry, trace, port: contractsPort({ catalog, registry, trace }) };
}

describe('IT-325: the contract port filters by the id or token it was asked for', () => {
  it('returns only the named contract when a contractId is given, and all of them when not', async () => {
    const catalog = new ContractCatalog();
    catalog.declare(CONTRACT, { packageName: '@agentix-e/db-node', manifestPath: null });
    catalog.declare(
      { ...CONTRACT, contractId: 'db-cluster.peer' as never, ownedBy: '@agentix-e/db-cluster' },
      { packageName: '@agentix-e/db-cluster', manifestPath: null },
    );
    const port = contractsPort({ catalog });

    const filtered = await port.contracts!({ contractId: 'db-cluster.peer' });
    const all = await port.contracts!({});

    expect(filtered.map((entry) => entry.contractId)).toEqual(['db-cluster.peer']);
    expect(all.map((entry) => entry.contractId)).toEqual(['db-node.host', 'db-cluster.peer']);
  });

  it('reads implementations through the registry and filters them by token', async () => {
    const { port } = wired();

    const all = await port.implementations!({});
    const probe = await port.implementations!({ token: 'health.probe' });
    const missing = await port.implementations!({ token: 'health.absent' });

    expect(all.map((row) => row.token)).toEqual(['health.probe', 'health.other']);
    expect(probe.map((row) => row.token)).toEqual(['health.probe']);
    expect(missing).toEqual([]);
  });

  it('uses the registry rows even when the catalog carries none of them', async () => {
    const registry = new ProviderRegistry({});
    registry.register(IProbe, { id: 'probe' }, { name: 'health.sqlvec', priority: 5 });
    const port = contractsPort({ catalog: new ContractCatalog(), registry });

    expect(await port.implementations!({})).toEqual([
      expect.objectContaining({ token: 'health.probe', implId: 'health.sqlvec' }),
    ]);
  });

  it('falls back to the catalog when no registry is wired, still filtering by token', async () => {
    const { catalog } = wired();
    const port = contractsPort({ catalog });

    const all = await port.implementations!({});
    const probe = await port.implementations!({ token: 'health.probe' });
    const missing = await port.implementations!({ token: 'health.absent' });

    expect(all.map((row) => row.token).sort()).toEqual(['health.other', 'health.probe']);
    expect(probe.map((row) => row.token)).toEqual(['health.probe']);
    expect(missing).toEqual([]);
  });
});

describe('IT-325: a port without a registry answers usage and warnings without pretending', () => {
  it('reports no usage rows and keeps the catalog warnings when no registry is wired', async () => {
    const catalog = new ContractCatalog();
    catalog.declare(CONTRACT, { packageName: '@agentix-e/db-node', manifestPath: null });
    catalog.declare(
      { ...CONTRACT, contractVersion: '3.0.0', ownedBy: '@agentix-e/db-extension' },
      { packageName: '@agentix-e/db-extension', manifestPath: null },
    );
    const port = contractsPort({ catalog });

    expect(await port.usage!()).toEqual([]);
    expect(await port.warnings!()).toEqual([expect.objectContaining({ code: 'E_CONTRACT_DECLARATION_CONFLICT' })]);
  });

  it('uses the default refusal code and states the refused ratio when a row has no lastReason', async () => {
    const registry = {
      implementations: () => [],
      usage: () => [
        { token: 'tenant.query', lookups: 4, missing: 0, refusals: 3, lastReason: null, lastDecisionId: null },
      ],
    } as unknown as RegistryType;
    const port = contractsPort({ catalog: new ContractCatalog(), registry });

    expect(await port.warnings!()).toEqual([
      {
        code: 'E_DECISION_REFUSED',
        subject: 'tenant.query',
        detail: '"tenant.query" refused 3 of 4 lookups; the last decision is readable at /control/decisions',
      },
    ]);
  });
});

describe('IT-325: a page of decisions honours the requested limit and the empty trace', () => {
  it('returns the requested number of newest decisions and the cursor of the last returned row', async () => {
    const { port } = wired();

    const page = await port.decisions!({ limit: 1 });

    expect(page.decisions).toHaveLength(1);
    expect(page.decisions[0]!.token).toBe('health.other');
    expect(page.nextCursor).toBe('2');
  });

  it('reports a null cursor when the host keeps an empty trace', async () => {
    const port = contractsPort({ catalog: new ContractCatalog(), trace: new DecisionTrace(4) });

    expect(await port.decisions!({})).toEqual({ decisions: [], nextCursor: null, dropped: 0 });
  });
});
