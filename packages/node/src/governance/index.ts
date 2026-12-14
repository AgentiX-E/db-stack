/**
 * The declarative governance plane: view policies and quota scopes.
 *
 * Both are declared by an operator, held across restarts, and read by the data
 * path on every request. Both are offered as callback interfaces rather than as
 * an HTTP surface, so a host that has no control plane can still enforce them,
 * and so the control plane is a *view* of the same objects rather than a second
 * copy of the numbers.
 *
 * ```ts
 * import { JsonFileStore, QuotaTree, ViewPolicyRegistry } from "@agentix-e/db-node/governance";
 *
 * const policies = new ViewPolicyRegistry({ store: new JsonFileStore("/var/lib/db/policies.json") });
 * const quotas = new QuotaTree({ store: new JsonFileStore("/var/lib/db/quotas.json") });
 * await policies.load();
 * await quotas.load();
 *
 * await policies.put({ viewId: "orders", columns: ["id", "total"], policy: { rowFilter: "tenant = current" } });
 * await quotas.set("tenant-a", { concurrency: 8, rows: 1_000, bytes: 10_000 });
 *
 * const decision = quotas.admit("tenant-a/reporting", { rows: 200, bytes: 4_096 });
 * if (decision.admitted) {
 *   try { /* run the query *\/ } finally { decision.release(); }
 * }
 * ```
 *
 * @module @agentix-e/db-node/governance
 */

export type {
  GovernanceOptions,
  GovernanceStore,
  PolicyDocument,
  QuotaAdmissionGuard,
  QuotaAdmissionGuardDecision,
  QuotaCost,
  QuotaDecision,
  QuotaLimits,
  QuotaRefusal,
  QuotaRefusalReason,
  ViewPolicy,
} from './interfaces/types.js';
export type { IQuotaTree, IViewPolicyRegistry } from './interfaces/index.js';

export { GovernanceError } from './errors.js';
export { JsonFileStore } from './impl/JsonFileStore.js';
export { QuotaTree } from './impl/QuotaTree.js';
export { ViewPolicyRegistry } from './impl/ViewPolicyRegistry.js';
