/**
 * IT-322 — the standard resource-type table, the closed condition language and
 * binding masks (issue #17).
 *
 * NovaDB's third projection (ontology) and unified AI extension add five rows
 * to the standard resource-type table and one optional `mask[]` field to a
 * binding. The table lives here as the one definition every tenant shares; the
 * rows carry verbs, the namespaced operation table is derived from them, a role
 * definition is validated against that derived table, and a binding's `mask`
 * is evaluated at check time with the same closed, total, bounded condition
 * language as its selector. Masked properties are reported under
 * `checks.masked`, never silently dropped.
 */
import { describe, it, expect } from 'vitest';
import {
  CONDITION_OPERATORS,
  ROLE_ATTRIBUTES,
  SHARED_ATTRIBUTES,
  STANDARD_OPERATIONS,
  STANDARD_RESOURCE_TYPES,
  TenancyVocabularyError,
  checkTenancyAccess,
  evaluateCondition,
  validateBinding,
  validateCondition,
  validateResourceAttributes,
  validateRoleOperations,
  type Condition,
  type ConditionEnvironment,
  type StandardResourceType,
  type TenancyBinding,
} from '../identity/StandardTenancy.js';

/** Run a refusal and return its named code, asserting it is the vocabulary error. */
function refusalCode(fn: () => void): string {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TenancyVocabularyError);
  return (caught as TenancyVocabularyError).code;
}

/** Run a refusal and return the named code without hiding the error class. */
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

const NEW_ROWS: ReadonlyArray<
  [StandardResourceType, readonly string[], Readonly<Record<string, 'string' | readonly string[]>>]
> = [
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

describe('IT-322.1 — the standard resource-type table', () => {
  it('carries the five third-projection and AI rows with their verbs and attribute domains', () => {
    for (const [type, operations, attributes] of NEW_ROWS) {
      expect(STANDARD_RESOURCE_TYPES[type].operations).toEqual(operations);
      expect(STANDARD_RESOURCE_TYPES[type].attributes).toEqual(attributes);
    }
  });

  it('keeps the existing rows and the shared classification and region attributes untouched', () => {
    expect(STANDARD_RESOURCE_TYPES['novadb.table']).toEqual({
      operations: ['read', 'write', 'aggregate', 'export'],
      attributes: { pii: 'boolean' },
    });
    expect(STANDARD_RESOURCE_TYPES['novadb.extension.ontology']).toEqual({
      operations: ['read', 'invoke'],
      attributes: { domain: 'string' },
    });
    expect(STANDARD_RESOURCE_TYPES['novadb.extension.llm']).toEqual({
      operations: ['invoke'],
      attributes: { provider: 'string' },
    });
    expect(STANDARD_RESOURCE_TYPES['novadb.extension.embedding']).toEqual({
      operations: ['invoke'],
      attributes: { modality: ['text', 'image'] },
    });
    expect(Object.keys(STANDARD_RESOURCE_TYPES)).toHaveLength(11);
    expect(SHARED_ATTRIBUTES).toEqual({
      classification: ['public', 'internal', 'confidential', 'restricted'],
      region: ['cn', 'eu', 'us'],
    });
    expect(ROLE_ATTRIBUTES).toEqual({
      clearance: ['public', 'internal', 'confidential', 'restricted'],
      region: ['cn', 'eu', 'us'],
      duty: 'string',
    });
  });

  it('derives namespaced operations from the table with no duplicates', () => {
    const expected = Object.entries(STANDARD_RESOURCE_TYPES).flatMap(([type, schema]) =>
      schema.operations.map((verb) => `${type}:${verb}`),
    );
    expect(STANDARD_OPERATIONS).toEqual(expected);
    expect(new Set(STANDARD_OPERATIONS).size).toBe(STANDARD_OPERATIONS.length);
    expect(STANDARD_OPERATIONS).toContain('novadb.ontology.projection:query');
    expect(STANDARD_OPERATIONS).toContain('novadb.ai.provider:invoke');
    for (const operation of STANDARD_OPERATIONS) {
      expect(operation).toMatch(/^novadb\.[a-z.]+:[a-z]+$/);
    }
    expect(Object.isFrozen(STANDARD_RESOURCE_TYPES)).toBe(true);
    expect(Object.isFrozen(STANDARD_RESOURCE_TYPES['novadb.ontology.projection'].operations)).toBe(true);
    expect(Object.isFrozen(STANDARD_RESOURCE_TYPES['novadb.ontology.projection'].attributes)).toBe(true);
    expect(Object.isFrozen(STANDARD_OPERATIONS)).toBe(true);
  });
});

describe('IT-322.2 — the five rows validate their own attributes', () => {
  const sampleOf = (domain: 'string' | 'boolean' | readonly string[]): unknown => {
    if (Array.isArray(domain)) return domain[0];
    if (domain === 'boolean') return true;
    return 'sample';
  };

  it('accepts every type attribute and both shared attributes on every row', () => {
    for (const [type, schema] of Object.entries(STANDARD_RESOURCE_TYPES)) {
      const attributes: Record<string, unknown> = { classification: 'internal', region: 'eu' };
      for (const [attr, domain] of Object.entries(schema.attributes)) {
        attributes[attr] = sampleOf(domain);
      }
      expect(() => validateResourceAttributes(type, attributes)).not.toThrow();
      expect(() => validateResourceAttributes(type)).not.toThrow();
    }
  });

  it('refuses an unknown type as E_RESOURCE_TYPE_UNKNOWN', () => {
    expect(refusalCode(() => validateResourceAttributes('novadb.mystery', {}))).toBe('E_RESOURCE_TYPE_UNKNOWN');
  });

  it('refuses an unknown attribute as E_ATTRIBUTE_UNKNOWN', () => {
    expect(refusalCode(() => validateResourceAttributes('novadb.ontology.document', { mystery: 'x' }))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
  });

  it('names the offending type, attribute or value in its refusal detail', () => {
    expect(refusalOf(() => validateResourceAttributes('novadb.mystery', {})).detail).toBe(
      'resource type novadb.mystery is not in the standard table',
    );
    expect(refusalOf(() => validateResourceAttributes('novadb.ontology.document', { mystery: 'x' })).detail).toBe(
      'resource attribute mystery',
    );
    expect(refusalOf(() => validateResourceAttributes('novadb.ontology.projection', { face: 'sql' })).detail).toBe(
      'face=sql is outside its domain',
    );
  });

  it('refuses an out-of-domain enum as E_ATTRIBUTE_ENUM', () => {
    expect(refusalCode(() => validateResourceAttributes('novadb.ontology.projection', { face: 'sql' }))).toBe(
      'E_ATTRIBUTE_ENUM',
    );
    expect(refusalCode(() => validateResourceAttributes('novadb.ai.provider', { capability: 'rerank' }))).toBe(
      'E_ATTRIBUTE_ENUM',
    );
    expect(refusalCode(() => validateResourceAttributes('novadb.table', { classification: 'secret' }))).toBe(
      'E_ATTRIBUTE_ENUM',
    );
  });
});

describe('IT-322.3 — role definitions validate against the derived operation table', () => {
  it('accepts the full derived table and an empty selection', () => {
    expect(() => validateRoleOperations(STANDARD_OPERATIONS)).not.toThrow();
    expect(() => validateRoleOperations([])).not.toThrow();
  });

  it('refuses an unknown verb at role-definition time as E_OPERATION_UNKNOWN', () => {
    expect(refusalCode(() => validateRoleOperations(['novadb.ontology.projection:explode']))).toBe(
      'E_OPERATION_UNKNOWN',
    );
    expect(refusalCode(() => validateRoleOperations(['read']))).toBe('E_OPERATION_UNKNOWN');
  });

  it('names the code and detail on the refusal', () => {
    try {
      validateRoleOperations(['novadb.ontology.projection:explode']);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TenancyVocabularyError);
      const refusal = error as TenancyVocabularyError;
      expect(refusal.name).toBe('TenancyVocabularyError');
      expect(refusal.code).toBe('E_OPERATION_UNKNOWN');
      expect(refusal.detail).toContain('novadb.ontology.projection:explode');
      expect(refusal.message).toBe(`E_OPERATION_UNKNOWN: ${refusal.detail}`);
    }
  });
});

describe('IT-322.4 — the closed condition language validates refs, shapes and budgets', () => {
  const DOCUMENT: StandardResourceType = 'novadb.ontology.document';

  it('accepts every operator over role, resource and context references', () => {
    const condition: Condition = {
      all: [
        { eq: ['resource.classification', 'internal'] },
        { ne: ['role.duty', 'intern'] },
        { in: ['role.clearance', ['internal', 'confidential']] },
        { nin: ['context.region', ['cn']] },
        { exists: 'context.purpose' },
        { prefix: ['resource.domain', 'retail'] },
        { lt: ['context.score', 10] },
        { lte: ['context.score', 10] },
        { gt: ['context.score', 1] },
        { gte: ['context.score', 1] },
        {
          any: [{ eq: ['context.purpose', 'audit'] }, { not: { eq: ['context.purpose', 'analytics'] } }],
        },
      ],
    };
    expect(CONDITION_OPERATORS).toHaveLength(13);
    expect(() => validateCondition(condition, DOCUMENT)).not.toThrow();
    expect(() => validateCondition(null, DOCUMENT)).not.toThrow();
    expect(() => validateCondition(undefined, DOCUMENT)).not.toThrow();
    for (const type of Object.keys(STANDARD_RESOURCE_TYPES)) {
      expect(() => validateCondition({ eq: ['resource.region', 'eu'] }, type)).not.toThrow();
    }
  });

  it('refuses an unknown resource type as E_RESOURCE_TYPE_UNKNOWN', () => {
    expect(refusalCode(() => validateCondition({ eq: ['resource.region', 'eu'] }, 'novadb.mystery'))).toBe(
      'E_RESOURCE_TYPE_UNKNOWN',
    );
  });

  it('refuses an unknown resource or role attribute as E_ATTRIBUTE_UNKNOWN', () => {
    expect(refusalCode(() => validateCondition({ exists: 'resource.mystery' }, DOCUMENT))).toBe('E_ATTRIBUTE_UNKNOWN');
    expect(refusalCode(() => validateCondition({ exists: 'role.mystery' }, DOCUMENT))).toBe('E_ATTRIBUTE_UNKNOWN');
  });

  it('refuses an unknown operator as E_CONDITION_INVALID', () => {
    expect(refusalCode(() => validateCondition({ contains: ['context.purpose', 'audit'] }, DOCUMENT))).toBe(
      'E_CONDITION_INVALID',
    );
  });

  it('names the malformed shape, reference, attr or bound in its refusal detail', () => {
    expect(refusalOf(() => validateCondition({ eq: ['resource.region', 'eu'] }, 'novadb.mystery')).detail).toBe(
      'resource type novadb.mystery is not in the standard table',
    );
    expect(refusalOf(() => validateCondition({ exists: 'resource.mystery' }, DOCUMENT)).detail).toBe(
      'resource attribute mystery',
    );
    expect(refusalOf(() => validateCondition({ exists: 'role.mystery' }, DOCUMENT)).detail).toBe(
      'role attribute mystery',
    );
    expect(refusalOf(() => validateCondition('x' as unknown as Condition, DOCUMENT)).detail).toBe(
      'condition must be an object',
    );
    expect(refusalOf(() => validateCondition([] as unknown as Condition, DOCUMENT)).detail).toBe(
      'condition must be an object',
    );
    expect(refusalOf(() => validateCondition({} as Condition, DOCUMENT)).detail).toBe(
      'condition carries exactly one operator',
    );
    expect(
      refusalOf(() => validateCondition({ contains: ['context.purpose', 'audit'] } as Condition, DOCUMENT)).detail,
    ).toBe('operator contains');
    expect(refusalOf(() => validateCondition({ all: [] } as Condition, DOCUMENT)).detail).toBe(
      'all takes one to sixteen conditions',
    );
    expect(refusalOf(() => validateCondition({ any: 'x' } as Condition, DOCUMENT)).detail).toBe(
      'any takes one to sixteen conditions',
    );
    expect(refusalOf(() => validateCondition({ eq: ['context.purpose'] } as Condition, DOCUMENT)).detail).toBe(
      'eq takes [reference, value]',
    );
    expect(refusalOf(() => validateCondition({ in: ['context.purpose', 'audit'] } as Condition, DOCUMENT)).detail).toBe(
      'in takes a list of one to sixty-four scalars',
    );
    expect(refusalOf(() => validateCondition({ lt: ['context.score', 'ten'] } as Condition, DOCUMENT)).detail).toBe(
      'lt takes a number',
    );
    expect(refusalOf(() => validateCondition({ prefix: ['resource.domain', 1] } as Condition, DOCUMENT)).detail).toBe(
      'prefix takes a string',
    );
    expect(refusalOf(() => validateCondition({ exists: 42 } as Condition, DOCUMENT)).detail).toBe(
      'reference 42 must be namespaced',
    );
    expect(refusalOf(() => validateCondition({ exists: 'subject.id' } as Condition, DOCUMENT)).detail).toBe(
      'reference subject.id must be namespaced',
    );
    const coercibleRef = { toString: () => 'context.x' };
    expect(refusalCode(() => validateCondition({ eq: [coercibleRef, 'x'] } as unknown as Condition, DOCUMENT))).toBe(
      'E_CONDITION_INVALID',
    );
    expect(refusalCode(() => validateCondition({ eq: ['resource.mystery', 'x'] } as Condition, DOCUMENT))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    const budget = refusalOf(() => {
      const leaves = (count: number): Condition => ({
        all: Array.from({ length: count }, () => ({ exists: 'context.x' })),
      });
      validateCondition({ all: [leaves(16), leaves(16), leaves(16), leaves(12)] }, DOCUMENT);
    });
    expect(budget.detail).toBe('condition exceeds the node budget');
    const depthBudget = refusalOf(() => {
      let nested: Condition = { exists: 'context.x' };
      for (let i = 0; i < 9; i++) nested = { all: [nested] };
      validateCondition(nested, DOCUMENT);
    });
    expect(depthBudget.detail).toBe('condition exceeds the nesting budget');
  });

  it('accepts a single child under all and any and a full list of sixty-four', () => {
    expect(() => validateCondition({ all: [{ exists: 'context.x' }] }, DOCUMENT)).not.toThrow();
    expect(() => validateCondition({ any: [{ exists: 'context.x' }] }, DOCUMENT)).not.toThrow();
    const sixtyFour = Array.from({ length: 64 }, () => 'audit');
    expect(() => validateCondition({ in: ['context.purpose', sixtyFour] }, DOCUMENT)).not.toThrow();
    expect(() => validateCondition({ nin: ['context.purpose', sixtyFour] }, DOCUMENT)).not.toThrow();
  });

  it('refuses malformed shapes and bad references as E_CONDITION_INVALID', () => {
    const bad: unknown[] = [
      'not-an-object',
      ['eq', 'resource.classification', 'internal'],
      {},
      { eq: ['context.a', 1], ne: ['context.b', 2] },
      { all: 'context.x' },
      { all: [] },
      { all: Array.from({ length: 17 }, () => ({ exists: 'context.x' })) },
      { any: 'context.x' },
      { any: [] },
      { any: Array.from({ length: 17 }, () => ({ exists: 'context.x' })) },
      { not: 'context.x' },
      { exists: 42 },
      { exists: 'subject.id' },
      { eq: ['context.purpose'] },
      { eq: 'context.purpose' },
      { in: ['context.purpose', 'audit'] },
      { in: ['context.purpose', []] },
      { in: ['context.purpose', Array.from({ length: 65 }, () => 'audit')] },
      { nin: ['context.purpose', 'audit'] },
      { nin: ['context.purpose', []] },
      { nin: ['context.purpose', Array.from({ length: 65 }, () => 'audit')] },
      { lt: ['context.score', 'ten'] },
      { lte: ['context.score', 'ten'] },
      { gt: ['context.score', 'ten'] },
      { gte: ['context.score', 'ten'] },
      { prefix: ['resource.domain', 1] },
    ];
    for (const condition of bad) {
      expect(refusalCode(() => validateCondition(condition as Condition, DOCUMENT))).toBe('E_CONDITION_INVALID');
    }
  });

  it('accepts exactly 64 nodes and refuses 65', () => {
    const leaves = (count: number): Condition => ({
      all: Array.from({ length: count }, () => ({ exists: 'context.x' })),
    });
    const atLimit: Condition = { all: [leaves(16), leaves(16), leaves(16), leaves(11)] };
    const overLimit: Condition = { all: [leaves(16), leaves(16), leaves(16), leaves(12)] };
    expect(() => validateCondition(atLimit, DOCUMENT)).not.toThrow();
    expect(refusalCode(() => validateCondition(overLimit, DOCUMENT))).toBe('E_CONDITION_INVALID');
  });

  it('accepts nesting of depth 8 and refuses depth 9', () => {
    const nestedNot = (depth: number): Condition => {
      let condition: Condition = { exists: 'context.x' };
      for (let i = 0; i < depth; i++) condition = { not: condition };
      return condition;
    };
    expect(() => validateCondition(nestedNot(8), DOCUMENT)).not.toThrow();
    expect(refusalCode(() => validateCondition(nestedNot(9), DOCUMENT))).toBe('E_CONDITION_INVALID');
    const nestedAll = (depth: number): Condition => {
      let condition: Condition = { exists: 'context.x' };
      for (let i = 0; i < depth; i++) condition = { all: [condition] };
      return condition;
    };
    expect(() => validateCondition(nestedAll(8), DOCUMENT)).not.toThrow();
    expect(refusalCode(() => validateCondition(nestedAll(9), DOCUMENT))).toBe('E_CONDITION_INVALID');
  });
});

describe('IT-322.5 — the condition evaluator is closed and total', () => {
  const env: ConditionEnvironment = {
    role: { clearance: 'confidential', duty: 'auditor' },
    resource: { classification: 'internal', domain: 'retail', pii: true, region: 'eu' },
    context: { purpose: 'audit', score: 5, expected: 'internal' },
  };

  it('treats an absent condition as satisfied', () => {
    expect(evaluateCondition(null, env)).toBe(true);
    expect(evaluateCondition(undefined, env)).toBe(true);
  });

  it('evaluates equality, membership, prefix and existence references', () => {
    expect(evaluateCondition({ eq: ['resource.classification', 'internal'] }, env)).toBe(true);
    expect(evaluateCondition({ eq: ['resource.classification', 'public'] }, env)).toBe(false);
    expect(evaluateCondition({ eq: ['resource.classification', 'context.expected'] }, env)).toBe(true);
    expect(evaluateCondition({ eq: ['context.score', 5] }, env)).toBe(true);
    expect(evaluateCondition({ ne: ['context.purpose', 'analytics'] }, env)).toBe(true);
    expect(evaluateCondition({ ne: ['context.purpose', 'audit'] }, env)).toBe(false);
    expect(evaluateCondition({ ne: ['context.missing', 'audit'] }, env)).toBe(false);
    expect(evaluateCondition({ in: ['role.clearance', ['internal', 'confidential']] }, env)).toBe(true);
    expect(evaluateCondition({ in: ['role.clearance', ['public']] }, env)).toBe(false);
    expect(evaluateCondition({ in: ['context.missing', ['audit']] }, env)).toBe(false);
    expect(evaluateCondition({ nin: ['context.purpose', ['cn']] }, env)).toBe(true);
    expect(evaluateCondition({ nin: ['context.purpose', ['audit']] }, env)).toBe(false);
    expect(evaluateCondition({ nin: ['context.missing', ['audit']] }, env)).toBe(false);
    expect(evaluateCondition({ prefix: ['resource.domain', 'ret'] }, env)).toBe(true);
    expect(evaluateCondition({ prefix: ['resource.domain', 'who'] }, env)).toBe(false);
    expect(evaluateCondition({ prefix: ['resource.pii', true] }, env)).toBe(false);
    expect(evaluateCondition({ exists: 'context.purpose' }, env)).toBe(true);
    expect(evaluateCondition({ exists: 'context.missing' }, env)).toBe(false);
  });

  it('evaluates the four numeric comparisons and refuses non-numeric operands', () => {
    expect(evaluateCondition({ lt: ['context.score', 10] }, env)).toBe(true);
    expect(evaluateCondition({ lt: ['context.score', 5] }, env)).toBe(false);
    expect(evaluateCondition({ lte: ['context.score', 5] }, env)).toBe(true);
    expect(evaluateCondition({ lte: ['context.score', 4] }, env)).toBe(false);
    expect(evaluateCondition({ gt: ['context.score', 1] }, env)).toBe(true);
    expect(evaluateCondition({ gt: ['context.score', 5] }, env)).toBe(false);
    expect(evaluateCondition({ gte: ['context.score', 5] }, env)).toBe(true);
    expect(evaluateCondition({ gte: ['context.score', 6] }, env)).toBe(false);
    expect(evaluateCondition({ lt: ['context.missing', 10] }, env)).toBe(false);
    expect(evaluateCondition({ lt: ['context.score', 'ten'] }, env)).toBe(false);
  });

  it('evaluates all, any, not and a missing bag or unknown operator to false', () => {
    expect(evaluateCondition({ all: [{ exists: 'context.purpose' }, { eq: ['context.score', 5] }] }, env)).toBe(true);
    expect(evaluateCondition({ all: [{ exists: 'context.purpose' }, { eq: ['context.score', 4] }] }, env)).toBe(false);
    expect(evaluateCondition({ any: [{ eq: ['context.score', 4] }, { eq: ['context.score', 5] }] }, env)).toBe(true);
    expect(evaluateCondition({ any: [{ eq: ['context.score', 4] }, { eq: ['context.score', 6] }] }, env)).toBe(false);
    expect(evaluateCondition({ not: { eq: ['context.score', 4] } }, env)).toBe(true);
    expect(evaluateCondition({ not: { eq: ['context.score', 5] } }, env)).toBe(false);
    expect(evaluateCondition({ eq: ['role.duty', 'auditor'] }, {})).toBe(false);
    expect(evaluateCondition({ eq: ['context.purpose', 'audit'] }, {})).toBe(false);
    expect(evaluateCondition({ contains: ['context.purpose', 'audit'] }, env)).toBe(false);
    expect(evaluateCondition({}, env)).toBe(false);
  });

  it('never coerces a non-string operand into a reference or a non-number into a comparison', () => {
    const coercible = { toString: () => 'context.expected' };
    expect(evaluateCondition({ eq: ['resource.classification', coercible] }, env)).toBe(false);
    expect(evaluateCondition({ in: ['context.missing', [undefined]] }, env)).toBe(false);
    expect(evaluateCondition({ lt: ['context.purpose', 'z'] }, env)).toBe(false);
    expect(evaluateCondition({ gt: ['context.score', '0'] }, env)).toBe(false);
    expect(evaluateCondition({ gt: ['resource.pii', 0] }, env)).toBe(false);
    expect(evaluateCondition({ lte: ['resource.pii', 1] }, env)).toBe(false);
    expect(evaluateCondition({ gte: ['context.purpose', 'a'] }, env)).toBe(false);
  });
});

describe('IT-322.6 — bindings carry an optional mask evaluated at check time', () => {
  const documentBinding = (overrides: Partial<TenancyBinding> = {}): TenancyBinding => ({
    selector: {
      type: 'novadb.ontology.document',
      resource: { in: ['resource.classification', ['public', 'internal']] },
    },
    effect: 'allow',
    mask: [{ property: 'urn:novadb:onto:retail#customerSsn', unless: { eq: ['context.purpose', 'audit'] } }],
    ...overrides,
  });

  const role = {
    operations: ['novadb.ontology.document:read'],
    attributes: { clearance: 'internal', duty: 'analyst' },
  };
  const resource = {
    type: 'novadb.ontology.document',
    id: 'doc-1',
    attributes: { classification: 'internal', domain: 'retail' },
  };

  it('validates the five rows and the mask shape at binding definition', () => {
    expect(() => validateBinding(documentBinding())).not.toThrow();
    expect(() =>
      validateBinding({
        selector: { type: 'novadb.ontology.document', role: { eq: ['role.duty', 'auditor'] } },
        effect: 'deny',
      }),
    ).not.toThrow();
    expect(() =>
      validateBinding({
        selector: { type: 'novadb.ai.provider' },
        effect: 'allow',
        mask: [{ property: 'secret' }],
      }),
    ).not.toThrow();
  });

  it('refuses an unknown type, operator, attribute and a nameless mask property', () => {
    expect(refusalCode(() => validateBinding({ selector: { type: 'novadb.mystery' }, effect: 'allow' }))).toBe(
      'E_RESOURCE_TYPE_UNKNOWN',
    );
    expect(
      refusalCode(() =>
        validateBinding({
          selector: { type: 'novadb.ontology.document', resource: { contains: ['resource.domain', 'x'] } },
          effect: 'allow',
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
    expect(
      refusalCode(() =>
        validateBinding({
          selector: { type: 'novadb.ontology.document', resource: { exists: 'resource.mystery' } },
          effect: 'allow',
        }),
      ),
    ).toBe('E_ATTRIBUTE_UNKNOWN');
    expect(
      refusalCode(() =>
        validateBinding({
          selector: { type: 'novadb.ontology.document', role: { exists: 'role.mystery' } },
          effect: 'allow',
        }),
      ),
    ).toBe('E_ATTRIBUTE_UNKNOWN');
    expect(
      refusalCode(() =>
        validateBinding({
          selector: { type: 'novadb.ontology.document' },
          effect: 'allow',
          mask: [{ property: 'x', unless: { contains: ['context.purpose', 'audit'] } }],
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
    expect(
      refusalCode(() =>
        validateBinding({
          selector: { type: 'novadb.ontology.document' },
          effect: 'allow',
          mask: [{ property: '' }],
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
    expect(
      refusalOf(() =>
        validateBinding({
          selector: { type: 'novadb.ontology.document' },
          effect: 'allow',
          mask: [{ property: '' }],
        }),
      ).detail,
    ).toBe('mask property must be a non-empty string');
    expect(refusalOf(() => validateBinding({ selector: { type: 'novadb.mystery' }, effect: 'allow' })).detail).toBe(
      'resource type novadb.mystery is not in the standard table',
    );
    expect(
      refusalCode(() =>
        validateBinding({
          selector: { type: 'novadb.ontology.document' },
          effect: 'allow',
          mask: [{ property: 42 as unknown as string }],
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
  });

  it('reports masked properties under checks.masked on both sides of the condition (H7)', () => {
    const analytics = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding()],
      context: { purpose: 'analytics' },
    });
    expect(analytics).toStrictEqual({
      allowed: true,
      checks: { masked: ['urn:novadb:onto:retail#customerSsn'] },
    });
    const audit = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding()],
      context: { purpose: 'audit' },
    });
    expect(audit).toStrictEqual({ allowed: true, checks: { masked: [] } });
  });

  it('fails closed when the unless reference is missing, and evaluates each mask in order', () => {
    const masked = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [
        documentBinding({
          mask: [
            { property: 'a', unless: { eq: ['context.purpose', 'audit'] } },
            { property: 'b', unless: { eq: ['context.purpose', 'analytics'] } },
            { property: 'c' },
          ],
        }),
      ],
      context: {},
    });
    expect(masked).toStrictEqual({ allowed: true, checks: { masked: ['a', 'b'] } });
    const audit = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [
        documentBinding({
          mask: [
            { property: 'a', unless: { eq: ['context.purpose', 'audit'] } },
            { property: 'b', unless: { eq: ['context.purpose', 'analytics'] } },
            { property: 'c' },
          ],
        }),
      ],
      context: { purpose: 'audit' },
    });
    expect(audit).toStrictEqual({ allowed: true, checks: { masked: ['b'] } });
    const unmasked = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding({ mask: [] })],
    });
    expect(unmasked).toStrictEqual({ allowed: true, checks: { masked: [] } });
    const noMask = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [{ selector: { type: 'novadb.ontology.document' }, effect: 'allow' }],
    });
    expect(noMask).toStrictEqual({ allowed: true, checks: { masked: [] } });
  });

  it('lets a matching deny binding win over a matching allow, but only when its conditions hold (H10)', () => {
    const allow = documentBinding();
    const deny: TenancyBinding = {
      selector: {
        type: 'novadb.ontology.document',
        resource: { in: ['resource.classification', ['public', 'internal']] },
      },
      effect: 'deny',
    };
    const denied = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [allow, deny],
      context: { purpose: 'audit' },
    });
    expect(denied).toStrictEqual({ allowed: false, code: 'E_EXPLICIT_DENY', checks: { masked: [] } });
    const conditionalDeny: TenancyBinding = {
      selector: { type: 'novadb.ontology.document', resource: { eq: ['resource.classification', 'confidential'] } },
      effect: 'deny',
    };
    const allowed = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [allow, conditionalDeny],
      context: { purpose: 'audit' },
    });
    expect(allowed).toStrictEqual({ allowed: true, checks: { masked: [] } });
  });

  it('keeps the first matching allow and names an unmet condition', () => {
    const first = documentBinding({ mask: [{ property: 'first', unless: { eq: ['context.purpose', 'audit'] } }] });
    const second = documentBinding({ mask: [{ property: 'second', unless: { eq: ['context.purpose', 'audit'] } }] });
    const allowed = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [first, second],
    });
    expect(allowed).toStrictEqual({ allowed: true, checks: { masked: ['first'] } });
    const unmet = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [
        {
          selector: { type: 'novadb.ontology.document', resource: { eq: ['resource.domain', 'health'] } },
          effect: 'allow',
        },
      ],
    });
    expect(unmet).toStrictEqual({ allowed: false, code: 'E_CONDITION_UNMET', checks: { masked: [] } });
    const roleUnmet = checkTenancyAccess({
      tenant: { status: 'active' },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [
        {
          selector: { type: 'novadb.ontology.document', role: { eq: ['role.duty', 'auditor'] } },
          effect: 'allow',
        },
      ],
    });
    expect(roleUnmet).toStrictEqual({ allowed: false, code: 'E_CONDITION_UNMET', checks: { masked: [] } });
  });

  it('refuses with E_NOT_GRANTED when there is no role, resource, operation or binding', () => {
    const base = {
      tenant: { status: 'active' as const },
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding()],
    };
    expect(checkTenancyAccess({ ...base, role: null })).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccess({ ...base, resource: null })).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccess({ ...base, operation: 'novadb.ontology.document:publish' })).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccess({ ...base, bindings: [] })).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(
      checkTenancyAccess({
        ...base,
        bindings: [{ selector: { type: 'novadb.table' }, effect: 'allow' }],
      }),
    ).toStrictEqual({ allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } });
  });

  it('reads tenant state at check time: suspended refuses, restoring returns to the condition (H11)', () => {
    const tenant = { status: 'active' as 'active' | 'suspended' };
    const bindings: TenancyBinding[] = [
      {
        selector: { type: 'novadb.ontology.document', resource: { eq: ['resource.domain', 'health'] } },
        effect: 'allow',
      },
    ];
    const input = {
      tenant,
      operation: 'novadb.ontology.document:read',
      role,
      resource,
      bindings,
    };
    expect(checkTenancyAccess(input)).toStrictEqual({
      allowed: false,
      code: 'E_CONDITION_UNMET',
      checks: { masked: [] },
    });
    tenant.status = 'suspended';
    expect(checkTenancyAccess(input)).toStrictEqual({
      allowed: false,
      code: 'E_TENANT_SUSPENDED',
      checks: { masked: [] },
    });
    tenant.status = 'active';
    expect(checkTenancyAccess(input)).toStrictEqual({
      allowed: false,
      code: 'E_CONDITION_UNMET',
      checks: { masked: [] },
    });
  });
});
