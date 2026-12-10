/**
 * IT-256 — the registry's refusals, stamps and catalogue rows, judged one by one.
 *
 * When `provider.ts` joined the mutation target, sixty-seven edits survived `IT251` and
 * the suites beside it. They were not spread evenly: thirty were the *text* of a
 * refusal, which no case had ever read back — and a refusal's text is the whole product
 * for the person who has to act on it. The rest were stamps (a row that records the
 * epoch a candidate was registered at), the mapping from a decision to the row a
 * catalogue keeps, and three predicates over the instance a caller registered.
 *
 * This suite asserts what an operator reads and what a second host has to reproduce: the
 * sentence a refusal carries, the numbers on the row, and which row a page marks as the
 * one that answered. It is deliberately concrete about text — `toContain` on a code and
 * its subject, `toBe` where the whole sentence is the contract — because a message that
 * a test only matches loosely is a message that can lose the half that matters.
 */

import { describe, expect, it } from 'vitest';

import type { ContractId } from '@agentix-e/db-specs';

import { ContractCatalog } from '../../contract/catalog.js';

import type { ProviderHostContract } from '../provider.js';
import {
  ProviderContractMismatchError,
  ProviderDuplicateImplError,
  ProviderNotFoundError,
  ProviderTieError,
  ProviderRegistry,
  token,
} from '../provider.js';

const hostContract: ProviderHostContract = {
  contractId: 'db-node.host' as ContractId,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact',
  contractEpoch: 7,
  priorityCeiling: 100,
};

/**
 * The probe's instance type is deliberately loose: several cases register an object that
 * carries a `providerId`, a `start` and a `stop`, because those are the four fields
 * `_isLifecycleManaged` looks for, and a provider that is *not* lifecycle-managed is
 * exactly the case that has one of the fields and not the others.
 */
const probe = token<Record<string, unknown>>('health.probe');

describe('a refusal carries the sentence the operator has to act on', () => {
  it('names the token, the tied ids, both ways out, and the reason registration order is not one', () => {
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'one' }, { implId: 'alpha', priority: 50 });
    registry.register(probe, { id: 'two' }, { implId: 'zulu', priority: 50 });

    const attempt = () => registry.get(probe);

    expect(attempt).toThrow(ProviderTieError);
    expect(attempt).toThrow(
      'E_TIE_BROKEN: "health.probe" has 2 implementations at the same priority (alpha, zulu) and ' +
        'nothing separates them — give one a higher priority, or enable `allowTieBreakById` on this ' +
        'host if an id is a reason you accept; a tie resolved by registration order is a deployment ' +
        'that differs between processes',
    );
    const error = (() => {
      try {
        registry.get(probe);
        return null;
      } catch (reason) {
        return reason as ProviderTieError;
      }
    })();
    expect(error?.name).toBe('ProviderTieError');
    expect(error?.code).toBe('E_TIE_BROKEN');
    expect(error?.decision.selected).toBeNull();
  });

  it('names the shared id, not the instance, when two rows answer to one name', () => {
    const registry = new ProviderRegistry();
    registry.registerScoped(probe, { id: 'one' }, { implId: 'dup', priority: 50 });
    registry.registerScoped(probe, { id: 'two' }, { implId: 'dup', priority: 50 });

    expect(() => registry.get(probe)).toThrow(
      'E_DUPLICATE_IMPL_ID: "health.probe" registers 1 implementation id(s) more than once (dup) — ' +
        'a decision selects an id, so two rows under one id leave no answer anybody could name; ' +
        'register them with distinct `name` or `implId` values',
    );
    expect(() => registry.get(probe)).toThrow(ProviderDuplicateImplError);
  });

  it('names both contracts when one registry is asked to serve two', () => {
    const registry = new ProviderRegistry({ contract: hostContract });

    expect(() => registry.bindContract({ ...hostContract, contractVersion: '3.0.0' })).toThrow(
      'E_CONTRACT_MISMATCH: - — this registry already serves db-node.host@2.0.0:exact; it cannot also ' +
        'serve db-node.host@3.0.0:exact — two contracts on one registry is the state the adjudicator ' +
        'exists to make impossible',
    );
  });

  it('says which token was never registered, for the caller who typed it', () => {
    const registry = new ProviderRegistry();

    expect(() => registry.get(probe)).toThrow(new ProviderNotFoundError('health.probe'));
    expect(() => registry.get(probe)).toThrow('No provider registered for token: health.probe');
  });

  it('names the epoch the refusing candidates carry, and the one this host serves', () => {
    const registry = new ProviderRegistry({ contract: hostContract });
    registry.register(probe, { id: 'one' }, { contractEpoch: 9 });
    registry.register(probe, { id: 'two' }, { contractEpoch: 9 });

    expect(() => registry.get(probe)).toThrow(
      'E_CONTRACT_MISMATCH: health.probe — token "health.probe" carries candidates at contract epoch 9, ' +
        'and this host serves 7',
    );
    expect(() => registry.get(probe)).toThrow(ProviderContractMismatchError);
  });

  it('refuses a scoped registration with no id, and says why an id is required', () => {
    const registry = new ProviderRegistry();

    // A JavaScript caller can reach this: the type requires the field, the runtime does
    // not. An empty id would produce a decision naming `""`, which no host can reproduce.
    // A non-string is the JavaScript shape: `42` is not an id, and `"42"` is a different
    // one, so the check is on the type before it is on the length.
    expect(() => registry.registerScoped(probe, { id: 'one' }, { implId: 42 as unknown as string })).toThrow(TypeError);
    expect(() => registry.registerScoped(probe, { id: 'one' }, { implId: '' })).toThrow(
      'registerScoped requires an implId for token "health.probe" — a registration that cannot be ' +
        'named cannot be selected, compared across hosts, or refused by name',
    );
  });
});

describe('a refusal from a provider that will not start', () => {
  it('names the provider and the error it threw, when starting', async () => {
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'broken',
      start: async () => {
        throw new Error('pool refused');
      },
      stop: async () => undefined,
    });

    await expect(registry.start()).rejects.toThrow('Provider start failed: [broken] pool refused');
  });

  it('names the provider and the error it threw, when stopping', async () => {
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'broken',
      start: async () => undefined,
      stop: async () => {
        throw new Error('socket busy');
      },
    });

    await registry.start();
    await expect(registry.stop()).rejects.toThrow('Provider stop failed: [broken] socket busy');
  });

  it('refuses a second registration under one token and names both parties', () => {
    const registry = new ProviderRegistry();
    registry.registerUnique(probe, { id: 'one' }, { name: 'first' });

    expect(() => registry.registerUnique(probe, { id: 'two' }, { name: 'second' })).toThrow(
      'E_PROVIDER_DUPLICATE: "second" cannot be registered for token "health.probe" — "first" already ' +
        'holds it; two providers under one token means one of them is unreachable while still holding ' +
        'whatever it opened',
    );
  });
});

describe('a registration is stamped with what the host knows, not with a default', () => {
  it('records the contract version, the config epoch and the global epoch it was given', () => {
    const registry = new ProviderRegistry({ contract: hostContract });
    registry.register(probe, { id: 'one' }, { configEpoch: 5, globalEpoch: 6 });

    const [candidate] = registry.decisionFor(probe).candidates;

    expect(candidate).toMatchObject({ configEpoch: 5, globalEpoch: 6, contractEpoch: 7, contractVersion: '2.0.0' });
  });

  it('records `0.0.0` for a host that states no contract, rather than an empty string', () => {
    // The version is compared across hosts, so "nobody said" has to be a version and not
    // an absence: two hosts that never declared one compare equal, and a host that did
    // compares unequal to both.
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'one' });

    expect(registry.implementations()).toEqual([
      {
        token: 'health.probe',
        implId: 'health.probe',
        engineType: 'custom',
        contractVersion: '0.0.0',
        effectivePriority: 0,
        prioritySource: 'host-policy',
        selected: true,
      },
    ]);
  });

  it('files a decision from an undeclared host under `unstated`, not under the token', () => {
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'one' });

    expect(registry.decisionFor(probe).catalog).toBe('unstated');
  });

  it('files a decision under the catalogue the contract names when it names one', () => {
    const registry = new ProviderRegistry({ contract: { ...hostContract, catalog: 'orders' } });
    registry.register(probe, { id: 'one' });

    expect(registry.decisionFor(probe).catalog).toBe('orders');
  });
});

describe('the lookup answers the selected row, not the first one', () => {
  it('returns the instance whose id the decision selected', () => {
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'low' }, { implId: 'alpha', priority: 10 });
    registry.register(probe, { id: 'high' }, { implId: 'zulu', priority: 90 });

    expect(registry.get(probe)).toEqual({ id: 'high' });
  });

  it('marks exactly one row of the catalogue page as the one that answered', () => {
    // The page is what an operator diffs between two hosts, and `selected` is the column
    // that says which row served. A page that marks every row — or the first row — is a
    // page whose "this is what answered" is wrong in the only case anybody reads it.
    const catalog = new ContractCatalog();
    const registry = new ProviderRegistry({ catalog, contract: hostContract });
    registry.register(probe, { id: 'low' }, { implId: 'alpha', priority: 10, configEpoch: 1, globalEpoch: 1 });
    registry.register(probe, { id: 'high' }, { implId: 'zulu', priority: 90, configEpoch: 2, globalEpoch: 2 });
    registry.get(probe);

    const rows = catalog.describe('db-node.host')?.implementations ?? [];

    expect(rows.map((row) => `${row.implId}:${String(row.selected)}`)).toEqual(['zulu:true', 'alpha:false']);
    expect(rows.map((row) => row.effectivePriority)).toEqual([90, 10]);
    expect(rows.map((row) => row.prioritySource)).toEqual(['host-policy', 'host-policy']);
  });

  it('clamps a priority above the ceiling and says the key came from the ceiling', () => {
    const registry = new ProviderRegistry({ contract: { ...hostContract, priorityCeiling: 60 } });
    registry.register(probe, { id: 'one' }, { implId: 'alpha', priority: 1000 });

    const [row] = registry.implementations();

    expect(row?.effectivePriority).toBe(60);
    expect(row?.prioritySource).toBe('declared-clamped');
  });
});

describe('the implementation page ranks without deciding, except where it must', () => {
  it('marks no row as selected when two candidates are tied and ids are not a reason here', () => {
    // `implementations()` peeks: it ranks to print, and a page that marked a tied row as
    // "the one that answered" would be reporting a decision the registry refuses to make.
    const registry = new ProviderRegistry({ contract: hostContract });
    registry.register(probe, { id: 'alpha' }, { implId: 'alpha', priority: 50 });
    registry.register(probe, { id: 'zulu' }, { implId: 'zulu', priority: 50 });

    expect(registry.implementations().map((row) => row.selected)).toEqual([false, false]);
    expect(registry.decisionFor(probe).selected).toBeNull();
  });

  it('marks the id that decided when the host said ids are a reason it accepts', () => {
    const registry = new ProviderRegistry({ contract: { ...hostContract, allowTieBreakById: true } });
    registry.register(probe, { id: 'alpha' }, { implId: 'alpha', priority: 50 });
    registry.register(probe, { id: 'zulu' }, { implId: 'zulu', priority: 50 });

    expect(registry.implementations().map((row) => `${row.implId}:${String(row.selected)}`)).toEqual([
      'alpha:true',
      'zulu:false',
    ]);
  });
});

describe('a tie is broken by id only when the host said that is a reason it accepts', () => {
  it('answers the id that sorts first, and records the rule that decided it', () => {
    const registry = new ProviderRegistry({ contract: { ...hostContract, allowTieBreakById: true } });
    registry.register(probe, { id: 'zulu' }, { implId: 'zulu', priority: 50 });
    registry.register(probe, { id: 'alpha' }, { implId: 'alpha', priority: 50 });

    expect(registry.get(probe)).toEqual({ id: 'alpha' });
    expect(registry.decisionFor(probe).reason).toBe('implId');
  });
});

describe('a token family is every token under it, including itself', () => {
  it('returns the exact token and its dotted children, and nothing that only shares a prefix', () => {
    const registry = new ProviderRegistry();
    registry.register(token('health'), { id: 'exact' });
    registry.register(token('health.probe'), { id: 'child' });
    registry.register(token('healthz'), { id: 'sibling' });

    expect(registry.resolveByKind('health').map((decision) => decision.candidates[0]?.implId)).toEqual([
      'health',
      'health.probe',
    ]);
  });
});

describe('an instance that cannot be a lifecycle provider is left alone', () => {
  it('does not start an object that names an id but has no start()', async () => {
    // The predicate is four tests on the shape of the instance, and every one of them
    // matters for an object that has *some* of the four. A plain provider that happens to
    // carry a `providerId` is the case: tracked as lifecycle, it would be handed to
    // `start()` and the boot would fail with a TypeError from a provider that never
    // claimed to have one.
    const registry = new ProviderRegistry();
    registry.register(probe, { providerId: 'plain', id: 'one' });

    await expect(registry.start()).resolves.toBeUndefined();
    expect(registry.phase).toBe('started');
  });

  it('does not throw on a null instance, which is an object to `typeof`', () => {
    const registry = new ProviderRegistry();

    expect(() => registry.register(probe, null as unknown as { id: string })).not.toThrow();
    expect(registry.has(probe)).toBe(true);
  });
});

describe('a lifecycle provider is tracked by the id it states, and by nothing else', () => {
  it('does not track an instance that has start and stop but no id to be tracked under', async () => {
    // The predicate is about shape and the map is keyed by id: an instance with the two
    // methods and no `providerId` passes the shape test and has nothing to file itself
    // under. Tracking it under `undefined` starts it anyway — by a key that no later
    // stop can be asked to leave out.
    const started: string[] = [];
    const registry = new ProviderRegistry();
    registry.register(probe, {
      start: async () => {
        started.push('anonymous');
      },
      stop: async () => undefined,
    });

    await registry.start();

    expect(started).toEqual([]);
    expect(registry.phase).toBe('started');
  });

  it('reports `starting` while the providers are starting, and starts each exactly once', async () => {
    // The phase is the guard the second call reads, and a provider reading it during its
    // own `start()` is the one caller that can see the difference between "in progress"
    // and "finished" — the machine that boots twice in a second reads the same field.
    const seen: string[] = [];
    let starts = 0;
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'timed',
      start: async () => {
        starts += 1;
        seen.push(registry.phase);
      },
      stop: async () => undefined,
    });

    await registry.start();
    await registry.start();

    expect(seen).toEqual(['starting']);
    expect(starts).toBe(1);
  });

  it('drops only the provider whose instance was unregistered', async () => {
    // The map is keyed by id and the removal is by instance, because one instance may be
    // registered under two tokens: unregistering one of them must not stop a provider that
    // the other still serves.
    const stopped: string[] = [];
    const registry = new ProviderRegistry();
    const stays = {
      providerId: 'stays',
      start: async () => undefined,
      stop: async () => {
        stopped.push('stays');
      },
    };
    const goes = {
      providerId: 'goes',
      start: async () => undefined,
      stop: async () => {
        stopped.push('goes');
      },
    };
    registry.register(token('one'), stays);
    registry.register(token('two'), goes);
    registry.unregister(token('two'));

    await registry.start();
    await registry.stop();

    expect(stopped).toEqual(['stays']);
  });

  it('removes nothing when the token was never registered', () => {
    const stops: string[] = [];
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'kept',
      start: async () => undefined,
      stop: async () => {
        stops.push('kept');
      },
    });

    registry.unregister(token('never.registered'));

    expect(registry.has(probe)).toBe(true);
  });
});

describe('the tables a caller can empty', () => {
  it('reports a token as absent once its last entry is gone', () => {
    // `has` reads the array, not its presence: an unregister that leaves an empty array
    // behind is a token the registry claims to serve and cannot.
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'one' });
    registry.unregister(probe);

    expect(registry.has(probe)).toBe(false);
    expect(() => registry.unregister(probe)).not.toThrow();
  });

  it('keeps the priority a batch registration was given', () => {
    const registry = new ProviderRegistry();
    registry.registerAll([
      { token: probe, instance: { id: 'low' }, priority: 10 },
      { token: probe, instance: { id: 'high' }, priority: 90 },
    ]);

    expect(registry.get(probe)).toEqual({ id: 'high' });
  });

  it('forgets the lifecycle providers it tracked when it is cleared', async () => {
    const started: string[] = [];
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'lifecycle',
      start: async () => {
        started.push('lifecycle');
      },
      stop: async () => undefined,
    });

    registry.clear();
    await registry.start();

    expect(started).toEqual([]);
  });
});
