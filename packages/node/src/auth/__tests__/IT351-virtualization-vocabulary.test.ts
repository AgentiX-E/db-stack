/**
 * IT-351 — additive rows in a host-supplied tenancy vocabulary (issue #20;
 * explicit-vocabulary migration in IT-372 / issue #24).
 *
 * The fixture vocabulary below demonstrates two additive tenant-scoped resource
 * types: a federated catalog and a data-source connector. They use the same
 * validation, condition language and derived operation table as every other row.
 * `read` and `query` on the catalog are distinct operations on purpose so
 * metadata discovery is grantable without row access; a connector carries
 * `read`, `configure` and `invoke`.
 *
 * The fixture's nine earlier rows and their derived operations stay identical;
 * this suite pins them as a baseline so an edit cannot quietly change a tenant's
 * policy outcomes while adding rows.
 */
import { describe, it, expect } from 'vitest';

import {
  CONDITION_OPERATORS,
  SHARED_ATTRIBUTES,
  TenancyVocabularyError,
  checkTenancyAccessWith,
  defineTenancyVocabulary,
  validateConditionWith,
  validateResourceAttributesWith,
  validateRoleOperationsWith,
  type Condition,
  type AttributeDomain,
  type ResourceTypeSchema,
  type TenancyVocabulary,
} from '../identity/TenancyVocabulary.js';

function schema(verbs: readonly string[], attributes: Readonly<Record<string, AttributeDomain>>): ResourceTypeSchema {
  return Object.freeze({
    operations: Object.freeze([...verbs]),
    attributes: Object.freeze({ ...attributes }),
  });
}

/**
 * The fixture vocabulary. It is host data supplied to the primitive, not a
 * product table: production code ships no resource rows and requires this
 * argument explicitly at every call.
 */
const RESOURCE_TYPES = Object.freeze({
  'fixture.table': schema(['read', 'write', 'aggregate', 'export'], { pii: 'boolean' }),
  'fixture.extension.ontology': schema(['read', 'invoke'], { domain: 'string' }),
  'fixture.extension.llm': schema(['invoke'], { provider: 'string' }),
  'fixture.extension.embedding': schema(['invoke'], { modality: ['text', 'image'] }),
  'fixture.ontology.document': schema(['read', 'propose', 'approve', 'publish'], { domain: 'string' }),
  'fixture.ontology.projection': schema(['read', 'query', 'entail', 'validate'], {
    face: ['query', 'grounding', 'reasoning'],
  }),
  'fixture.ontology.grounding': schema(['read', 'ground', 'resolve'], { vocabulary: 'string' }),
  'fixture.ontology.binding': schema(['read', 'propose', 'approve', 'publish'], { table: 'string' }),
  'fixture.ai.provider': schema(['invoke', 'read'], { capability: ['llm', 'embedding'] }),
  'fixture.virtualization.catalog': schema(['read', 'query'], {
    catalog: 'string',
    kind: 'string',
    workspace: 'string',
  }),
  'fixture.virtualization.connector': schema(['read', 'configure', 'invoke'], {
    catalog: 'string',
    kind: 'string',
  }),
});

type ResourceName = keyof typeof RESOURCE_TYPES;

const VOCABULARY: TenancyVocabulary = defineTenancyVocabulary({ resourceTypes: RESOURCE_TYPES });
const OPERATIONS: readonly string[] = VOCABULARY.operations;

const CATALOG: ResourceName = 'fixture.virtualization.catalog';
const CONNECTOR: ResourceName = 'fixture.virtualization.connector';

const VIRTUALIZATION_OPERATIONS = [
  'fixture.virtualization.catalog:read',
  'fixture.virtualization.catalog:query',
  'fixture.virtualization.connector:read',
  'fixture.virtualization.connector:configure',
  'fixture.virtualization.connector:invoke',
] as const;

/** The nine pre-existing rows, pinned exactly as they existed before issue #20. */
const BASELINE_ROWS: ReadonlyArray<readonly [string, readonly string[], Readonly<Record<string, unknown>>]> = [
  ['fixture.table', ['read', 'write', 'aggregate', 'export'], { pii: 'boolean' }],
  ['fixture.extension.ontology', ['read', 'invoke'], { domain: 'string' }],
  ['fixture.extension.llm', ['invoke'], { provider: 'string' }],
  ['fixture.extension.embedding', ['invoke'], { modality: ['text', 'image'] }],
  ['fixture.ontology.document', ['read', 'propose', 'approve', 'publish'], { domain: 'string' }],
  [
    'fixture.ontology.projection',
    ['read', 'query', 'entail', 'validate'],
    { face: ['query', 'grounding', 'reasoning'] },
  ],
  ['fixture.ontology.grounding', ['read', 'ground', 'resolve'], { vocabulary: 'string' }],
  ['fixture.ontology.binding', ['read', 'propose', 'approve', 'publish'], { table: 'string' }],
  ['fixture.ai.provider', ['invoke', 'read'], { capability: ['llm', 'embedding'] }],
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
    expect(RESOURCE_TYPES[CATALOG]).toEqual({
      operations: ['read', 'query'],
      attributes: { catalog: 'string', kind: 'string', workspace: 'string' },
    });
    expect(RESOURCE_TYPES[CONNECTOR]).toEqual({
      operations: ['read', 'configure', 'invoke'],
      attributes: { catalog: 'string', kind: 'string' },
    });
    expect(Object.isFrozen(RESOURCE_TYPES[CATALOG])).toBe(true);
    expect(Object.isFrozen(RESOURCE_TYPES[CONNECTOR])).toBe(true);
  });

  it('derives exactly the five namespaced operations for the new rows', () => {
    const derived = OPERATIONS.filter((op) => op.startsWith('fixture.virtualization.'));
    expect(derived).toEqual([...VIRTUALIZATION_OPERATIONS]);
    expect(new Set(OPERATIONS).size).toBe(OPERATIONS.length);
  });

  it('keeps the nine pre-existing rows and their derived operations identical', () => {
    for (const [type, operations, attributes] of BASELINE_ROWS) {
      expect((RESOURCE_TYPES as Record<string, unknown>)[type]).toEqual({ operations, attributes });
    }
    const baselineOperations = BASELINE_ROWS.flatMap(([type, operations]) =>
      operations.map((verb) => `${type}:${verb}`),
    );
    expect(baselineOperations).toHaveLength(25);
    expect(OPERATIONS.filter((op) => !op.startsWith('fixture.virtualization.'))).toEqual(baselineOperations);
    expect(SHARED_ATTRIBUTES).toEqual({
      classification: ['public', 'internal', 'confidential', 'restricted'],
      region: ['cn', 'eu', 'us'],
    });
  });

  it('allows a role to name the five operations and refuses every other virtualization verb', () => {
    expect(() => validateRoleOperationsWith(VOCABULARY, [...VIRTUALIZATION_OPERATIONS])).not.toThrow();
    for (const operation of VIRTUALIZATION_OPERATIONS) {
      expect(() => validateRoleOperationsWith(VOCABULARY, [operation])).not.toThrow();
    }
    const refused = [
      'fixture.virtualization.catalog:write',
      'fixture.virtualization.catalog:delete',
      'fixture.virtualization.catalog:configure',
      'fixture.virtualization.connector:query',
      'fixture.virtualization.connector:write',
      'fixture.virtualization.connector:drop',
      'fixture.virtualization.other:read',
      'fixture.virtualization.catalog',
      'fixture.virtualization.connector:read:extra',
    ];
    for (const operation of refused) {
      const error = refusalOf(() => validateRoleOperationsWith(VOCABULARY, [operation]));
      expect(error.code).toBe('E_OPERATION_UNKNOWN');
      expect(error.detail).toContain(operation);
    }
  });
});

describe('IT-351.2 — resource attribute validation for the virtualization rows', () => {
  it('accepts the declared attributes and the shared classification and region', () => {
    expect(() =>
      validateResourceAttributesWith(VOCABULARY, CATALOG, {
        catalog: 'sales',
        kind: 'federated',
        workspace: 'analytics',
        classification: 'internal',
        region: 'cn',
      }),
    ).not.toThrow();
    expect(() =>
      validateResourceAttributesWith(VOCABULARY, CONNECTOR, {
        catalog: 'sales',
        kind: 'postgres',
        classification: 'restricted',
        region: 'eu',
      }),
    ).not.toThrow();
    // No attribute at all is still a valid record, like every other type.
    expect(() => validateResourceAttributesWith(VOCABULARY, CATALOG)).not.toThrow();
    expect(() => validateResourceAttributesWith(VOCABULARY, CONNECTOR, {})).not.toThrow();
  });

  it('refuses unknown attributes and out-of-domain shared enums with the existing codes', () => {
    expect(refusalOf(() => validateResourceAttributesWith(VOCABULARY, CATALOG, { mystery: 'x' })).code).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    // `workspace` belongs to the catalog, not to the connector.
    expect(
      refusalOf(() => validateResourceAttributesWith(VOCABULARY, CONNECTOR, { workspace: 'analytics' })).code,
    ).toBe('E_ATTRIBUTE_UNKNOWN');
    expect(
      refusalOf(() => validateResourceAttributesWith(VOCABULARY, CATALOG, { classification: 'secret' })).code,
    ).toBe('E_ATTRIBUTE_ENUM');
    expect(refusalOf(() => validateResourceAttributesWith(VOCABULARY, CONNECTOR, { region: 'mars' })).code).toBe(
      'E_ATTRIBUTE_ENUM',
    );
  });

  it('accepts string-typed attributes without narrowing their values', () => {
    expect(() =>
      validateResourceAttributesWith(VOCABULARY, CATALOG, { catalog: '', kind: 'any-string', workspace: 'a/b' }),
    ).not.toThrow();
    expect(() =>
      validateResourceAttributesWith(VOCABULARY, CONNECTOR, { catalog: 'sales', kind: 'unknown-engine' }),
    ).not.toThrow();
  });
});

describe('IT-351.3 — the same closed condition language applies to both types', () => {
  /** Every one of the thirteen operators over the attributes the new rows carry. */
  function conditionOver(type: ResourceName): Condition {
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
      expect(() => validateConditionWith(VOCABULARY, conditionOver(type), type)).not.toThrow();
      expect(() => validateConditionWith(VOCABULARY, { prefix: ['resource.kind', 'post'] }, type)).not.toThrow();
      expect(() => validateConditionWith(VOCABULARY, null, type)).not.toThrow();
    }
  });

  it('enforces the same attribute, operator and nesting limits as the other rows', () => {
    expect(refusalOf(() => validateConditionWith(VOCABULARY, { exists: 'resource.workspace' }, CONNECTOR)).code).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(refusalOf(() => validateConditionWith(VOCABULARY, { exists: 'resource.mystery' }, CATALOG)).code).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(
      refusalOf(() => validateConditionWith(VOCABULARY, { contains: ['resource.catalog', 'x'] }, CATALOG)).code,
    ).toBe('E_CONDITION_INVALID');
    // Depth 9 exceeds the depth-8 budget just as it does for the other types.
    let nested: Condition = { eq: ['resource.catalog', 'sales'] };
    for (let depth = 0; depth < 9; depth += 1) nested = { not: nested };
    expect(refusalOf(() => validateConditionWith(VOCABULARY, nested, CATALOG)).code).toBe('E_CONDITION_INVALID');
    // 65 nodes exceeds the 64-node budget.
    const tooMany: Condition = {
      all: Array.from({ length: 16 }, () => ({
        any: Array.from({ length: 4 }, () => ({ eq: ['resource.catalog', 'sales'] })),
      })),
    };
    expect(refusalOf(() => validateConditionWith(VOCABULARY, tooMany, CONNECTOR)).code).toBe('E_CONDITION_INVALID');
    expect(
      refusalOf(() =>
        validateConditionWith(VOCABULARY, { eq: ['resource.catalog', 'x'] }, 'fixture.virtualization.mystery'),
      ).code,
    ).toBe('E_RESOURCE_TYPE_UNKNOWN');
  });

  it('decides access for the new operations through the same checker', () => {
    const result = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.virtualization.catalog:query',
      role: { operations: ['fixture.virtualization.catalog:query'], attributes: { duty: 'analyst' } },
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

    const denied = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.virtualization.connector:configure',
      role: { operations: ['fixture.virtualization.connector:read'], attributes: { duty: 'analyst' } },
      resource: { type: CONNECTOR, id: 'connector-1', attributes: { catalog: 'sales', kind: 'postgres' } },
      bindings: [{ selector: { type: CONNECTOR }, effect: 'allow' }],
    });
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('E_NOT_GRANTED');
  });
});
