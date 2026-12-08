/**
 * The views a node publishes and the policy attached to each.
 *
 * ## Why this exists at all
 *
 * The control plane could have answered `GET /control/policies/views` from an
 * object the host happened to keep. It cannot answer `PUT` that way: replacing a
 * policy has to be a *declaration*, which means it survives the process that
 * accepted it, and it has to be visible to the data path that enforces it. A
 * registry is the smallest thing that is both — one map, one store, one order of
 * writes.
 *
 * ## The order that matters
 *
 * `put` updates the map, then the store, and rolls the map back if the store
 * refuses. The other order is worse in a way that is hard to see: persisting
 * first would make the node accept a policy it is not yet enforcing for the
 * duration of the write, and a request that arrived in that window would be
 * answered by the old policy and logged against the new one. Updating first
 * means the window shows the new policy early, which is the direction an
 * operator expects when the HTTP response has not returned yet.
 *
 * @module @agentix-e/db-node/governance
 */

import type { GovernanceStore, ViewPolicy } from '../interfaces/types.js';
import type { IViewPolicyRegistry } from '../interfaces/index.js';
import { GovernanceError } from '../errors.js';
import { WriteQueue, assertJsonDocument, assertViewId, copy } from './support.js';

export class ViewPolicyRegistry implements IViewPolicyRegistry {
  private readonly views = new Map<string, ViewPolicy>();
  private readonly store: GovernanceStore<ViewPolicy> | undefined;
  private readonly writes = new WriteQueue();

  constructor(options: { readonly store?: GovernanceStore<ViewPolicy> } = {}) {
    this.store = options.store;
  }

  async load(): Promise<void> {
    const rows = (await this.store?.load()) ?? [];
    const loaded = new Map<string, ViewPolicy>();
    for (const row of rows) {
      // A stored row is validated with the same rules as a submitted one. A file
      // edited by hand is not a trusted source, and a registry that admitted a
      // view it would refuse through the control plane would answer `list` with
      // something no client could ever have created.
      const view = accept(row, 'the stored view policy');
      if (loaded.has(view.viewId)) {
        throw new GovernanceError(
          `the stored view policy set names "${view.viewId}" twice; a view has one policy, and a file that ` +
            'holds two would be answered by whichever the reader happened to see first',
        );
      }
      loaded.set(view.viewId, view);
    }
    this.views.clear();
    for (const [viewId, view] of loaded) this.views.set(viewId, view);
  }

  async put(view: ViewPolicy): Promise<{ readonly applied: true }> {
    const accepted = accept(view, 'the view policy');
    const previous = this.views.get(accepted.viewId);
    this.views.set(accepted.viewId, accepted);
    try {
      await this.persist();
    } catch (error) {
      if (previous === undefined) this.views.delete(accepted.viewId);
      else this.views.set(accepted.viewId, previous);
      // The failed write may already have written a *later* declaration that
      // included this one, because a queued write serialises the map as it is
      // when it runs. So the rollback is followed by one more write of the
      // restored set, and a node that keeps failing here keeps reporting
      // failures to the operator who is retrying.
      void this.persist().catch(() => undefined);
      throw error;
    }
    return { applied: true };
  }

  list(): readonly ViewPolicy[] {
    // Sorted with the default comparator, which orders strings by code unit: two
    // nodes in the same cluster must list the same views in the same order, and
    // `localeCompare` answers differently under a different `LC_ALL`.
    return [...this.views.keys()].sort().map((viewId) => copy(this.views.get(viewId) as ViewPolicy));
  }

  get(viewId: string): ViewPolicy | null {
    const view = this.views.get(viewId);
    return view === undefined ? null : copy(view);
  }

  private persist(): Promise<void> {
    const store = this.store;
    if (store === undefined) return Promise.resolve();
    // The set is read when the write runs, not when it is queued: a queued write
    // that serialised an older map would make the newest declaration lose to an
    // older one that happened to be slower.
    return this.writes.run(() => store.save(this.list()));
  }
}

/**
 * Validate one declaration and take a private copy of it.
 *
 * The copy is not politeness. `list()` and `get()` hand out copies too, so a host
 * that mutates a view it received cannot change what this registry believes — a
 * mutation that would otherwise be visible to every later reader while the
 * store still held the old bytes, which is the definition of a node that
 * disagrees with its own disk.
 */
function accept(view: ViewPolicy, subject: string): ViewPolicy {
  if (typeof view !== 'object' || view === null) {
    throw new GovernanceError(`${subject} must be an object`);
  }
  const viewId = assertViewId(view.viewId);
  const columns = view.columns;
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new GovernanceError(`${subject} for "${viewId}" declares no columns; a view of nothing cannot be read`);
  }
  const seen = new Set<string>();
  const accepted: string[] = [];
  for (const column of columns) {
    if (typeof column !== 'string' || column.length === 0) {
      throw new GovernanceError(`${subject} for "${viewId}" has a column that is not a non-empty string`);
    }
    if (seen.has(column)) {
      throw new GovernanceError(
        `${subject} for "${viewId}" lists the column "${column}" twice; ` +
          'a projection with a repeated column is ambiguous to every reader of it',
      );
    }
    seen.add(column);
    accepted.push(column);
  }
  assertJsonDocument(view.policy, `${subject} for "${viewId}"`);
  return { viewId, columns: accepted, policy: copy(view.policy) };
}
