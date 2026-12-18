/**
 * IT-322 — a host-supplied tenancy vocabulary, the closed condition language and
 * binding masks (issue #17; explicit-vocabulary migration in IT-372 / issue #24).
 *
 * The fixture vocabulary below stands for host data and is passed explicitly to
 * every validator. The primitive owns the language: rows carry verbs, the
 * namespaced operation table is derived from them, role definitions are checked
 * against that derived table, and a binding's `mask` is evaluated at check time
 * with the same closed, total, bounded condition language as its selector.
 * Masked properties are reported under `checks.masked`, never silently dropped.
 */
import { describe, it, expect } from 'vitest';
import {
  CONDITION_OPERATORS,
  ROLE_ATTRIBUTES,
  SHARED_ATTRIBUTES,
  TenancyVocabularyError,
  checkTenancyAccessWith,
  defineTenancyVocabulary,
  evaluateCondition,
  validateBindingWith,
  validateConditionWith,
  validateResourceAttributesWith,
  validateRoleOperationsWith,
  type Condition,
  type ConditionEnvironment,
  type AttributeDomain,
  type ResourceTypeSchema,
  type TenancyVocabulary,
  type TenancyBinding,
} from '../identity/TenancyVocabulary.js';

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

const NEW_ROWS: ReadonlyArray<
  [ResourceName, readonly string[], Readonly<Record<string, 'string' | readonly string[]>>]
> = [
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

describe('IT-322.1 — the standard resource-type table', () => {
  it('carries the five third-projection and AI rows with their verbs and attribute domains', () => {
    for (const [type, operations, attributes] of NEW_ROWS) {
      expect(RESOURCE_TYPES[type].operations).toEqual(operations);
      expect(RESOURCE_TYPES[type].attributes).toEqual(attributes);
    }
  });

  it('keeps the existing rows and the shared classification and region attributes untouched', () => {
    expect(RESOURCE_TYPES['fixture.table']).toEqual({
      operations: ['read', 'write', 'aggregate', 'export'],
      attributes: { pii: 'boolean' },
    });
    expect(RESOURCE_TYPES['fixture.extension.ontology']).toEqual({
      operations: ['read', 'invoke'],
      attributes: { domain: 'string' },
    });
    expect(RESOURCE_TYPES['fixture.extension.llm']).toEqual({
      operations: ['invoke'],
      attributes: { provider: 'string' },
    });
    expect(RESOURCE_TYPES['fixture.extension.embedding']).toEqual({
      operations: ['invoke'],
      attributes: { modality: ['text', 'image'] },
    });
    expect(Object.keys(RESOURCE_TYPES)).toHaveLength(11);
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
    const expected = Object.entries(RESOURCE_TYPES).flatMap(([type, schema]) =>
      schema.operations.map((verb) => `${type}:${verb}`),
    );
    expect(OPERATIONS).toEqual(expected);
    expect(new Set(OPERATIONS).size).toBe(OPERATIONS.length);
    expect(OPERATIONS).toContain('fixture.ontology.projection:query');
    expect(OPERATIONS).toContain('fixture.ai.provider:invoke');
    for (const operation of OPERATIONS) {
      expect(operation).toMatch(/^fixture\.[a-z.]+:[a-z]+$/);
    }
    expect(Object.isFrozen(RESOURCE_TYPES)).toBe(true);
    expect(Object.isFrozen(RESOURCE_TYPES['fixture.ontology.projection'].operations)).toBe(true);
    expect(Object.isFrozen(RESOURCE_TYPES['fixture.ontology.projection'].attributes)).toBe(true);
    expect(Object.isFrozen(OPERATIONS)).toBe(true);
  });
});

describe('IT-322.2 — the five rows validate their own attributes', () => {
  const sampleOf = (domain: 'string' | 'boolean' | readonly string[]): unknown => {
    if (Array.isArray(domain)) return domain[0];
    if (domain === 'boolean') return true;
    return 'sample';
  };

  it('accepts every type attribute and both shared attributes on every row', () => {
    for (const [type, schema] of Object.entries(RESOURCE_TYPES)) {
      const attributes: Record<string, unknown> = { classification: 'internal', region: 'eu' };
      for (const [attr, domain] of Object.entries(schema.attributes)) {
        attributes[attr] = sampleOf(domain);
      }
      expect(() => validateResourceAttributesWith(VOCABULARY, type, attributes)).not.toThrow();
      expect(() => validateResourceAttributesWith(VOCABULARY, type)).not.toThrow();
    }
  });

  it('refuses an unknown type as E_RESOURCE_TYPE_UNKNOWN', () => {
    expect(refusalCode(() => validateResourceAttributesWith(VOCABULARY, 'fixture.mystery', {}))).toBe(
      'E_RESOURCE_TYPE_UNKNOWN',
    );
  });

  it('refuses an unknown attribute as E_ATTRIBUTE_UNKNOWN', () => {
    expect(
      refusalCode(() => validateResourceAttributesWith(VOCABULARY, 'fixture.ontology.document', { mystery: 'x' })),
    ).toBe('E_ATTRIBUTE_UNKNOWN');
  });

  it('names the offending type, attribute or value in its refusal detail', () => {
    expect(refusalOf(() => validateResourceAttributesWith(VOCABULARY, 'fixture.mystery', {})).detail).toBe(
      'resource type fixture.mystery is not in the vocabulary',
    );
    expect(
      refusalOf(() => validateResourceAttributesWith(VOCABULARY, 'fixture.ontology.document', { mystery: 'x' })).detail,
    ).toBe('resource attribute mystery');
    expect(
      refusalOf(() => validateResourceAttributesWith(VOCABULARY, 'fixture.ontology.projection', { face: 'sql' }))
        .detail,
    ).toBe('face=sql is outside its domain');
  });

  it('refuses an out-of-domain enum as E_ATTRIBUTE_ENUM', () => {
    expect(
      refusalCode(() => validateResourceAttributesWith(VOCABULARY, 'fixture.ontology.projection', { face: 'sql' })),
    ).toBe('E_ATTRIBUTE_ENUM');
    expect(
      refusalCode(() => validateResourceAttributesWith(VOCABULARY, 'fixture.ai.provider', { capability: 'rerank' })),
    ).toBe('E_ATTRIBUTE_ENUM');
    expect(
      refusalCode(() => validateResourceAttributesWith(VOCABULARY, 'fixture.table', { classification: 'secret' })),
    ).toBe('E_ATTRIBUTE_ENUM');
  });
});

describe('IT-322.3 — role definitions validate against the derived operation table', () => {
  it('accepts the full derived table and an empty selection', () => {
    expect(() => validateRoleOperationsWith(VOCABULARY, OPERATIONS)).not.toThrow();
    expect(() => validateRoleOperationsWith(VOCABULARY, [])).not.toThrow();
  });

  it('refuses an unknown verb at role-definition time as E_OPERATION_UNKNOWN', () => {
    expect(refusalCode(() => validateRoleOperationsWith(VOCABULARY, ['fixture.ontology.projection:explode']))).toBe(
      'E_OPERATION_UNKNOWN',
    );
    expect(refusalCode(() => validateRoleOperationsWith(VOCABULARY, ['read']))).toBe('E_OPERATION_UNKNOWN');
  });

  it('names the code and detail on the refusal', () => {
    try {
      validateRoleOperationsWith(VOCABULARY, ['fixture.ontology.projection:explode']);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TenancyVocabularyError);
      const refusal = error as TenancyVocabularyError;
      expect(refusal.name).toBe('TenancyVocabularyError');
      expect(refusal.code).toBe('E_OPERATION_UNKNOWN');
      expect(refusal.detail).toContain('fixture.ontology.projection:explode');
      expect(refusal.message).toBe(`E_OPERATION_UNKNOWN: ${refusal.detail}`);
    }
  });
});

describe('IT-322.4 — the closed condition language validates refs, shapes and budgets', () => {
  const DOCUMENT: ResourceName = 'fixture.ontology.document';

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
    expect(() => validateConditionWith(VOCABULARY, condition, DOCUMENT)).not.toThrow();
    expect(() => validateConditionWith(VOCABULARY, null, DOCUMENT)).not.toThrow();
    expect(() => validateConditionWith(VOCABULARY, undefined, DOCUMENT)).not.toThrow();
    for (const type of Object.keys(RESOURCE_TYPES)) {
      expect(() => validateConditionWith(VOCABULARY, { eq: ['resource.region', 'eu'] }, type)).not.toThrow();
    }
  });

  it('refuses an unknown resource type as E_RESOURCE_TYPE_UNKNOWN', () => {
    expect(
      refusalCode(() => validateConditionWith(VOCABULARY, { eq: ['resource.region', 'eu'] }, 'fixture.mystery')),
    ).toBe('E_RESOURCE_TYPE_UNKNOWN');
  });

  it('refuses an unknown resource or role attribute as E_ATTRIBUTE_UNKNOWN', () => {
    expect(refusalCode(() => validateConditionWith(VOCABULARY, { exists: 'resource.mystery' }, DOCUMENT))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(refusalCode(() => validateConditionWith(VOCABULARY, { exists: 'role.mystery' }, DOCUMENT))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
  });

  it('refuses an unknown operator as E_CONDITION_INVALID', () => {
    expect(
      refusalCode(() => validateConditionWith(VOCABULARY, { contains: ['context.purpose', 'audit'] }, DOCUMENT)),
    ).toBe('E_CONDITION_INVALID');
  });

  it('names the malformed shape, reference, attr or bound in its refusal detail', () => {
    expect(
      refusalOf(() => validateConditionWith(VOCABULARY, { eq: ['resource.region', 'eu'] }, 'fixture.mystery')).detail,
    ).toBe('resource type fixture.mystery is not in the vocabulary');
    expect(refusalOf(() => validateConditionWith(VOCABULARY, { exists: 'resource.mystery' }, DOCUMENT)).detail).toBe(
      'resource attribute mystery',
    );
    expect(refusalOf(() => validateConditionWith(VOCABULARY, { exists: 'role.mystery' }, DOCUMENT)).detail).toBe(
      'role attribute mystery',
    );
    expect(refusalOf(() => validateConditionWith(VOCABULARY, 'x' as unknown as Condition, DOCUMENT)).detail).toBe(
      'condition must be an object',
    );
    expect(refusalOf(() => validateConditionWith(VOCABULARY, [] as unknown as Condition, DOCUMENT)).detail).toBe(
      'condition must be an object',
    );
    expect(refusalOf(() => validateConditionWith(VOCABULARY, {} as Condition, DOCUMENT)).detail).toBe(
      'condition carries exactly one operator',
    );
    expect(
      refusalOf(() =>
        validateConditionWith(VOCABULARY, { contains: ['context.purpose', 'audit'] } as Condition, DOCUMENT),
      ).detail,
    ).toBe('operator contains');
    expect(refusalOf(() => validateConditionWith(VOCABULARY, { all: [] } as Condition, DOCUMENT)).detail).toBe(
      'all takes one to sixteen conditions',
    );
    expect(refusalOf(() => validateConditionWith(VOCABULARY, { any: 'x' } as Condition, DOCUMENT)).detail).toBe(
      'any takes one to sixteen conditions',
    );
    expect(
      refusalOf(() => validateConditionWith(VOCABULARY, { eq: ['context.purpose'] } as Condition, DOCUMENT)).detail,
    ).toBe('eq takes [reference, value]');
    expect(
      refusalOf(() => validateConditionWith(VOCABULARY, { in: ['context.purpose', 'audit'] } as Condition, DOCUMENT))
        .detail,
    ).toBe('in takes a list of one to sixty-four scalars');
    expect(
      refusalOf(() => validateConditionWith(VOCABULARY, { lt: ['context.score', 'ten'] } as Condition, DOCUMENT))
        .detail,
    ).toBe('lt takes a number');
    expect(
      refusalOf(() => validateConditionWith(VOCABULARY, { prefix: ['resource.domain', 1] } as Condition, DOCUMENT))
        .detail,
    ).toBe('prefix takes a string');
    expect(refusalOf(() => validateConditionWith(VOCABULARY, { exists: 42 } as Condition, DOCUMENT)).detail).toBe(
      'reference 42 must be namespaced',
    );
    expect(
      refusalOf(() => validateConditionWith(VOCABULARY, { exists: 'subject.id' } as Condition, DOCUMENT)).detail,
    ).toBe('reference subject.id must be namespaced');
    const coercibleRef = { toString: () => 'context.x' };
    expect(
      refusalCode(() =>
        validateConditionWith(VOCABULARY, { eq: [coercibleRef, 'x'] } as unknown as Condition, DOCUMENT),
      ),
    ).toBe('E_CONDITION_INVALID');
    expect(
      refusalCode(() => validateConditionWith(VOCABULARY, { eq: ['resource.mystery', 'x'] } as Condition, DOCUMENT)),
    ).toBe('E_ATTRIBUTE_UNKNOWN');
    const budget = refusalOf(() => {
      const leaves = (count: number): Condition => ({
        all: Array.from({ length: count }, () => ({ exists: 'context.x' })),
      });
      validateConditionWith(VOCABULARY, { all: [leaves(16), leaves(16), leaves(16), leaves(12)] }, DOCUMENT);
    });
    expect(budget.detail).toBe('condition exceeds the node budget');
    const depthBudget = refusalOf(() => {
      let nested: Condition = { exists: 'context.x' };
      for (let i = 0; i < 9; i++) nested = { all: [nested] };
      validateConditionWith(VOCABULARY, nested, DOCUMENT);
    });
    expect(depthBudget.detail).toBe('condition exceeds the nesting budget');
  });

  it('accepts a single child under all and any and a full list of sixty-four', () => {
    expect(() => validateConditionWith(VOCABULARY, { all: [{ exists: 'context.x' }] }, DOCUMENT)).not.toThrow();
    expect(() => validateConditionWith(VOCABULARY, { any: [{ exists: 'context.x' }] }, DOCUMENT)).not.toThrow();
    const sixtyFour = Array.from({ length: 64 }, () => 'audit');
    expect(() => validateConditionWith(VOCABULARY, { in: ['context.purpose', sixtyFour] }, DOCUMENT)).not.toThrow();
    expect(() => validateConditionWith(VOCABULARY, { nin: ['context.purpose', sixtyFour] }, DOCUMENT)).not.toThrow();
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
      expect(refusalCode(() => validateConditionWith(VOCABULARY, condition as Condition, DOCUMENT))).toBe(
        'E_CONDITION_INVALID',
      );
    }
  });

  it('accepts exactly 64 nodes and refuses 65', () => {
    const leaves = (count: number): Condition => ({
      all: Array.from({ length: count }, () => ({ exists: 'context.x' })),
    });
    const atLimit: Condition = { all: [leaves(16), leaves(16), leaves(16), leaves(11)] };
    const overLimit: Condition = { all: [leaves(16), leaves(16), leaves(16), leaves(12)] };
    expect(() => validateConditionWith(VOCABULARY, atLimit, DOCUMENT)).not.toThrow();
    expect(refusalCode(() => validateConditionWith(VOCABULARY, overLimit, DOCUMENT))).toBe('E_CONDITION_INVALID');
  });

  it('accepts nesting of depth 8 and refuses depth 9', () => {
    const nestedNot = (depth: number): Condition => {
      let condition: Condition = { exists: 'context.x' };
      for (let i = 0; i < depth; i++) condition = { not: condition };
      return condition;
    };
    expect(() => validateConditionWith(VOCABULARY, nestedNot(8), DOCUMENT)).not.toThrow();
    expect(refusalCode(() => validateConditionWith(VOCABULARY, nestedNot(9), DOCUMENT))).toBe('E_CONDITION_INVALID');
    const nestedAll = (depth: number): Condition => {
      let condition: Condition = { exists: 'context.x' };
      for (let i = 0; i < depth; i++) condition = { all: [condition] };
      return condition;
    };
    expect(() => validateConditionWith(VOCABULARY, nestedAll(8), DOCUMENT)).not.toThrow();
    expect(refusalCode(() => validateConditionWith(VOCABULARY, nestedAll(9), DOCUMENT))).toBe('E_CONDITION_INVALID');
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
      type: 'fixture.ontology.document',
      resource: { in: ['resource.classification', ['public', 'internal']] },
    },
    effect: 'allow',
    mask: [{ property: 'urn:fixture:onto:retail#customerSsn', unless: { eq: ['context.purpose', 'audit'] } }],
    ...overrides,
  });

  const role = {
    operations: ['fixture.ontology.document:read'],
    attributes: { clearance: 'internal', duty: 'analyst' },
  };
  const resource = {
    type: 'fixture.ontology.document',
    id: 'doc-1',
    attributes: { classification: 'internal', domain: 'retail' },
  };

  it('validates the five rows and the mask shape at binding definition', () => {
    expect(() => validateBindingWith(VOCABULARY, documentBinding())).not.toThrow();
    expect(() =>
      validateBindingWith(VOCABULARY, {
        selector: { type: 'fixture.ontology.document', role: { eq: ['role.duty', 'auditor'] } },
        effect: 'deny',
      }),
    ).not.toThrow();
    expect(() =>
      validateBindingWith(VOCABULARY, {
        selector: { type: 'fixture.ai.provider' },
        effect: 'allow',
        mask: [{ property: 'secret' }],
      }),
    ).not.toThrow();
  });

  it('refuses an unknown type, operator, attribute and a nameless mask property', () => {
    expect(
      refusalCode(() => validateBindingWith(VOCABULARY, { selector: { type: 'fixture.mystery' }, effect: 'allow' })),
    ).toBe('E_RESOURCE_TYPE_UNKNOWN');
    expect(
      refusalCode(() =>
        validateBindingWith(VOCABULARY, {
          selector: { type: 'fixture.ontology.document', resource: { contains: ['resource.domain', 'x'] } },
          effect: 'allow',
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
    expect(
      refusalCode(() =>
        validateBindingWith(VOCABULARY, {
          selector: { type: 'fixture.ontology.document', resource: { exists: 'resource.mystery' } },
          effect: 'allow',
        }),
      ),
    ).toBe('E_ATTRIBUTE_UNKNOWN');
    expect(
      refusalCode(() =>
        validateBindingWith(VOCABULARY, {
          selector: { type: 'fixture.ontology.document', role: { exists: 'role.mystery' } },
          effect: 'allow',
        }),
      ),
    ).toBe('E_ATTRIBUTE_UNKNOWN');
    expect(
      refusalCode(() =>
        validateBindingWith(VOCABULARY, {
          selector: { type: 'fixture.ontology.document' },
          effect: 'allow',
          mask: [{ property: 'x', unless: { contains: ['context.purpose', 'audit'] } }],
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
    expect(
      refusalCode(() =>
        validateBindingWith(VOCABULARY, {
          selector: { type: 'fixture.ontology.document' },
          effect: 'allow',
          mask: [{ property: '' }],
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
    expect(
      refusalOf(() =>
        validateBindingWith(VOCABULARY, {
          selector: { type: 'fixture.ontology.document' },
          effect: 'allow',
          mask: [{ property: '' }],
        }),
      ).detail,
    ).toBe('mask property must be a non-empty string');
    expect(
      refusalOf(() => validateBindingWith(VOCABULARY, { selector: { type: 'fixture.mystery' }, effect: 'allow' }))
        .detail,
    ).toBe('resource type fixture.mystery is not in the vocabulary');
    expect(
      refusalCode(() =>
        validateBindingWith(VOCABULARY, {
          selector: { type: 'fixture.ontology.document' },
          effect: 'allow',
          mask: [{ property: 42 as unknown as string }],
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
  });

  it('reports masked properties under checks.masked on both sides of the condition (H7)', () => {
    const analytics = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding()],
      context: { purpose: 'analytics' },
    });
    expect(analytics).toStrictEqual({
      allowed: true,
      checks: { masked: ['urn:fixture:onto:retail#customerSsn'] },
    });
    const audit = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding()],
      context: { purpose: 'audit' },
    });
    expect(audit).toStrictEqual({ allowed: true, checks: { masked: [] } });
  });

  it('fails closed when the unless reference is missing, and evaluates each mask in order', () => {
    const masked = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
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
    const audit = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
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
    const unmasked = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding({ mask: [] })],
    });
    expect(unmasked).toStrictEqual({ allowed: true, checks: { masked: [] } });
    const noMask = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [{ selector: { type: 'fixture.ontology.document' }, effect: 'allow' }],
    });
    expect(noMask).toStrictEqual({ allowed: true, checks: { masked: [] } });
  });

  it('lets a matching deny binding win over a matching allow, but only when its conditions hold (H10)', () => {
    const allow = documentBinding();
    const deny: TenancyBinding = {
      selector: {
        type: 'fixture.ontology.document',
        resource: { in: ['resource.classification', ['public', 'internal']] },
      },
      effect: 'deny',
    };
    const denied = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [allow, deny],
      context: { purpose: 'audit' },
    });
    expect(denied).toStrictEqual({ allowed: false, code: 'E_EXPLICIT_DENY', checks: { masked: [] } });
    const conditionalDeny: TenancyBinding = {
      selector: { type: 'fixture.ontology.document', resource: { eq: ['resource.classification', 'confidential'] } },
      effect: 'deny',
    };
    const allowed = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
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
    const allowed = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [first, second],
    });
    expect(allowed).toStrictEqual({ allowed: true, checks: { masked: ['first'] } });
    const unmet = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [
        {
          selector: { type: 'fixture.ontology.document', resource: { eq: ['resource.domain', 'health'] } },
          effect: 'allow',
        },
      ],
    });
    expect(unmet).toStrictEqual({ allowed: false, code: 'E_CONDITION_UNMET', checks: { masked: [] } });
    const roleUnmet = checkTenancyAccessWith(VOCABULARY, {
      tenant: { status: 'active' },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [
        {
          selector: { type: 'fixture.ontology.document', role: { eq: ['role.duty', 'auditor'] } },
          effect: 'allow',
        },
      ],
    });
    expect(roleUnmet).toStrictEqual({ allowed: false, code: 'E_CONDITION_UNMET', checks: { masked: [] } });
  });

  it('refuses with E_NOT_GRANTED when there is no role, resource, operation or binding', () => {
    const base = {
      tenant: { status: 'active' as const },
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings: [documentBinding()],
    };
    expect(checkTenancyAccessWith(VOCABULARY, { ...base, role: null })).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccessWith(VOCABULARY, { ...base, resource: null })).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(
      checkTenancyAccessWith(VOCABULARY, { ...base, operation: 'fixture.ontology.document:publish' }),
    ).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccessWith(VOCABULARY, { ...base, bindings: [] })).toStrictEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(
      checkTenancyAccessWith(VOCABULARY, {
        ...base,
        bindings: [{ selector: { type: 'fixture.table' }, effect: 'allow' }],
      }),
    ).toStrictEqual({ allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } });
  });

  it('reads tenant state at check time: suspended refuses, restoring returns to the condition (H11)', () => {
    const tenant = { status: 'active' as 'active' | 'suspended' };
    const bindings: TenancyBinding[] = [
      {
        selector: { type: 'fixture.ontology.document', resource: { eq: ['resource.domain', 'health'] } },
        effect: 'allow',
      },
    ];
    const input = {
      tenant,
      operation: 'fixture.ontology.document:read',
      role,
      resource,
      bindings,
    };
    expect(checkTenancyAccessWith(VOCABULARY, input)).toStrictEqual({
      allowed: false,
      code: 'E_CONDITION_UNMET',
      checks: { masked: [] },
    });
    tenant.status = 'suspended';
    expect(checkTenancyAccessWith(VOCABULARY, input)).toStrictEqual({
      allowed: false,
      code: 'E_TENANT_SUSPENDED',
      checks: { masked: [] },
    });
    tenant.status = 'active';
    expect(checkTenancyAccessWith(VOCABULARY, input)).toStrictEqual({
      allowed: false,
      code: 'E_CONDITION_UNMET',
      checks: { masked: [] },
    });
  });
});
