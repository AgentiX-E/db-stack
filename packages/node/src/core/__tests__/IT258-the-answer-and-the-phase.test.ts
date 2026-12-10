/**
 * IT-258 — the registry's remaining decisions, judged where they are taken.
 *
 * `IT-256` read back the sentences. This suite reads back the three decisions those
 * sentences sit on top of, and it was written after the mutation gate named them:
 *
 *  - **Which instance answers.** A decision names an *id*, and two rows may share one —
 *    the adjudicator separates them by priority and then names the id they both carry.
 *    So the answer has to be the row the decision was derived from, not the first row
 *    that happens to answer to the name.
 *  - **When a phase runs.** `start()` and `stop()` are re-entrant by design: a second
 *    caller that arrives while the first is awaiting a provider must not start it
 *    again. Every way of writing that guard is invisible to a sequential test, which is
 *    why the cases here call twice before either call is allowed to finish.
 *  - **What a provider has to be.** `_isLifecycleManaged` asks four questions of an
 *    instance a caller supplied, and the first of them is "is this even an object".
 *
 * And it reads back what the catalogue gets: a row's priority comes from the candidate
 * the host ranked, its engine family from the registration — one row, two halves, and a
 * page that mixed them up would be a page nobody could diff between hosts.
 */

import { describe, expect, it, vi } from 'vitest';

import type { ContractId } from '@agentix-e/db-specs';

import { ContractCatalog } from '../../contract/catalog.js';

import type { ProviderHostContract } from '../provider.js';
import {
  ProviderContractMismatchError,
  ProviderDuplicateError,
  ProviderDuplicateImplError,
  ProviderNotFoundError,
  ProviderRegistry,
  ProviderStartError,
  ProviderStopError,
  token,
} from '../provider.js';

const hostContract: ProviderHostContract = {
  contractId: 'db-node.host' as ContractId,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact',
  contractEpoch: 7,
  priorityCeiling: 100,
};

const probe = token<Record<string, unknown>>('health.probe');

describe('the answer is the row the decision was taken from', () => {
  it('answers with the higher-priority row when two rows share one id', () => {
    // The adjudicator separates these by priority and then names the id they share, so
    // this is the case where "look the id up" and "follow the decision" disagree.
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'first' }, { implId: 'shared', priority: 10 });
    registry.register(probe, { id: 'second' }, { implId: 'shared', priority: 90 });

    expect(registry.get(probe)).toEqual({ id: 'second' });
  });

  it('names the head of the order it returns, which is the row the registry answers with', () => {
    // `resolveToken` reads the winner as the head of the decision's own order. That is a
    // fact about the adjudicator rather than about this registry, so it is asserted here:
    // a change that made the winner something other than the head would fail this line
    // instead of returning the wrong instance from `get()`.
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'low' }, { implId: 'zulu', priority: 10 });
    registry.register(probe, { id: 'high' }, { implId: 'alpha', priority: 90 });

    const decision = registry.decisionFor(probe);

    expect(decision.selected).toBe('alpha');
    expect(decision.candidates[0]?.implId).toBe(decision.selected);
    expect(registry.get(probe)).toEqual({ id: 'high' });
  });

  it('marks no row of the page when the decision selected nothing', () => {
    const catalog = new ContractCatalog();
    const registry = new ProviderRegistry({ catalog, contract: hostContract });
    registry.register(probe, { id: 'one' }, { implId: 'alpha', priority: 50 });
    registry.register(probe, { id: 'two' }, { implId: 'zulu', priority: 50 });

    expect(() => registry.get(probe)).toThrow();

    const rows = catalog.describe('db-node.host')?.implementations ?? [];
    expect(rows.map((row) => row.selected)).toEqual([false, false]);
  });
});

describe('a phase runs once, however many callers are waiting on it', () => {
  it('starts a provider once when a second caller arrives mid-phase', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'p',
      start: async () => {
        calls.push('start:p');
        await gate;
      },
      stop: async () => {
        calls.push('stop:p');
      },
    });

    const first = registry.start();
    const second = registry.start();
    release();
    await Promise.all([first, second]);

    expect(calls).toEqual(['start:p']);
    expect(registry.phase).toBe('started');
  });

  it('stops a provider once when a second caller arrives mid-phase', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'p',
      start: async () => undefined,
      stop: async () => {
        calls.push('stop:p');
        await gate;
      },
    });

    const first = registry.stop();
    const second = registry.stop();
    release();
    await Promise.all([first, second]);

    expect(calls).toEqual(['stop:p']);
    expect(registry.phase).toBe('stopped');
  });
});

describe('a provider has to be an object before it can be asked anything else', () => {
  it('registers an instance that is not an object, and never asks the phase about it', async () => {
    // A token is a type-level promise and the registry is a runtime table: a string, a
    // function, a number all reach it from JavaScript. None of them can carry `start`,
    // and asking `in` about one throws.
    const registry = new ProviderRegistry();
    registry.register(probe, 'not-a-provider' as unknown as Record<string, unknown>);

    await registry.start();

    expect(registry.get(probe)).toBe('not-a-provider');
  });

  it('does not track a managed shape that names no id', async () => {
    // The id is the key the phase reports failures under and stops by. A shape with
    // `start` and `stop` but no id is a provider `start()` would run and nothing could
    // ever name again.
    const start = vi.fn(async () => undefined);
    const registry = new ProviderRegistry();
    registry.register(probe, { providerId: undefined, start, stop: async () => undefined });

    await registry.start();

    expect(start).not.toHaveBeenCalled();
    expect(registry.get(probe)).toMatchObject({ providerId: undefined });
  });
});

describe('the catalogue row is one row built from two halves', () => {
  it('files the priority the host ranked by, and the engine the registration named', () => {
    // The ceiling makes the two halves disagree: the registration asked for 1000, the
    // host admitted 60, and the page has to say 60 while still naming the engine the
    // registration came from.
    const catalog = new ContractCatalog();
    const registry = new ProviderRegistry({ catalog, contract: { ...hostContract, priorityCeiling: 60 } });
    registry.register(probe, { id: 'loud' }, { implId: 'loud', priority: 1000, engineType: 'sqlvec' });
    registry.get(probe);

    const [row] = catalog.describe('db-node.host')?.implementations ?? [];

    expect(row).toEqual({
      token: 'health.probe',
      implId: 'loud',
      contractVersion: '2.0.0',
      engineType: 'sqlvec',
      effectivePriority: 60,
      prioritySource: 'declared-clamped',
      selected: true,
    });
  });

  it('still publishes every row when the decision refuses the set', () => {
    // The page is what an operator reads to find the candidate that has to move, so a
    // refusal has to leave the rows behind — with their own stamps and none of them
    // marked as having answered.
    const catalog = new ContractCatalog();
    const registry = new ProviderRegistry({ catalog, contract: hostContract });
    registry.register(probe, { id: 'local' }, { implId: 'local', priority: 10 });
    registry.register(probe, { id: 'foreign' }, { implId: 'foreign', priority: 99, contractEpoch: 9 });

    expect(() => registry.get(probe)).toThrow(ProviderContractMismatchError);

    const rows = catalog.describe('db-node.host')?.implementations ?? [];
    expect(rows.map((row) => `${row.implId}:${String(row.effectivePriority)}:${String(row.selected)}`)).toEqual([
      'foreign:99:false',
      'local:10:false',
    ]);
  });
});

describe('a refusal names every foreign epoch it saw', () => {
  it('lists them in the order the candidates were ranked, separated the way a list is', () => {
    // One epoch is the common case and `IT-256` covers it. Two is where the separator
    // stops being decoration: `98` and `9, 8` are different sentences, and only one of
    // them can be read back as two numbers.
    const registry = new ProviderRegistry({ contract: hostContract });
    registry.register(probe, { id: 'a' }, { implId: 'a', contractEpoch: 9 });
    registry.register(probe, { id: 'b' }, { implId: 'b', contractEpoch: 8 });

    expect(() => registry.get(probe)).toThrow(
      'E_CONTRACT_MISMATCH: health.probe — token "health.probe" carries candidates at contract epoch 9, 8, ' +
        'and this host serves 7',
    );
  });
});

describe('every error says which class it is, because a log line is all a reader has', () => {
  it('keeps the name on the four refusals a registry throws', () => {
    expect(new ProviderNotFoundError('health.probe').name).toBe('ProviderNotFoundError');
    expect(new ProviderDuplicateError('health.probe', 'incoming', 'holder').name).toBe('ProviderDuplicateError');

    const duplicateImpl = (() => {
      const registry = new ProviderRegistry();
      registry.register(probe, { id: 'one' }, { implId: 'dup' });
      registry.register(probe, { id: 'two' }, { implId: 'dup' });
      try {
        registry.get(probe);
        return null;
      } catch (error) {
        return error as ProviderDuplicateImplError;
      }
    })();
    expect(duplicateImpl?.name).toBe('ProviderDuplicateImplError');

    const mismatch = (() => {
      const registry = new ProviderRegistry({ contract: hostContract });
      registry.register(probe, { id: 'one' }, { contractEpoch: 9 });
      try {
        registry.get(probe);
        return null;
      } catch (error) {
        return error as ProviderContractMismatchError;
      }
    })();
    expect(mismatch?.name).toBe('ProviderContractMismatchError');
    expect(mismatch?.code).toBe('E_CONTRACT_MISMATCH');
  });

  it('answers `null` for the decision it was not given, rather than nothing at all', () => {
    // The field is `Decision | null`, and the difference is what a caller can print: a
    // refusal raised from `bindContract` has no decision behind it, and `null` says that
    // where `undefined` would say the property was never set.
    expect(new ProviderContractMismatchError('health.probe', 'the details').decision).toBeNull();
  });

  it('names the holder, the newcomer and what the collision costs', () => {
    expect(new ProviderDuplicateError('health.probe', 'incoming', 'holder').message).toBe(
      'E_PROVIDER_DUPLICATE: "incoming" cannot be registered for token "health.probe" — "holder" already ' +
        'holds it; two providers under one token means one of them is unreachable while still holding ' +
        'whatever it opened',
    );
  });

  it('lists both shared ids when a set carries two of them', () => {
    const registry = new ProviderRegistry();
    registry.register(probe, { id: 'one' }, { implId: 'dup' });
    registry.register(probe, { id: 'two' }, { implId: 'dup' });
    registry.register(probe, { id: 'three' }, { implId: 'dup2' });
    registry.register(probe, { id: 'four' }, { implId: 'dup2' });

    expect(() => registry.get(probe)).toThrow(
      'E_DUPLICATE_IMPL_ID: "health.probe" registers 2 implementation id(s) more than once (dup, dup2) — ' +
        'a decision selects an id, so two rows under one id leave no answer anybody could name; register ' +
        'them with distinct `name` or `implId` values',
    );
  });

  it('reports every failed start in one sentence, each failure under its own id', async () => {
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'p1',
      start: async () => {
        throw new Error('boom');
      },
      stop: async () => undefined,
    });
    registry.register(probe, {
      providerId: 'p2',
      start: async () => {
        throw new Error('bang');
      },
      stop: async () => undefined,
    });

    const error = (await registry.start().catch((reason: ProviderStartError) => reason)) as ProviderStartError;

    expect(error.name).toBe('ProviderStartError');
    expect(error.message).toBe('Provider start failed: [p1] boom; [p2] bang');
    expect(error.failures.map((failure) => failure.id)).toEqual(['p1', 'p2']);
  });

  it('reports every failed stop in reverse priority order, under its own id', async () => {
    const registry = new ProviderRegistry();
    registry.register(probe, {
      providerId: 'first',
      start: async () => undefined,
      stop: async () => {
        throw new Error('boom');
      },
    });
    registry.register(probe, {
      providerId: 'second',
      start: async () => undefined,
      stop: async () => {
        throw new Error('bang');
      },
    });

    const error = (await registry.stop().catch((reason: ProviderStopError) => reason)) as ProviderStopError;

    expect(error.name).toBe('ProviderStopError');
    expect(error.message).toBe('Provider stop failed: [second] bang; [first] boom');
    expect(error.failures.map((failure) => failure.id)).toEqual(['second', 'first']);
  });
});
