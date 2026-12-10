/**
 * IT-251 — the registry asks the adjudicator, and a tie stops being an ordering.
 *
 * `ProviderRegistry.get()` used to sort by priority and return `entries[0]`. With one
 * implementation that is the right answer; with two at different priorities it is also
 * the right answer; with two at the *same* priority it is an answer to a different
 * question — "which was registered first in this process" — and two hosts that
 * discovered the same implementations in a different order served different ones while
 * both reported success.
 *
 * This suite exists because the fix is a behaviour change and a behaviour change needs a
 * table. It measures, in order: the answer for a lone candidate (unchanged), the answer
 * for a ranked pair (unchanged), the refusal for a tie (new), the documented opt-out
 * that restores a deterministic answer (new), the reason the opt-out is opt-in (a name
 * is not a reason), the two refusals that are not ties (a shared id, a foreign epoch),
 * and the two methods a control plane reads instead of the log (catalog and kind).
 *
 * The order-independence case is the one the module was written for: it registers the
 * same two providers in both orders and requires one decision id, because an id that
 * moved with registration order would be the defect wearing a hash.
 */

import { describe, expect, it } from 'vitest';

import { ContractCatalog } from '../../contract/catalog.js';
import { DecisionTrace } from '../../contract/trace.js';
import { ProviderRegistry, token } from '../provider.js';
import type { ProviderHostContract } from '../provider.js';
import {
  ProviderContractMismatchError,
  ProviderDuplicateImplError,
  ProviderNotFoundError,
  ProviderTieError,
} from '../provider.js';

interface IService {
  readonly id: string;
}

const IService = token<IService>('it251.service');
const IHealthProbe = token<IService>('health.probe');
const IHealthReadiness = token<IService>('health.readiness');
const IStorePut = token<IService>('store.put');

/** A host that declares `db-node.host` at 2.0.0, `exact`, epoch 7, ceiling 10. */
function hostContract(overrides: Partial<ProviderHostContract> = {}): ProviderHostContract {
  return {
    contractId: 'db-node.host' as ProviderHostContract['contractId'],
    contractVersion: '2.0.0',
    compatibilityLevel: 'exact',
    contractEpoch: 7,
    priorityCeiling: 10,
    ...overrides,
  };
}

describe('a token with one registration answers without ranking it', () => {
  it('returns the sole instance', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'only' }, { name: 'only' });

    expect(registry.get(IService).id).toBe('only');
  });

  it('reports the reason as only-candidate rather than as a priority win', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'only' }, { name: 'only' });

    const decision = registry.decisionFor(IService);
    expect(decision.reason).toBe('only-candidate');
    expect(decision.selected).toBe('only');
    expect(decision.candidates).toHaveLength(1);
  });

  it('still refuses a token nothing was registered under', () => {
    const registry = new ProviderRegistry();

    expect(() => registry.get(IService)).toThrow(ProviderNotFoundError);
  });

  it('answers an unregistered token with a decision rather than an exception', () => {
    const registry = new ProviderRegistry();

    const decision = registry.decisionFor(IService);
    expect(decision.reason).toBe('E_NO_IMPLEMENTATION');
    expect(decision.selected).toBeNull();
    expect(decision.candidates).toEqual([]);
  });
});

describe('two candidates at different priorities', () => {
  it('selects the higher priority, in either registration order', () => {
    const forwards = new ProviderRegistry();
    forwards.register(IService, { id: 'low' }, { name: 'low', priority: 1 });
    forwards.register(IService, { id: 'high' }, { name: 'high', priority: 5 });

    const backwards = new ProviderRegistry();
    backwards.register(IService, { id: 'high' }, { name: 'high', priority: 5 });
    backwards.register(IService, { id: 'low' }, { name: 'low', priority: 1 });

    expect(forwards.get(IService).id).toBe('high');
    expect(backwards.get(IService).id).toBe('high');
  });

  it('names the key that decided', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'low' }, { name: 'low', priority: 1 });
    registry.register(IService, { id: 'high' }, { name: 'high', priority: 5 });

    expect(registry.decisionFor(IService).reason).toBe('effectivePriority');
  });
});

describe('a tie is refused instead of inherited from registration order', () => {
  it('throws E_TIE_BROKEN naming both implementations', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'a' }, { name: 'a' });
    registry.register(IService, { id: 'b' }, { name: 'b' });

    try {
      registry.get(IService);
      throw new Error('the registry answered a tie');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderTieError);
      const tie = error as ProviderTieError;
      expect(tie.code).toBe('E_TIE_BROKEN');
      expect(tie.message).toContain('a, b');
      expect(tie.message).toContain('allowTieBreakById');
      expect(tie.decision.reason).toBe('E_TIE_BROKEN');
      expect(tie.decision.selected).toBeNull();
    }
  });

  it('computes one decision id whatever order the two were registered in', () => {
    const forwards = new ProviderRegistry();
    forwards.register(IService, { id: 'a' }, { name: 'a' });
    forwards.register(IService, { id: 'b' }, { name: 'b' });

    const backwards = new ProviderRegistry();
    backwards.register(IService, { id: 'b' }, { name: 'b' });
    backwards.register(IService, { id: 'a' }, { name: 'a' });

    expect(forwards.decisionFor(IService).decisionId).toBe(backwards.decisionFor(IService).decisionId);
  });

  it('answers with the refusal rather than throwing when asked for a decision', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'a' }, { name: 'a' });
    registry.register(IService, { id: 'b' }, { name: 'b' });

    const decision = registry.decisionFor(IService);
    expect(decision.reason).toBe('E_TIE_BROKEN');
    expect(decision.candidates.map((candidate) => candidate.implId)).toEqual(['a', 'b']);
  });

  it('still lets getAll report both rows', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'a' }, { name: 'a' });
    registry.register(IService, { id: 'b' }, { name: 'b' });

    expect(registry.getAll(IService).map((entry) => entry.id)).toEqual(['a', 'b']);
  });
});

describe('the documented opt-out', () => {
  it('selects by id when the host says an id is a reason', () => {
    const registry = new ProviderRegistry({ contract: hostContract({ allowTieBreakById: true }) });
    registry.register(IService, { id: 'b' }, { name: 'b' });
    registry.register(IService, { id: 'a' }, { name: 'a' });

    expect(registry.get(IService).id).toBe('a');
  });

  it('says so in the decision, so the trace records a rule rather than an accident', () => {
    const registry = new ProviderRegistry({ contract: hostContract({ allowTieBreakById: true }) });
    registry.register(IService, { id: 'b' }, { name: 'b' });
    registry.register(IService, { id: 'a' }, { name: 'a' });

    const decision = registry.decisionFor(IService);
    expect(decision.reason).toBe('implId');
    expect(decision.selected).toBe('a');
  });

  it('gives the same answer when the registrations arrive in the other order', () => {
    const forwards = new ProviderRegistry({ contract: hostContract({ allowTieBreakById: true }) });
    forwards.register(IService, { id: 'a' }, { name: 'a' });
    forwards.register(IService, { id: 'b' }, { name: 'b' });

    const backwards = new ProviderRegistry({ contract: hostContract({ allowTieBreakById: true }) });
    backwards.register(IService, { id: 'b' }, { name: 'b' });
    backwards.register(IService, { id: 'a' }, { name: 'a' });

    expect(forwards.get(IService).id).toBe('a');
    expect(backwards.get(IService).id).toBe('a');
  });
});

describe('two registrations under one id', () => {
  it('refuses with E_DUPLICATE_IMPL_ID naming the id', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'first' });
    registry.register(IService, { id: 'second' });

    try {
      registry.get(IService);
      throw new Error('the registry selected from a set it could not name');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderDuplicateImplError);
      const duplicate = error as ProviderDuplicateImplError;
      expect(duplicate.code).toBe('E_DUPLICATE_IMPL_ID');
      expect(duplicate.implIds).toEqual(['it251.service']);
      expect(duplicate.message).toContain('distinct `name` or `implId`');
    }
  });

  it('still refuses when the opt-out would have broken the tie by that id', () => {
    const registry = new ProviderRegistry({ contract: hostContract({ allowTieBreakById: true }) });
    registry.register(IService, { id: 'first' });
    registry.register(IService, { id: 'second' });

    // Enabling the id tie-break says a name is an acceptable reason; it does not make
    // two rows under one name selectable, because the answer could not be reported.
    expect(() => registry.get(IService)).toThrow(ProviderDuplicateImplError);
  });
});

describe('a shared id only refuses when the id was needed', () => {
  it('selects on priority even when two rows share a name', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'first' }, { priority: 1 });
    registry.register(IService, { id: 'second' }, { priority: 100 });

    // Both rows are called `it251.service`. The priority key decided, so the winner is
    // unambiguous and the shared name is a reporting weakness rather than a refusal —
    // which is the common case, because most registrations are never named at all.
    expect(registry.get(IService).id).toBe('second');
    expect(registry.decisionFor(IService).reason).toBe('effectivePriority');
  });
});

describe('the host ceiling', () => {
  it('admits a claim above the ceiling at the ceiling and says it clamped', () => {
    const registry = new ProviderRegistry({ contract: hostContract() });
    registry.register(IService, { id: 'loud' }, { name: 'loud', priority: 999 });
    registry.register(IService, { id: 'quiet' }, { name: 'quiet', priority: 1 });

    const decision = registry.decisionFor(IService);
    const loud = decision.candidates.find((candidate) => candidate.implId === 'loud');
    expect(loud?.effectivePriority).toBe(10);
    expect(loud?.prioritySource).toBe('declared-clamped');
    expect(decision.degraded).toBe(true);
    expect(decision.selected).toBe('loud');
  });

  it('admits a negative priority at zero, because a rank has a lowest value', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'negative' }, { name: 'negative', priority: -5 });

    expect(registry.decisionFor(IService).candidates[0]?.effectivePriority).toBe(0);
  });

  it('leaves the priority alone when the host states no ceiling', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'high' }, { name: 'high', priority: 1_000 });

    const decision = registry.decisionFor(IService);
    expect(decision.candidates[0]?.effectivePriority).toBe(1_000);
    expect(decision.degraded).toBe(false);
  });
});

describe('a candidate at another contract epoch', () => {
  it('refuses the set rather than outranking the stranger', () => {
    const registry = new ProviderRegistry({ contract: hostContract() });
    registry.register(IService, { id: 'local' }, { name: 'local', priority: 5 });
    registry.register(IService, { id: 'foreign' }, { name: 'foreign', contractEpoch: 8 });

    expect(() => registry.get(IService)).toThrow(ProviderContractMismatchError);
  });

  it('keeps both candidates in the decision, so the refusal carries its evidence', () => {
    const registry = new ProviderRegistry({ contract: hostContract() });
    registry.register(IService, { id: 'local' }, { name: 'local' });
    registry.register(IService, { id: 'foreign' }, { name: 'foreign', contractEpoch: 8 });

    const decision = registry.decisionFor(IService);
    expect(decision.reason).toBe('E_CONTRACT_MISMATCH');
    expect([...new Set(decision.candidates.map((candidate) => candidate.contractEpoch))].sort()).toEqual([7, 8]);
  });

  it('names both epochs in the refusal', () => {
    const registry = new ProviderRegistry({ contract: hostContract() });
    registry.register(IService, { id: 'local' }, { name: 'local' });
    registry.register(IService, { id: 'foreign' }, { name: 'foreign', contractEpoch: 8 });

    expect(() => registry.get(IService)).toThrow(/contract epoch 8, and this host serves 7/);
  });
});

describe('registerScoped', () => {
  it('names the implementation and files it under a catalog', () => {
    const registry = new ProviderRegistry();
    registry.registerScoped(IService, { id: 'scoped' }, { implId: 'scoped.impl', catalog: 'db-node.host' });

    const decision = registry.decisionFor(IService);
    expect(decision.selected).toBe('scoped.impl');
    expect(decision.catalog).toBe('db-node.host');
  });

  it('refuses an empty implId, which would name nothing', () => {
    const registry = new ProviderRegistry();

    expect(() => registry.registerScoped(IService, { id: 'x' }, { implId: '' })).toThrow(TypeError);
  });

  it('refuses a missing implId from a JavaScript caller', () => {
    const registry = new ProviderRegistry();

    expect(() => registry.registerScoped(IService, { id: 'x' }, {} as unknown as { implId: string })).toThrow(
      TypeError,
    );
  });
});

describe('resolveByCatalog and resolveByKind', () => {
  function populated(): ProviderRegistry {
    const registry = new ProviderRegistry();
    registry.registerScoped(IHealthProbe, { id: 'probe' }, { implId: 'probe.impl', catalog: 'ops' });
    registry.registerScoped(IHealthReadiness, { id: 'ready' }, { implId: 'ready.impl', catalog: 'ops' });
    registry.registerScoped(IStorePut, { id: 'put' }, { implId: 'put.impl', catalog: 'storage' });
    return registry;
  }

  it('answers one decision per token in the named catalog', () => {
    const decisions = populated().resolveByCatalog('ops');

    expect(decisions.map((decision) => decision.catalog)).toEqual(['ops', 'ops']);
    expect(decisions.map((decision) => decision.selected)).toEqual(['probe.impl', 'ready.impl']);
  });

  it('answers nothing for a catalog no registration names', () => {
    expect(populated().resolveByCatalog('absent')).toEqual([]);
  });

  it('answers a whole token family, and excludes the other one', () => {
    const decisions = populated().resolveByKind('health');

    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.selected?.endsWith('.impl'))).toBe(true);
  });

  it('treats a namespace with no dot as its own kind', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'plain' }, { name: 'plain', catalog: 'flat' });

    expect(registry.resolveByKind('it251')).toHaveLength(1);
  });

  it('does not match a longer name that merely starts with the kind', () => {
    const registry = new ProviderRegistry();
    registry.register(token<IService>('healthz.probe'), { id: 'other' }, { name: 'other' });

    expect(registry.resolveByKind('health')).toEqual([]);
  });

  it('counts each decision it makes, so a page read does not hide traffic', () => {
    const registry = populated();
    registry.resolveByKind('health');

    expect(registry.usage().map((row) => row.lookups)).toEqual([1, 1, 0]);
  });
});

describe('usage', () => {
  it('counts lookups, misses and refusals per token', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'a' }, { name: 'a' });
    registry.register(IService, { id: 'b' }, { name: 'b' });

    expect(() => registry.get(IService)).toThrow(ProviderTieError);
    expect(() => registry.get(IStorePut)).toThrow(ProviderNotFoundError);

    const rows = registry.usage();
    expect(rows.find((row) => row.token === 'it251.service')).toMatchObject({
      lookups: 1,
      refusals: 1,
      missing: 0,
      lastReason: 'E_TIE_BROKEN',
    });
    expect(rows.find((row) => row.token === 'store.put')).toMatchObject({
      lookups: 1,
      refusals: 1,
      missing: 1,
      lastReason: 'E_NO_IMPLEMENTATION',
    });
  });

  it('records the last decision id, so a log line can be resolved later', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'only' }, { name: 'only' });
    const decision = registry.decisionFor(IService);

    expect(registry.usage()[0]?.lastDecisionId).toBe(decision.decisionId);
  });
});

describe('implementations is a peek', () => {
  it('reports every row with the priority it was given', () => {
    const registry = new ProviderRegistry({ contract: hostContract() });
    registry.register(IService, { id: 'low' }, { name: 'low', priority: 1, engineType: 'sqlvec' });
    registry.register(IService, { id: 'high' }, { name: 'high', priority: 9 });

    const rows = registry.implementations();
    expect(rows).toHaveLength(2);
    // Ordered by the priority the host gave, so the winner is first — the same order
    // the adjudicator ranked, because a page that printed a different order would make
    // a reader reconcile two views of one decision.
    expect(rows[0]).toMatchObject({
      token: 'it251.service',
      implId: 'high',
      effectivePriority: 9,
      prioritySource: 'host-policy',
      selected: true,
    });
    expect(rows[1]).toMatchObject({ implId: 'low', engineType: 'sqlvec', effectivePriority: 1, selected: false });
  });

  it('does not count as a lookup, so reading the page changes nothing', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'only' }, { name: 'only' });

    registry.implementations();
    // The token has a row because it is registered — a page with no row for a token
    // nobody looked up would hide the registration the page exists to describe.
    expect(registry.usage()).toEqual([
      { token: 'it251.service', lookups: 0, missing: 0, refusals: 0, lastReason: null, lastDecisionId: null },
    ]);
  });
});

describe('bindContract', () => {
  it('is how a host that learns its contract late states it', () => {
    const registry = new ProviderRegistry();
    registry.bindContract(hostContract());

    expect(registry.hostContract?.contractId).toBe('db-node.host');
  });

  it('accepts the same contract twice, because a boot path may read it twice', () => {
    const registry = new ProviderRegistry();
    registry.bindContract(hostContract());
    registry.bindContract(hostContract());

    expect(registry.hostContract?.contractEpoch).toBe(7);
  });

  it('refuses a second, different contract on one registry', () => {
    const registry = new ProviderRegistry();
    registry.bindContract(hostContract());

    expect(() => registry.bindContract(hostContract({ contractVersion: '3.0.0' }))).toThrow(
      ProviderContractMismatchError,
    );
  });
});

describe('the trace and the catalog the registry feeds', () => {
  it('records every decision under the token it was made for', () => {
    const trace = new DecisionTrace(8);
    const registry = new ProviderRegistry({ trace });
    registry.register(IService, { id: 'only' }, { name: 'only' });

    const decision = registry.decisionFor(IService);
    expect(trace.get(decision.decisionId)?.token).toBe('it251.service');
    expect(trace.size).toBe(1);
  });

  it('publishes implementations to the catalog under the host contract id', () => {
    const catalog = new ContractCatalog();
    const registry = new ProviderRegistry({ contract: hostContract(), catalog });
    registry.register(IService, { id: 'only' }, { name: 'only' });

    registry.decisionFor(IService);

    const entry = catalog.describe('db-node.host');
    expect(entry?.implementations).toEqual([
      {
        token: 'it251.service',
        implId: 'only',
        contractVersion: '2.0.0',
        engineType: 'custom',
        effectivePriority: 0,
        prioritySource: 'host-policy',
        selected: true,
      },
    ]);
    // Nothing declared this id in the fixture, and the row is still there: an
    // implementation claiming a contract nobody declared is the finding.
    expect(entry?.contractVersion).toBeNull();
    expect(entry?.declaredBy).toEqual([]);
  });

  it('refreshes rather than appends when the same implementation is published twice', () => {
    const catalog = new ContractCatalog();
    const registry = new ProviderRegistry({ contract: hostContract(), catalog });
    registry.register(IService, { id: 'only' }, { name: 'only' });

    registry.decisionFor(IService);
    registry.decisionFor(IService);

    expect(catalog.describe('db-node.host')?.implementations).toHaveLength(1);
  });
});
