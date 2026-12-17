/**
 * IT-351 — the virtualization resource types in the closed tenancy vocabulary
 * (issue #20).
 *
 * NovaDB's Virtualization Extension grants access to two tenant-scoped
 * resources: a federated catalog and a data-source connector registered for it.
 * Both are additive rows in the same closed table every other type lives in:
 * same validation, same condition language, same derived operation table.
 * `read` and `query` are separate verbs on the catalog so metadata discovery is
 * grantable without row access, and a connector carries `read`, `configure`
 * and `invoke`.
 *
 * The nine earlier rows and their derived operations must stay byte-for-byte
 * identical; this suite pins them as a baseline so an edit cannot quietly change
 * an existing tenant's policy outcomes while adding the new rows.
 */
import { describe, it, expect } from 'vitest';

import {
  CONDITION_OPERATORS,
  SHARED_ATTRIBUTES,
  STANDARD_OPERATIONS,
  STANDARD_RESOURCE_TYPES,
  TenancyVocabularyError,
  checkTenancyAccess,
  validateCondition,
  validateResourceAttributes,
  validateRoleOperations,
  type Condition,
  type StandardResourceType,
} from '../identity/StandardTenancy.js';

const CATALOG: StandardResourceType = 'novadb.virtualization.catalog';
const CONNECTOR: StandardResourceType = 'novadb.virtualization.connector';

const VIRTUALIZATION_OPERATIONS = [
  'novadb.virtualization.catalog:read',
  'novadb.virtualization.catalog:query',
  'novadb.virtualization.connector:read',
  'novadb.virtualization.connector:configure',
  'novadb.virtualization.connector:invoke',
] as const;

/** The nine pre-existing rows, pinned exactly as they existed before issue #20. */
const BASELINE_ROWS: ReadonlyArray<readonly [string, readonly string[], Readonly<Record<string, unknown>>]> = [
  ['novadb.table', ['read', 'write', 'aggregate', 'export'], { pii: 'boolean' }],
  ['novadb.extension.ontology', ['read', 'invoke'], { domain: 'string' }],
  ['novadb.extension.llm', ['invoke'], { provider: 'string' }],
  ['novadb.extension.embedding', ['invoke'], { modality: ['text', 'image'] }],
  ['novadb.ontology.document', ['read', 'propose', 'approve', 'publish'], { domain: 'string' }],
  [
    'novadb.ontology.projection',
    ['read', 'query', 'entail', 'validate'],
    { face: ['query', 'grounding', 'reasoning'] },
  ],
  ['novadb.ontology.grounding', ['read', 'ground', 'resolve'], { vocabulary: 'string' }],
  ['novadb.ontology.binding', ['read', 'propose', 'approve', 'publish'], { table: 'string' }],
  ['novadb.ai.provider', ['invoke', 'read'], { capability: ['llm', 'embedding'] }],
];

function refusalOf(fn: () => void): TenancyVocabularyError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TenancyVocabularyError);
  return caught as TenancyVocabularyError;
}

describe('IT-351.1 — the two virtualization rows are part of the closed table', () => {
  it('declares the catalog and connector verbs and attribute domains', () => {
    expect(STANDARD_RESOURCE_TYPES[CATALOG]).toEqual({
      operations: ['read', 'query'],
      attributes: { catalog: 'string', kind: 'string', workspace: 'string' },
    });
    expect(STANDARD_RESOURCE_TYPES[CONNECTOR]).toEqual({
      operations: ['read', 'configure', 'invoke'],
      attributes: { catalog: 'string', kind: 'string' },
    });
    expect(Object.isFrozen(STANDARD_RESOURCE_TYPES[CATALOG])).toBe(true);
    expect(Object.isFrozen(STANDARD_RESOURCE_TYPES[CONNECTOR])).toBe(true);
  });

  it('derives exactly the five namespaced operations for the new rows', () => {
    const derived = STANDARD_OPERATIONS.filter((op) => op.startsWith('novadb.virtualization.'));
    expect(derived).toEqual([...VIRTUALIZATION_OPERATIONS]);
    expect(new Set(STANDARD_OPERATIONS).size).toBe(STANDARD_OPERATIONS.length);
  });

  it('keeps the nine pre-existing rows and their derived operations identical', () => {
    for (const [type, operations, attributes] of BASELINE_ROWS) {
      expect((STANDARD_RESOURCE_TYPES as Record<string, unknown>)[type]).toEqual({ operations, attributes });
    }
    const baselineOperations = BASELINE_ROWS.flatMap(([type, operations]) =>
      operations.map((verb) => `${type}:${verb}`),
    );
    expect(baselineOperations).toHaveLength(25);
    expect(STANDARD_OPERATIONS.filter((op) => !op.startsWith('novadb.virtualization.'))).toEqual(baselineOperations);
    expect(SHARED_ATTRIBUTES).toEqual({
      classification: ['public', 'internal', 'confidential', 'restricted'],
      region: ['cn', 'eu', 'us'],
    });
  });

  it('allows a role to name the five operations and refuses every other virtualization verb', () => {
    expect(() => validateRoleOperations([...VIRTUALIZATION_OPERATIONS])).not.toThrow();
    for (const operation of VIRTUALIZATION_OPERATIONS) {
      expect(() => validateRoleOperations([operation])).not.toThrow();
    }
    const refused = [
      'novadb.virtualization.catalog:write',
      'novadb.virtualization.catalog:delete',
      'novadb.virtualization.catalog:configure',
      'novadb.virtualization.connector:query',
      'novadb.virtualization.connector:write',
      'novadb.virtualization.connector:drop',
      'novadb.virtualization.other:read',
      'novadb.virtualization.catalog',
      'novadb.virtualization.connector:read:extra',
    ];
    for (const operation of refused) {
      const error = refusalOf(() => validateRoleOperations([operation]));
      expect(error.code).toBe('E_OPERATION_UNKNOWN');
      expect(error.detail).toContain(operation);
    }
  });
});

describe('IT-351.2 — resource attribute validation for the virtualization rows', () => {
  it('accepts the declared attributes and the shared classification and region', () => {
    expect(() =>
      validateResourceAttributes(CATALOG, {
        catalog: 'sales',
        kind: 'federated',
        workspace: 'analytics',
        classification: 'internal',
        region: 'cn',
      }),
    ).not.toThrow();
    expect(() =>
      validateResourceAttributes(CONNECTOR, {
        catalog: 'sales',
        kind: 'postgres',
        classification: 'restricted',
        region: 'eu',
      }),
    ).not.toThrow();
    // No attribute at all is still a valid record, like every other type.
    expect(() => validateResourceAttributes(CATALOG)).not.toThrow();
    expect(() => validateResourceAttributes(CONNECTOR, {})).not.toThrow();
  });

  it('refuses unknown attributes and out-of-domain shared enums with the existing codes', () => {
    expect(refusalOf(() => validateResourceAttributes(CATALOG, { mystery: 'x' })).code).toBe('E_ATTRIBUTE_UNKNOWN');
    // `workspace` belongs to the catalog, not to the connector.
    expect(refusalOf(() => validateResourceAttributes(CONNECTOR, { workspace: 'analytics' })).code).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(refusalOf(() => validateResourceAttributes(CATALOG, { classification: 'secret' })).code).toBe(
      'E_ATTRIBUTE_ENUM',
    );
    expect(refusalOf(() => validateResourceAttributes(CONNECTOR, { region: 'mars' })).code).toBe('E_ATTRIBUTE_ENUM');
  });

  it('accepts string-typed attributes without narrowing their values', () => {
    expect(() =>
      validateResourceAttributes(CATALOG, { catalog: '', kind: 'any-string', workspace: 'a/b' }),
    ).not.toThrow();
    expect(() => validateResourceAttributes(CONNECTOR, { catalog: 'sales', kind: 'unknown-engine' })).not.toThrow();
  });
});

describe('IT-351.3 — the same closed condition language applies to both types', () => {
  /** Every one of the thirteen operators over the attributes the new rows carry. */
  function conditionOver(type: StandardResourceType): Condition {
    const textAttr = type === CATALOG ? 'resource.catalog' : 'resource.catalog';
    const second = type === CATALOG ? 'resource.workspace' : 'resource.kind';
    return {
      all: [
        { eq: [textAttr, 'sales'] },
        { ne: [second, 'staging'] },
        { in: [textAttr, ['sales', 'finance']] },
        { nin: ['resource.classification', ['restricted']] },
        { exists: 'context.tenant' },
        { prefix: [textAttr, 'sal'] },
        { lt: ['context.score', 10] },
        { lte: ['context.score', 10] },
        { gt: ['context.score', 1] },
        { gte: ['context.score', 1] },
        { any: [{ eq: ['role.duty', 'analyst'] }, { not: { eq: ['context.purpose', 'debug'] } }] },
        { eq: ['resource.region', 'cn'] },
        { exists: 'resource.kind' },
      ],
    };
  }

  it('accepts every condition operator over both virtualization types', () => {
    expect(CONDITION_OPERATORS).toHaveLength(13);
    for (const type of [CATALOG, CONNECTOR]) {
      expect(() => validateCondition(conditionOver(type), type)).not.toThrow();
      expect(() => validateCondition({ prefix: ['resource.kind', 'post'] }, type)).not.toThrow();
      expect(() => validateCondition(null, type)).not.toThrow();
    }
  });

  it('enforces the same attribute, operator and nesting limits as the other rows', () => {
    expect(refusalOf(() => validateCondition({ exists: 'resource.workspace' }, CONNECTOR)).code).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(refusalOf(() => validateCondition({ exists: 'resource.mystery' }, CATALOG)).code).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(refusalOf(() => validateCondition({ contains: ['resource.catalog', 'x'] }, CATALOG)).code).toBe(
      'E_CONDITION_INVALID',
    );
    // Depth 9 exceeds the depth-8 budget just as it does for the other types.
    let nested: Condition = { eq: ['resource.catalog', 'sales'] };
    for (let depth = 0; depth < 9; depth += 1) nested = { not: nested };
    expect(refusalOf(() => validateCondition(nested, CATALOG)).code).toBe('E_CONDITION_INVALID');
    // 65 nodes exceeds the 64-node budget.
    const tooMany: Condition = {
      all: Array.from({ length: 16 }, () => ({
        any: Array.from({ length: 4 }, () => ({ eq: ['resource.catalog', 'sales'] })),
      })),
    };
    expect(refusalOf(() => validateCondition(tooMany, CONNECTOR)).code).toBe('E_CONDITION_INVALID');
    expect(
      refusalOf(() => validateCondition({ eq: ['resource.catalog', 'x'] }, 'novadb.virtualization.mystery')).code,
    ).toBe('E_RESOURCE_TYPE_UNKNOWN');
  });

  it('decides access for the new operations through the same checker', () => {
    const result = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.virtualization.catalog:query',
      role: { operations: ['novadb.virtualization.catalog:query'], attributes: { duty: 'analyst' } },
      resource: {
        type: CATALOG,
        id: 'catalog-sales',
        attributes: { catalog: 'sales', kind: 'federated', workspace: 'analytics', classification: 'internal' },
      },
      bindings: [
        {
          selector: {
            type: CATALOG,
            resource: { in: ['resource.classification', ['public', 'internal']] },
          },
          effect: 'allow',
        },
      ],
      context: { purpose: 'analytics' },
    });
    expect(result).toEqual({ allowed: true, checks: { masked: [] } });

    const denied = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.virtualization.connector:configure',
      role: { operations: ['novadb.virtualization.connector:read'], attributes: { duty: 'analyst' } },
      resource: { type: CONNECTOR, id: 'connector-1', attributes: { catalog: 'sales', kind: 'postgres' } },
      bindings: [{ selector: { type: CONNECTOR }, effect: 'allow' }],
    });
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('E_NOT_GRANTED');
  });
});
