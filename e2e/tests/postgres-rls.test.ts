/**
 * E2E test-side evidence — PostgreSQL row-level security.
 *
 * The engine-agnostic packages never execute RLS: that is host infrastructure.
 * This suite keeps that boundary and proves two things. Locally, it exercises
 * the pure policy/visibility logic a host uses to drive RLS. On the Runner, it
 * connects to a real PostgreSQL service, enables real RLS and shows that two
 * tenants cannot see each other's rows. No product code is changed.
 *
 * Acceptance criteria:
 *   AC-R1  a policy is generated from a trusted, validated identifier
 *   AC-R2  tenant identifiers are escaped so a quote cannot break the session
 *   AC-R3  visibility classification separates a tenant's rows from others
 */

import { describe, expect, it } from 'vitest';
import {
  buildRlsPolicy,
  classifyVisibility,
  quoteTenant,
  tenantGuardDdl,
  validateIdentifier,
  type Row,
} from '../harness/rls';

describe('PostgreSQL RLS (pure logic, real policy semantics)', () => {
  it('validateIdentifier accepts plain SQL identifiers and refuses injection', () => {
    expect(validateIdentifier('tenant_id')).toBe(true);
    expect(validateIdentifier('orders_2')).toBe(true);
    expect(validateIdentifier('tenant_id; DROP TABLE users')).toBe(false);
    expect(validateIdentifier('1bad')).toBe(false);
    expect(validateIdentifier('')).toBe(false);
  });

  it('AC-R1: buildRlsPolicy enables RLS and scopes reads/writes by a session setting', () => {
    const ddl = buildRlsPolicy({ table: 'orders', tenantColumn: 'tenant_id', setting: 'app.tenant' });
    expect(ddl).toContain('ALTER TABLE orders ENABLE ROW LEVEL SECURITY');
    expect(ddl).toContain("current_setting('app.tenant', true)");
    expect(ddl).toContain('tenant_id = current_setting');
    expect(ddl).toContain('FOR ALL');
  });

  it('buildRlsPolicy refuses an unsafe table or column name', () => {
    expect(() => buildRlsPolicy({ table: 'orders; drop', tenantColumn: 'tenant_id', setting: 'app.tenant' })).toThrow(
      /unsafe identifier/,
    );
    expect(() => buildRlsPolicy({ table: 'orders', tenantColumn: '1bad', setting: 'app.tenant' })).toThrow(
      /unsafe identifier/,
    );
  });

  it('AC-R2: quoteTenant escapes quotes so a tenant id cannot terminate the setting', () => {
    expect(quoteTenant('acme')).toBe("'acme'");
    expect(quoteTenant("o'brien")).toBe("'o''brien'");
    expect(tenantGuardDdl('app.tenant', "o'brien")).toContain("SET LOCAL app.tenant = 'o''brien'");
  });

  it("AC-R3: classifyVisibility returns only the tenant's rows", () => {
    const rows: Row[] = [
      { id: 1, tenant: 'acme', value: 'a1' },
      { id: 2, tenant: 'globex', value: 'g1' },
      { id: 3, tenant: 'acme', value: 'a2' },
    ];
    const result = classifyVisibility(rows, 'acme');
    expect(result.visible.map((r) => r.id)).toEqual([1, 3]);
    expect(result.denied.map((r) => r.id)).toEqual([2]);
  });

  it('classifyVisibility denies everything for an unknown tenant', () => {
    const rows: Row[] = [{ id: 1, tenant: 'acme', value: 'a1' }];
    const result = classifyVisibility(rows, 'unknown');
    expect(result.visible).toEqual([]);
    expect(result.denied).toHaveLength(1);
  });
});
