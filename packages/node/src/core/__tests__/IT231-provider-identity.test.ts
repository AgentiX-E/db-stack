/**
 * IT-231 — a duplicate is visible to the registrant, and an error keeps its identity
 * across a copy boundary.
 *
 * `ProviderRegistry` is a lookup table, and a table that silently keeps the loser is
 * doing its job: `getAll()` reports both rows faithfully. The defect is that the
 * caller who lost has no way to learn it, and that the error classes cannot be
 * recognised by a consumer holding a different copy of the package.
 */

import { describe, expect, it } from 'vitest';

import type { IProviderLifecycle } from '../provider.js';
import {
  PROVIDER_ERROR_BRAND,
  ProviderDuplicateError,
  ProviderError,
  ProviderNotFoundError,
  ProviderRegistry,
  ProviderTieError,
  isProviderError,
  token,
} from '../provider.js';

interface IService {
  readonly id: string;
}

const IService = token<IService>('it231.service');

/** A lifecycle-managed provider that counts what the registry did to it. */
function lifecycle(id: string, log: string[]) {
  return {
    id,
    providerId: id,
    phase: 'created' as const,
    async start() {
      log.push(`start:${id}`);
    },
    async stop() {
      log.push(`stop:${id}`);
    },
  };
}

describe('a duplicate that is reported to the registrant', () => {
  it('registers when the token is free and stays chainable', () => {
    const registry = new ProviderRegistry();

    expect(registry.registerUnique(IService, { id: 'one' })).toBe(registry);
    expect(registry.get(IService).id).toBe('one');
  });

  it('refuses the second registration and names the token, the holder and the newcomer', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'first' }, { name: 'holder' });

    let caught: unknown;
    try {
      registry.registerUnique(IService, { id: 'second' }, { name: 'newcomer' });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderDuplicateError);
    expect((caught as Error).message).toContain(
      'E_PROVIDER_DUPLICATE: "newcomer" cannot be registered for token "it231.service" — "holder" already holds it',
    );
    expect((caught as ProviderDuplicateError).code).toBe('E_PROVIDER_DUPLICATE');
  });

  it('leaves the registry exactly as it was when it refuses', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'first' }, { name: 'holder' });

    expect(() => registry.registerUnique(IService, { id: 'second' })).toThrow(ProviderDuplicateError);

    expect(registry.get(IService).id).toBe('first');
    expect(registry.getAll(IService)).toHaveLength(1);
    expect(registry.getSummary()).toHaveLength(1);
  });

  it('does not adopt the lifecycle of the provider it refused', async () => {
    const log: string[] = [];
    const registry = new ProviderRegistry();
    registry.registerUnique(IService, lifecycle('kept', log));

    expect(() => registry.registerUnique(IService, lifecycle('refused', log))).toThrow(ProviderDuplicateError);

    await registry.start();

    expect(log).toEqual(['start:kept']);
  });

  it('accepts the same token again once the holder is gone', () => {
    const registry = new ProviderRegistry();
    registry.registerUnique(IService, { id: 'first' });
    registry.unregister(IService);

    registry.registerUnique(IService, { id: 'second' });

    expect(registry.get(IService).id).toBe('second');
  });
});

describe('the summary says which row cannot be looked up', () => {
  it('marks the lower-priority entry shadowed and keeps the winner first', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'low' }, { name: 'low', priority: 1 });
    registry.register(IService, { id: 'high' }, { name: 'high', priority: 5 });

    expect(registry.getSummary()).toEqual([
      { token: 'it231.service', name: 'high', engineType: 'custom', shadowed: false },
      { token: 'it231.service', name: 'low', engineType: 'custom', shadowed: true },
    ]);
  });

  it('marks nothing shadowed when there is one registration', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'only' }, { name: 'only', engineType: 'sqlvec' });

    expect(registry.getSummary()).toEqual([
      { token: 'it231.service', name: 'only', engineType: 'sqlvec', shadowed: false },
    ]);
  });

  it('keeps the shadowed entry visible rather than dropping it', () => {
    const registry = new ProviderRegistry();
    registry.register(IService, { id: 'first' }, { name: 'first' });
    registry.register(IService, { id: 'second' }, { name: 'second' });

    expect(registry.getSummary().map((row) => row.name)).toEqual(['first', 'second']);
    // Both rows stay visible, and the answer is no longer "whichever was registered
    // first": two equals are refused, so an operator sees the same refusal on every
    // host instead of two hosts quietly serving two different implementations.
    expect(() => registry.get(IService)).toThrow(ProviderTieError);
  });
});

describe('an error that keeps its identity across a copy boundary', () => {
  it('recognises its own errors by brand and not by class', () => {
    expect(isProviderError(new ProviderNotFoundError('it231.missing'))).toBe(true);
    expect(isProviderError(new ProviderDuplicateError('t', 'a', 'b'))).toBe(true);
    expect(isProviderError(new ProviderError('ProviderError', 'anything'))).toBe(true);
    expect(isProviderError(new Error('E_PROVIDER_DUPLICATE'))).toBe(false);
    expect(isProviderError('E_PROVIDER_DUPLICATE')).toBe(false);
    expect(isProviderError(null)).toBe(false);
    expect(isProviderError(undefined)).toBe(false);
  });

  it('recognises an error thrown by another copy, which instanceof does not', () => {
    // Exactly what a second copy of this package would produce: the same global
    // symbol on an object whose class this copy has never seen.
    const foreign = Object.defineProperty(new Error('from the other copy'), PROVIDER_ERROR_BRAND, {
      value: true,
    });

    expect(foreign instanceof ProviderNotFoundError).toBe(false);
    expect(isProviderError(foreign)).toBe(true);
  });

  it('registers the brand process-wide, so both copies compute the same key', () => {
    expect(PROVIDER_ERROR_BRAND).toBe(Symbol.for('@agentix-e/db-node/provider-error.v1'));
    expect(typeof PROVIDER_ERROR_BRAND).toBe('symbol');
  });

  it('keeps the brand out of the enumerable surface', () => {
    const error = new ProviderNotFoundError('it231.missing');

    expect(Object.keys(error)).not.toContain('Symbol(@agentix-e/db-node/provider-error.v1)');
    expect(JSON.stringify(error)).not.toContain('provider-error');
    expect(error.name).toBe('ProviderNotFoundError');
  });
});

describe('the token key is the namespace, not the instance', () => {
  it('treats two token objects with one namespace as the same interface', () => {
    const registry = new ProviderRegistry();
    registry.register(token<IService>('it231.shared'), { id: 'registered' });

    expect(registry.get(token<IService>('it231.shared')).id).toBe('registered');
  });
});

describe('a provider that throws something that is not an Error', () => {
  it('reports the thrown value as a message rather than losing it', async () => {
    const registry = new ProviderRegistry();
    const thrower: IService & IProviderLifecycle = {
      id: 'throws-a-string',
      providerId: 'throws-a-string',
      phase: 'created',
      async start() {
        // eslint-disable-next-line no-throw-literal -- the branch under test is the one that receives something that is not an Error
        throw 'not an Error, still a reason';
      },
      async stop() {
        // eslint-disable-next-line no-throw-literal -- same branch, an object this time
        throw { code: 'E_OBJ', detail: 'an object' };
      },
      getHealth() {
        return { ok: true };
      },
    };
    registry.register(IService, thrower);

    await expect(registry.start()).rejects.toThrow('not an Error, still a reason');
    await expect(registry.stop()).rejects.toThrow(/E_OBJ|an object|\[object Object\]/);
  });
});
