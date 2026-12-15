/**
 * IT-334 — the host's two refusals state their whole sentence, and the error names itself.
 *
 * IT-269 and IT-273 pin the codes and the decision to refuse before `activate`. The
 * sentences an operator reads at 03:00 were only matched by fragments, so a mutant that
 * emptied a clause or renamed the error still satisfied every case. An operator's next
 * step is the second half of the refusal — which store to pass, or which policy to
 * choose — so each sentence is asserted whole, and the error's `name` is part of what
 * logs and `instanceof`-free consumers read.
 */

import { describe, expect, it } from 'vitest';

import type { IStoreBackend } from '../shared-store.js';
import { ExtensionHostError, MirroredStore, SharedStore, sharedStore, startExtensionHost } from '../index.js';

const backend = (): IStoreBackend => {
  const rows = new Map<string, unknown>();
  return {
    load: async () => Object.fromEntries(rows),
    put: async (key, value) => {
      rows.set(key, value);
    },
    remove: async (key) => {
      rows.delete(key);
    },
  };
};

const privateStore = (): SharedStore => sharedStore(Symbol.for(`IT334.${Math.random().toString(36).slice(2)}`));
const host = { name: 'node-1', version: '1.0.0' };
const memberOf = { kind: 'cluster' as const, name: 'orders' };
const io = { readSource: async () => 'exports.activate = () => 1;', importModule: async () => ({}) };

/** Capture the refusal so the exact sentence and the error's own name can be read. */
async function refusal(promise: Promise<unknown>): Promise<ExtensionHostError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ExtensionHostError);
    return error as ExtensionHostError;
  }
  throw new Error('the host did not refuse');
}

describe('IT-334 — a host refusal is one sentence an operator can act on', () => {
  it('names ExtensionHostError and states the process-scoped refusal whole', async () => {
    const error = await refusal(
      startExtensionHost({
        host,
        extensions: [],
        memberOf,
        storePolicy: 'require-shared',
        io,
      }),
    );

    expect(error.name).toBe('ExtensionHostError');
    expect(error.code).toBe('E_SHARED_STORE_PROCESS_LOCAL');
    expect(error.message).toBe(
      "E_SHARED_STORE_PROCESS_LOCAL: node-1 is a member of cluster 'orders' and requires a shared store, " +
        'but the one it was handed is process-scoped — every member would authorise its own budget; ' +
        "pass a MirroredStore, or boot with storePolicy 'warn' to accept one budget per member",
    );
  });

  it('names ExtensionHostError and states the unordered-decision refusal whole', async () => {
    const error = await refusal(
      startExtensionHost({
        host,
        extensions: [],
        memberOf,
        storePolicy: 'require-decisions',
        store: new MirroredStore(privateStore(), backend()),
        io,
      }),
    );

    expect(error.name).toBe('ExtensionHostError');
    expect(error.code).toBe('E_SHARED_STORE_NOT_ORDERED');
    expect(error.message).toBe(
      "E_SHARED_STORE_NOT_ORDERED: node-1 requires ordered decisions (storePolicy 'require-decisions') " +
        'and the store it was handed cannot take one: it has no decision log, so a read-modify-write of ' +
        "two members' rows converges as values and multiplies as decisions. Pass a MirroredStore " +
        "constructed with an IDecisionLog — a cluster's consensus-backed log — or boot with storePolicy " +
        "'require-shared' to accept rows that agree while decisions do not",
    );
  });
});
