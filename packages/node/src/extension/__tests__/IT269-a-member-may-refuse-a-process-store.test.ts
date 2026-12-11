/**
 * IT-269 — a member may refuse a store that cannot leave its process.
 *
 * S14 measured the defect and warned about it: three members, three process-scoped stores,
 * three grants of 60, and a green boot line on each. A warning is the most a framework can
 * do on its own, and it is not enough for a deployment that authorises a budget: the
 * operator who reads it has already started three processes that will each grant 60.
 *
 * `storePolicy: 'require-shared'` is the deployment's own answer — refuse the boot instead
 * of describing it. The cases below hold three boundaries:
 *
 *   - the refusal is a `ExtensionHostError` with its own code, not an `ExtensionLoadError`:
 *     no extension is at fault, and the file to open is the host's;
 *   - it happens before the first `activate`, because the budget is read there;
 *   - it needs a membership. A single node on a process store is not a defect, and a policy
 *     that refused it would be a policy nobody could adopt.
 */

import { describe, expect, it, vi } from 'vitest';

import type { IExtensionStore, IStoreBackend } from '../shared-store.js';
import {
  ExtensionHostError,
  MirroredStore,
  PROCESS_LOCAL_STORE,
  SharedStore,
  sharedStore,
  startExtensionHost,
} from '../index.js';

/** A store that says what its scope is, and holds nothing: the policy reads only the first. */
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

/** A store under a key of this file's own, so cases cannot see each other's rows. */
const privateStore = (): SharedStore => sharedStore(Symbol.for(`IT269.${Math.random().toString(36).slice(2)}`));

const host = { name: 'node-1', version: '1.0.0' };
const memberOf = { kind: 'cluster' as const, name: 'orders' };

describe('AC 4 — a member that requires a shared store is refused one it cannot share', () => {
  it('refuses the boot, names the member and the cluster, and never activates anything', async () => {
    const importModule = vi.fn(async () => ({ activate: () => 'activated' }));
    const attempt = startExtensionHost({
      host,
      extensions: [{ name: 'ext-budget', entry: '/app/ext/index.js' }],
      memberOf,
      storePolicy: 'require-shared',
      io: { readSource: async () => 'exports.activate = () => 1;', importModule },
    });

    await expect(attempt).rejects.toBeInstanceOf(ExtensionHostError);
    await expect(attempt).rejects.toMatchObject({ code: 'E_SHARED_STORE_PROCESS_LOCAL' });
    await expect(attempt).rejects.toThrow(
      /E_SHARED_STORE_PROCESS_LOCAL: node-1 is a member of cluster 'orders' and requires a shared store/,
    );
    await expect(attempt).rejects.toThrow(/process-scoped/);
    // The refusal is the point at which nothing has run: an extension activated before the
    // check would have read the budget and registered it, which is the state being refused.
    expect(importModule).not.toHaveBeenCalled();
  });

  it('starts a member whose store can be shared, and does not warn about it', async () => {
    const store = new MirroredStore(privateStore(), backend());
    const started = await startExtensionHost({
      host,
      extensions: [{ name: 'ext-budget', entry: '/app/ext/index.js' }],
      memberOf,
      storePolicy: 'require-shared',
      store,
      io: { readSource: async () => 'exports.activate = () => 1;', importModule: async () => ({ activate: () => 1 }) },
    });

    expect(started.storeScope).toBe('shared');
    expect(started.warnings).toEqual([]);
    expect(started.started).toHaveLength(1);
  });

  it('keeps the warning as the default, so a host that has not adopted the policy still boots', async () => {
    const started = await startExtensionHost({
      host,
      extensions: [],
      memberOf,
      io: { readSource: async () => null },
    });

    expect(started.storeScope).toBe('process');
    expect(started.warnings).toHaveLength(1);
    expect(started.warnings[0]).toContain(PROCESS_LOCAL_STORE);
  });

  it('does not refuse a single node, which has no budget to multiply', async () => {
    // The same store, the same policy, and no membership: nothing is shared because
    // nothing else exists. Refusing here would make the policy unusable for the
    // single-node deployments it has no claim about.
    const started = await startExtensionHost({
      host,
      extensions: [],
      storePolicy: 'require-shared',
      io: { readSource: async () => null },
    });

    expect(started.storeScope).toBe('process');
    expect(started.warnings).toEqual([]);
  });

  it('refuses before an extension that would have thrown anyway, so the code is the policy’s', async () => {
    // Ordering, asserted from the other side: an extension that cannot even be read is
    // not the refused subject here, because the boot refuses the store first.
    const store: IExtensionStore = privateStore();
    const attempt = startExtensionHost({
      host,
      extensions: [{ name: 'ext-budget', entry: '/nowhere/index.js' }],
      memberOf,
      storePolicy: 'require-shared',
      store,
      io: { readSource: async () => null },
    });

    await expect(attempt).rejects.toMatchObject({ code: 'E_SHARED_STORE_PROCESS_LOCAL' });
  });
});
