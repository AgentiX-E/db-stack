/**
 * IT-314 — a non-delegable operation and a reserved role (issue #16).
 *
 * The delegation lattice added in IT-310 asks whether the grantor holds what it
 * grants (`role ⊆ ceiling ⊆ GRANTABLE`, `grantorOps ⊇ roleOps`). That lattice
 * still admits two requests the tenancy model must refuse:
 *
 *   - a role definition naming an operation the host classifies as
 *     non-delegable (the permission-management operations themselves); and
 *   - a binding of a reserved role (the role that *is* the ceiling) by a caller
 *     that is not acting as the platform.
 *
 * Both refusals are `E_TENANT_ADMIN_ONLY` and both are driven by the optional
 * classification the host supplies: with the new fields absent every result of
 * IT-310 and IT-183 is unchanged.
 */
import { describe, expect, it } from 'vitest';

import { assignOperationSets, type AssignmentItem } from '../identity/Catalog.js';

const CEILING = [
  'novadb.table:read',
  'novadb.table:write',
  'novadb.binding:grant',
  'novadb.binding:revoke',
  'novadb.role:define',
  'novadb.role:bind',
];

const NON_DELEGABLE = [
  'novadb.binding:grant',
  'novadb.binding:revoke',
  'novadb.role:define',
  'novadb.role:bind',
] as const;

function item(overrides: Partial<AssignmentItem> = {}): AssignmentItem {
  return {
    roleId: 'tenant-editor',
    resourceId: 'novadb.table',
    operationSet: ['novadb.table:read'],
    registered: CEILING,
    ...overrides,
  };
}

describe('IT-314.1 — a role definition cannot name a non-delegable operation', () => {
  it('refuses the role definition and names the offending operation in units', () => {
    const result = assignOperationSets([
      item({
        forRole: true,
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.table:read', 'novadb.binding:grant'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({
      code: 'E_TENANT_ADMIN_ONLY',
      materialized: 0,
      units: ['novadb.binding:grant'],
    });
  });

  it('names every offending operation in the order the request selected them', () => {
    const result = assignOperationSets([
      item({
        forRole: true,
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.role:bind', 'novadb.table:write', 'novadb.binding:grant'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({
      code: 'E_TENANT_ADMIN_ONLY',
      materialized: 0,
      units: ['novadb.role:bind', 'novadb.binding:grant'],
    });
  });

  it('accepts a role definition made only of delegable operations', () => {
    const result = assignOperationSets([
      item({
        forRole: true,
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.table:read', 'novadb.table:write'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });

  it('accepts a role definition when the classification is empty', () => {
    const result = assignOperationSets([
      item({
        forRole: true,
        nonDelegable: [],
        operationSet: ['novadb.binding:grant'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });
});

describe('IT-314.2 — the classification applies to role definitions, not bindings', () => {
  it('a binding of a non-reserved role keeps working with the same non-delegable set', () => {
    const result = assignOperationSets([
      item({
        roleId: 'tenant-editor',
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.table:read', 'novadb.table:write'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });

  it('explicit forRole: false is a binding and is not refused for the classification', () => {
    const result = assignOperationSets([
      item({
        forRole: false,
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.table:read', 'novadb.binding:grant'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });

  it('omitting nonDelegable leaves a role definition exactly as before', () => {
    const result = assignOperationSets([
      item({
        forRole: true,
        operationSet: ['novadb.table:read', 'novadb.binding:grant'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });
});

describe('IT-314.3 — a reserved role binding requires the platform flag', () => {
  it('refuses binding a reserved role without platform: true', () => {
    const result = assignOperationSets([
      item({
        roleId: 'tenant-admin',
        reservedRole: true,
        operationSet: ['novadb.table:read', 'novadb.binding:grant'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'E_TENANT_ADMIN_ONLY', materialized: 0 });
  });

  it('refuses an explicit platform: false as well', () => {
    const result = assignOperationSets([
      item({
        roleId: 'tenant-admin',
        reservedRole: true,
        platform: false,
        operationSet: ['novadb.table:read'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'E_TENANT_ADMIN_ONLY', materialized: 0 });
  });

  it('accepts binding a reserved role when the caller acts as the platform', () => {
    const result = assignOperationSets([
      item({
        roleId: 'tenant-admin',
        reservedRole: true,
        platform: true,
        operationSet: ['novadb.table:read', 'novadb.binding:grant'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });

  it('a non-reserved role binding does not require the platform flag', () => {
    const result = assignOperationSets([
      item({ roleId: 'tenant-editor', reservedRole: false, operationSet: ['novadb.table:read'] }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });
});

describe('IT-314.4 — batch atomicity and the order of the checks', () => {
  it('materializes nothing when a later item in the batch names a non-delegable operation', () => {
    const result = assignOperationSets([
      item({ forRole: true, nonDelegable: NON_DELEGABLE, operationSet: ['novadb.table:read'] }),
      item({
        forRole: true,
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.table:read', 'novadb.role:define'],
        grantorOperations: CEILING,
      }),
    ]);
    expect(result).toEqual({
      code: 'E_TENANT_ADMIN_ONLY',
      materialized: 0,
      units: ['novadb.role:define'],
    });
  });

  it('materializes nothing when a later item binds a reserved role without the platform flag', () => {
    const result = assignOperationSets([
      item({ reservedRole: true, platform: true }),
      item({ roleId: 'tenant-admin', reservedRole: true }),
    ]);
    expect(result).toEqual({ code: 'E_TENANT_ADMIN_ONLY', materialized: 0 });
  });

  it('still validates registration before the non-delegable classification', () => {
    const result = assignOperationSets([
      item({
        forRole: true,
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.unknown:read', 'novadb.binding:grant'],
        registered: CEILING,
      }),
    ]);
    expect(result).toEqual({ code: 'E_PARTIAL_FAILURE', materialized: 0 });
  });

  it('still refuses escalation before the non-delegable classification', () => {
    const result = assignOperationSets([
      item({
        forRole: true,
        nonDelegable: NON_DELEGABLE,
        operationSet: ['novadb.table:read', 'novadb.binding:grant'],
        grantorOperations: ['novadb.table:read'],
      }),
    ]);
    expect(result).toEqual({
      code: 'E_ESCALATION_REFUSED',
      materialized: 0,
      units: ['novadb.binding:grant'],
    });
  });

  it('an empty batch is still E_PARTIAL_FAILURE', () => {
    expect(assignOperationSets([])).toEqual({ code: 'E_PARTIAL_FAILURE', materialized: 0 });
  });

  it('keeps the exact pre-IT-314 result shape when the new fields are absent', () => {
    const result = assignOperationSets([item({ grantorOperations: CEILING })]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
    expect('units' in result).toBe(false);
  });
});
