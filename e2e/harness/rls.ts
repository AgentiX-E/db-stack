/**
 * Host-side PostgreSQL row-level-security helpers (test-side evidence only).
 *
 * The engine-agnostic packages never execute SQL or enforce RLS: that belongs
 * to a host. These pure helpers build the DDL and classify visibility the way a
 * host would, so the Runner can pair them with a real PostgreSQL service and
 * prove tenant isolation against the database itself. No product code, no
 * driver import, no mock.
 */

/** A row as the host sees it before the database applies RLS. */
export interface Row {
  id: number;
  tenant: string;
  value: string;
}

export interface PolicySpec {
  table: string;
  tenantColumn: string;
  setting: string;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Accept only plain SQL identifiers — a policy name must not become SQL. */
export function validateIdentifier(name: string): boolean {
  return IDENTIFIER.test(name);
}

/** Escape a tenant value so it cannot terminate the session setting literal. */
export function quoteTenant(tenant: string): string {
  return `'${tenant.replaceAll("'", "''")}'`;
}

/** Build a `SET LOCAL` guard for a tenant, escaped through quoteTenant. */
export function tenantGuardDdl(setting: string, tenant: string): string {
  return `SET LOCAL ${setting} = ${quoteTenant(tenant)};`;
}

/**
 * Build the RLS DDL for a tenant-scoped table. Both identifiers are validated;
 * an unsafe name throws rather than emitting injectable SQL.
 */
export function buildRlsPolicy(spec: PolicySpec): string {
  if (!validateIdentifier(spec.table) || !validateIdentifier(spec.tenantColumn)) {
    throw new Error(`unsafe identifier in RLS policy: ${spec.table}.${spec.tenantColumn}`);
  }
  const guard = `current_setting('${spec.setting.replaceAll("'", "''")}', true)`;
  return [
    `ALTER TABLE ${spec.table} ENABLE ROW LEVEL SECURITY;`,
    `CREATE POLICY ${spec.table}_tenant_isolation ON ${spec.table}`,
    `  FOR ALL`,
    `  USING (${spec.tenantColumn} = ${guard})`,
    `  WITH CHECK (${spec.tenantColumn} = ${guard});`,
  ].join('\n');
}

/** Classify rows into visible / denied for one tenant — the host's expectation. */
export function classifyVisibility(rows: readonly Row[], tenant: string): { visible: Row[]; denied: Row[] } {
  const visible: Row[] = [];
  const denied: Row[] = [];
  for (const row of rows) {
    (row.tenant === tenant ? visible : denied).push(row);
  }
  return { visible, denied };
}
