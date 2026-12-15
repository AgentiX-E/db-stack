/**
 * Multi-tenant observability on the control plane.
 *
 * A tenant is a host concept: this package does not own tenant records, and it
 * does not assume a storage engine, a quota implementation or a registry. What
 * it owns is the *shape* in which a host reports what its tenants hold, so the
 * management plane has one vocabulary for every engine:
 *
 *   - a tenant has a lifecycle `status`, free-form `attributes` and numeric
 *     `metrics`, none of which this module filters, renames or truncates;
 *   - a resource has an identifier, a host-defined `type`, its own `status`,
 *     and again the complete `attributes` and `metrics` the host reports;
 *   - the tenant view carries the resources it owns so every resource is
 *     observable through the control plane, not only counted.
 *
 * The callbacks are optional and per member, like every other control port: a
 * host that can list tenants but not describe one still answers `C-43` and
 * receives a named refusal (`E_CAPABILITY_GAP` naming `tenants.tenant`) for
 * `C-44` rather than an empty document.
 *
 * Two host-side absences mean different things and the surface keeps them
 * apart: a list callback returning an empty array is a node with no tenants,
 * while a describe callback returning `null` is a tenant the control plane
 * cannot find, which becomes `404 E_NOT_FOUND` naming the identifier.
 */

import type { Awaitable, JsonRecord } from './ports.js';

/**
 * Every metric a host reports, by name.
 *
 * Values are numbers so a tenant view can be scraped or graphed without a
 * second interpretation layer. The record is passed through verbatim: a metric
 * the host reports is a metric the operator can see, including zero and
 * negative observations. Non-numeric facts belong in `attributes`.
 */
export type TenantMetrics = Readonly<Record<string, number>>;

/** One tenant row, as `/control/tenants` reports it. */
export interface TenantSummary {
  readonly tenantId: string;
  /** Host-defined lifecycle state. No vocabulary is imposed; `active`, `suspended` and `archiving` are conventions. */
  readonly status: string;
  /** Every attribute the host reports for the tenant, forwarded unchanged. */
  readonly attributes: JsonRecord;
  /** Every tenant-level metric the host reports, forwarded unchanged. */
  readonly metrics: TenantMetrics;
  /** How many resources the tenant holds, as counted from its resource view. */
  readonly resourceCount: number;
}

/** One resource row, as a tenant report and the resource endpoints expose it. */
export interface TenantResourceView {
  readonly resourceId: string;
  /** Host-defined resource kind, e.g. `novadb.table` or an engine's own type. */
  readonly type: string;
  /** Host-defined state of this resource, e.g. `ready`, `degraded` or `failed`. */
  readonly status: string;
  /** Every attribute the host reports for the resource, forwarded unchanged. */
  readonly attributes: JsonRecord;
  /** Every metric the host reports for the resource, forwarded unchanged. */
  readonly metrics: TenantMetrics;
}

/** One tenant in full, as `/control/tenants/{tenantId}` reports it. */
export interface TenantDetail {
  readonly tenantId: string;
  readonly status: string;
  readonly attributes: JsonRecord;
  readonly metrics: TenantMetrics;
  /** Every resource the tenant holds, each with its status, attributes and metrics. */
  readonly resources: readonly TenantResourceView[];
}

/** Narrowing accepted by the resources endpoint. Absent fields do not filter. */
export interface TenantResourceQuery {
  readonly type?: string;
  readonly status?: string;
}

/**
 * The tenant observability port.
 *
 * `resources` answers `null` when the tenant is unknown, so an empty list and a
 * tenant that does not exist are different answers. `resource` answers `null`
 * for either an unknown tenant or an unknown resource; the endpoint names both
 * identifiers in the refusal.
 */
export interface TenancyPort {
  readonly list?: () => Awaitable<readonly TenantSummary[]>;
  readonly tenant?: (tenantId: string) => Awaitable<TenantDetail | null>;
  readonly resources?: (tenantId: string) => Awaitable<readonly TenantResourceView[] | null>;
  readonly resource?: (tenantId: string, resourceId: string) => Awaitable<TenantResourceView | null>;
}

/**
 * Apply the resources endpoint's narrowing without touching the rows.
 *
 * Filtering happens in the surface rather than in each host so two deployments
 * answer the same query the same way. Every matching row is returned exactly as
 * the host produced it: attributes, metrics and unknown future fields survive.
 */
export function selectTenantResources(
  resources: readonly TenantResourceView[],
  query: TenantResourceQuery,
): readonly TenantResourceView[] {
  return resources.filter(
    (resource) =>
      (query.type === undefined || resource.type === query.type) &&
      (query.status === undefined || resource.status === query.status),
  );
}

/**
 * Project a full tenant report onto its summary row.
 *
 * A host that keeps details answers `/control/tenants` from the same record
 * with one call, so the count in the list cannot disagree with the resources in
 * the detail. Fields are copied by reference, never normalized.
 */
export function tenantSummaryOf(detail: TenantDetail): TenantSummary {
  return {
    tenantId: detail.tenantId,
    status: detail.status,
    attributes: detail.attributes,
    metrics: detail.metrics,
    resourceCount: detail.resources.length,
  };
}
