/**
 * IT-357 — the host-supplied tenancy vocabulary and the neutral manifest block
 * (issue #23).
 *
 * The primitive contains no host-named resource literal: a host defines its table
 * with `defineTenancyVocabulary`, passes it to the same validation and access
 * functions, and gets the same condition language, binding masks, refusals and
 * check results. The legacy standard table remains a compatibility view of one
 * host's rows and stays byte-identical for existing callers. Package manifests
 * carry the neutral `stack` block with `novadb` accepted as an alias.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CONDITION_OPERATORS,
  SHARED_ATTRIBUTES,
  STANDARD_OPERATIONS,
  STANDARD_RESOURCE_TYPES,
  STANDARD_VOCABULARY,
  TenancyVocabularyError,
  checkTenancyAccess,
  defineTenancyVocabulary,
  evaluateCondition,
  validateBinding,
  validateCondition,
  validateResourceAttributes,
  validateRoleOperations,
  type ResourceTypeSchema,
  type TenancyBinding,
  type TenancyVocabulary,
  type TenancyVocabularyErrorCode,
} from '../identity/StandardTenancy.js';

const ACME_INPUT = {
  resourceTypes: {
    'acme.ledger.entry': {
      operations: ['read', 'post'],
      attributes: { account: 'string', currency: ['USD', 'EUR'], sealed: 'boolean' },
    },
    'acme.ledger.book': {
      operations: ['read'],
      attributes: { owner: 'string' },
    },
  },
} as const;

const ACME: TenancyVocabulary = defineTenancyVocabulary(ACME_INPUT);

function refusal(fn: () => void): TenancyVocabularyError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TenancyVocabularyError);
  return caught as TenancyVocabularyError;
}

function code(fn: () => void): TenancyVocabularyErrorCode {
  return refusal(fn).code;
}

describe('IT-357.1 — defineTenancyVocabulary builds and freezes a host table', () => {
  it('derives namespaced operations from the host rows', () => {
    expect(ACME.operations).toEqual(['acme.ledger.entry:read', 'acme.ledger.entry:post', 'acme.ledger.book:read']);
    expect(Object.isFrozen(ACME)).toBe(true);
    expect(Object.isFrozen(ACME.resourceTypes)).toBe(true);
    expect(Object.isFrozen(ACME.resourceTypes['acme.ledger.entry'])).toBe(true);
    expect(Object.isFrozen(ACME.resourceTypes['acme.ledger.entry']!.operations)).toBe(true);
  });

  it('accepts an empty table as a closed vocabulary with no operations', () => {
    const empty = defineTenancyVocabulary({ resourceTypes: {} });
    expect(empty.operations).toEqual([]);
    expect(code(() => validateRoleOperations(['anything:read'], empty))).toBe('E_OPERATION_UNKNOWN');
  });

  it('refuses every malformed vocabulary shape with E_VOCABULARY_INVALID', () => {
    const badInputs: unknown[] = [
      null,
      [],
      'table',
      { resourceTypes: null },
      { resourceTypes: [] },
      { resourceTypes: { '': { operations: ['read'], attributes: {} } } },
      { resourceTypes: { 'bad:name': { operations: ['read'], attributes: {} } } },
      { resourceTypes: { 'x.y': null } },
      { resourceTypes: { 'x.y': { operations: [], attributes: {} } } },
      { resourceTypes: { 'x.y': { operations: ['a', 'a'], attributes: {} } } },
      { resourceTypes: { 'x.y': { operations: [''], attributes: {} } } },
      { resourceTypes: { 'x.y': { operations: ['bad:verb'], attributes: {} } } },
      { resourceTypes: { 'x.y': { operations: ['read'], attributes: null } } },
      { resourceTypes: { 'x.y': { operations: ['read'], attributes: { '': 'string' } } } },
      { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: 'number' } } } },
      { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: [] } } } },
      { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: [1] } } } },
      { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: ['one', 'one'] } } } },
    ];
    for (const input of badInputs) {
      expect(code(() => defineTenancyVocabulary(input as never))).toBe('E_VOCABULARY_INVALID');
    }
  });
});

describe('IT-357.2 — the same primitive validates and evaluates a synthetic host vocabulary', () => {
  it('validates operations, attributes and conditions against the host table', () => {
    expect(() => validateRoleOperations(['acme.ledger.entry:read', 'acme.ledger.entry:post'], ACME)).not.toThrow();
    expect(code(() => validateRoleOperations(['acme.ledger.entry:delete'], ACME))).toBe('E_OPERATION_UNKNOWN');
    expect(code(() => validateRoleOperations(['acme.ledger.entry:read']))).toBe('E_OPERATION_UNKNOWN');
    expect(() =>
      validateResourceAttributes('acme.ledger.entry', { account: 'a-1', currency: 'USD', region: 'eu' }, ACME),
    ).not.toThrow();
    expect(code(() => validateResourceAttributes('acme.missing', {}, ACME))).toBe('E_RESOURCE_TYPE_UNKNOWN');
    expect(code(() => validateResourceAttributes('acme.ledger.entry', { mystery: 1 }, ACME))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(code(() => validateResourceAttributes('acme.ledger.entry', { currency: 'GBP' }, ACME))).toBe(
      'E_ATTRIBUTE_ENUM',
    );
    const condition = {
      all: [
        { eq: ['resource.account', 'a-1'] },
        { in: ['resource.currency', ['USD', 'EUR']] },
        { eq: ['role.duty', 'auditor'] },
        { gte: ['context.amount', 10] },
      ],
    } as const;
    expect(() => validateCondition(condition, 'acme.ledger.entry', ACME)).not.toThrow();
    expect(code(() => validateCondition({ eq: ['resource.mystery', 'x'] }, 'acme.ledger.entry', ACME))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(() => validateCondition({ eq: ['resource.account', 'a-1'] }, 'acme.ledger.entry')).toThrow(
      TenancyVocabularyError,
    );
  });

  it('checks access against the same bindings with the same check results', () => {
    const bindings: TenancyBinding[] = [
      {
        selector: { type: 'acme.ledger.entry', resource: { eq: ['resource.currency', 'USD'] } },
        effect: 'allow',
        mask: [{ property: 'account', unless: { eq: ['role.duty', 'auditor'] } }],
      },
      {
        selector: { type: 'acme.ledger.entry' },
        effect: 'deny',
      },
    ];
    const allowOnly: TenancyBinding[] = [bindings[0]!];
    const input = {
      tenant: { status: 'active' as const },
      operation: 'acme.ledger.entry:read',
      role: { operations: ['acme.ledger.entry:read'], attributes: { duty: 'clerk' } },
      resource: { type: 'acme.ledger.entry', id: 'e-1', attributes: { currency: 'USD' } },
      bindings: allowOnly,
    };
    expect(checkTenancyAccess(input, ACME)).toEqual({
      allowed: true,
      checks: { masked: ['account'] },
    });
    expect(checkTenancyAccess({ ...input, role: { ...input.role, attributes: { duty: 'auditor' } } }, ACME)).toEqual({
      allowed: true,
      checks: { masked: [] },
    });
    expect(checkTenancyAccess({ ...input, bindings }, ACME)).toEqual({
      allowed: false,
      code: 'E_EXPLICIT_DENY',
      checks: { masked: [] },
    });
    expect(
      checkTenancyAccess({ ...input, resource: { ...input.resource, attributes: { currency: 'EUR' } } }, ACME),
    ).toEqual({ allowed: false, code: 'E_CONDITION_UNMET', checks: { masked: [] } });
    expect(
      checkTenancyAccess(
        { ...input, resource: { type: 'acme.ledger.book', id: 'b-1', attributes: { owner: 'o' } } },
        ACME,
      ),
    ).toEqual({ allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } });
    expect(
      checkTenancyAccess(
        {
          ...input,
          operation: 'acme.ledger.entry:read',
          role: { operations: ['acme.ledger.entry:read'], attributes: {} },
          resource: { type: 'acme.missing', id: 'm-1', attributes: {} },
          bindings: [],
        },
        ACME,
      ),
    ).toEqual({ allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } });
    expect(checkTenancyAccess({ ...input, tenant: { status: 'suspended' } }, ACME)).toEqual({
      allowed: false,
      code: 'E_TENANT_SUSPENDED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccess({ ...input, role: null }, ACME)).toEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccess({ ...input, resource: null }, ACME)).toEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
  });

  it('validates bindings against the host vocabulary', () => {
    expect(() =>
      validateBinding(
        {
          selector: { type: 'acme.ledger.entry', role: { eq: ['role.duty', 'clerk'] } },
          effect: 'allow',
          mask: [{ property: 'account', unless: { eq: ['resource.currency', 'EUR'] } }],
        },
        ACME,
      ),
    ).not.toThrow();
    expect(code(() => validateBinding({ selector: { type: 'acme.missing' }, effect: 'allow' }, ACME))).toBe(
      'E_RESOURCE_TYPE_UNKNOWN',
    );
    expect(
      code(() =>
        validateBinding({ selector: { type: 'acme.ledger.entry' }, effect: 'allow', mask: [{ property: '' }] }, ACME),
      ),
    ).toBe('E_CONDITION_INVALID');
  });
});

describe('IT-357.3 — the legacy host table stays byte-identical for existing callers', () => {
  it('derives the same thirty operations from the same eleven rows', () => {
    expect(Object.keys(STANDARD_RESOURCE_TYPES)).toHaveLength(11);
    expect(STANDARD_OPERATIONS).toHaveLength(30);
    const rebuilt = defineTenancyVocabulary({
      resourceTypes: STANDARD_RESOURCE_TYPES as Record<string, ResourceTypeSchema>,
    });
    expect(rebuilt.operations).toEqual(STANDARD_OPERATIONS);
    expect(STANDARD_VOCABULARY.operations).toEqual(STANDARD_OPERATIONS);
    for (const row of Object.values(STANDARD_RESOURCE_TYPES)) expect(Object.isFrozen(row)).toBe(true);
  });

  it('produces the same validation and access outcomes with the explicit default vocabulary', () => {
    expect(() => validateRoleOperations([...STANDARD_OPERATIONS], STANDARD_VOCABULARY)).not.toThrow();
    expect(() => validateResourceAttributes('novadb.table', { pii: true }, STANDARD_VOCABULARY)).not.toThrow();
    expect(() => validateCondition({ eq: ['resource.pii', true] }, 'novadb.table', STANDARD_VOCABULARY)).not.toThrow();
    const input = {
      tenant: { status: 'active' as const },
      operation: 'novadb.table:read',
      role: { operations: ['novadb.table:read'], attributes: {} },
      resource: { type: 'novadb.table', id: 't-1', attributes: { pii: false } },
      bindings: [{ selector: { type: 'novadb.table' }, effect: 'allow' as const }],
    };
    expect(checkTenancyAccess(input, STANDARD_VOCABULARY)).toEqual(checkTenancyAccess(input));
  });

  it('keeps the shared language constants and evaluates conditions without a vocabulary', () => {
    expect(CONDITION_OPERATORS).toHaveLength(13);
    expect(SHARED_ATTRIBUTES).toEqual({
      classification: ['public', 'internal', 'confidential', 'restricted'],
      region: ['cn', 'eu', 'us'],
    });
    expect(evaluateCondition({ eq: ['resource.account', 'a-1'] }, { resource: { account: 'a-1' } })).toBe(true);
  });
});

describe('IT-357.4 — the primitive source names no host, and manifests carry the neutral block', () => {
  it('contains no host-named resource literal outside the legacy compatibility module', () => {
    const identityDir = new URL('../identity/', import.meta.url);
    for (const file of ['StandardTenancy.ts', 'TenancyVocabulary.ts', 'ConditionLanguage.ts']) {
      const text = readFileSync(new URL(file, identityDir), 'utf8');
      expect(text).not.toMatch(/novadb/i);
    }
    const legacy = readFileSync(new URL('LegacyHostVocabulary.ts', identityDir), 'utf8');
    expect(legacy).toContain('novadb.table');
  });

  it('carries an identical stack block beside the legacy novadb alias in every package manifest', () => {
    const root = join(new URL('../../../../..', import.meta.url).pathname);
    for (const pkg of ['node', 'cluster', 'federation', 'extension']) {
      const manifest = JSON.parse(readFileSync(join(root, 'packages', pkg, 'package.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(manifest['stack']).toBeDefined();
      expect(manifest['stack']).toEqual(manifest['novadb']);
    }
    const specs = readFileSync(join(root, 'packages', 'specs', 'src', 'index.ts'), 'utf8');
    expect(specs).toContain('readonly stack?: SharedPackageContract');
    expect(specs).toContain('readonly novadb?: SharedPackageContract');
  });
});
