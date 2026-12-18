/**
 * IT-357 — the host-supplied tenancy vocabulary and the neutral manifest block
 * (issue #23; explicit-vocabulary migration in IT-372 / issue #24).
 *
 * The primitive contains no host-named resource literal: a host defines its table
 * with `defineTenancyVocabulary`, passes it explicitly to every validation and
 * access function, and gets the same condition language, binding masks, refusals
 * and check results. There is no default vocabulary and no host compatibility
 * module. Package manifests carry the neutral `stack` block with `novadb`
 * accepted as an alias.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as tenancy from '../identity/TenancyVocabulary.js';
import {
  CONDITION_OPERATORS,
  SHARED_ATTRIBUTES,
  TenancyVocabularyError,
  checkTenancyAccessWith,
  defineTenancyVocabulary,
  evaluateCondition,
  validateBindingWith,
  validateConditionWith,
  validateResourceAttributesWith,
  validateRoleOperationsWith,
  type TenancyBinding,
  type TenancyVocabulary,
  type TenancyVocabularyErrorCode,
} from '../identity/TenancyVocabulary.js';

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
    expect(Object.isFrozen(ACME.resourceTypes['acme.ledger.entry']!.attributes)).toBe(true);
    expect(ACME.resourceTypes['acme.ledger.entry']!.attributes).toEqual({
      account: 'string',
      currency: ['USD', 'EUR'],
      sealed: 'boolean',
    });
  });

  it('keeps the declared attribute rows and their domains on a table built inside the test', () => {
    const table = defineTenancyVocabulary({
      resourceTypes: {
        'x.y': {
          operations: ['read'],
          attributes: { title: 'string', sealed: 'boolean', state: ['draft', 'issued'] },
        },
      },
    });
    expect(table.resourceTypes['x.y']!.attributes).toEqual({
      title: 'string',
      sealed: 'boolean',
      state: ['draft', 'issued'],
    });
    expect(Object.isFrozen(table.resourceTypes['x.y']!.attributes)).toBe(true);
    expect(table.operations).toEqual(['x.y:read']);
  });

  it('accepts an empty table as a closed vocabulary with no operations', () => {
    const empty = defineTenancyVocabulary({ resourceTypes: {} });
    expect(empty.operations).toEqual([]);
    expect(code(() => validateRoleOperationsWith(empty, ['anything:read']))).toBe('E_OPERATION_UNKNOWN');
  });

  it('refuses every malformed vocabulary shape with a precise E_VOCABULARY_INVALID detail', () => {
    const invalidInput = 'tenancy vocabulary input must be an object';
    const invalidResourceTypes = 'tenancy vocabulary resourceTypes must be an object';
    const badInputs: Array<{ input: unknown; detail: string }> = [
      { input: null, detail: invalidInput },
      { input: undefined, detail: invalidInput },
      { input: [], detail: invalidInput },
      { input: 'table', detail: invalidInput },
      { input: { resourceTypes: null }, detail: invalidResourceTypes },
      { input: { resourceTypes: undefined }, detail: invalidResourceTypes },
      { input: { resourceTypes: [] }, detail: invalidResourceTypes },
      { input: { resourceTypes: 'rows' }, detail: invalidResourceTypes },
      {
        input: { resourceTypes: { '': { operations: ['read'], attributes: {} } } },
        detail: 'resource type name  must be non-empty and carry no colon',
      },
      {
        input: { resourceTypes: { 'bad:name': { operations: ['read'], attributes: {} } } },
        detail: 'resource type name bad:name must be non-empty and carry no colon',
      },
      {
        input: { resourceTypes: { 'x.y': null } },
        detail: 'resource type x.y must be an object',
      },
      {
        input: { resourceTypes: { 'x.y': 'row' } },
        detail: 'resource type x.y must be an object',
      },
      {
        input: { resourceTypes: { 'x.y': [] } },
        detail: 'resource type x.y must be an object',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: [], attributes: {} } } },
        detail: 'resource type x.y must declare at least one operation',
      },
      {
        input: { resourceTypes: { 'x.y': { attributes: {} } } },
        detail: 'resource type x.y must declare at least one operation',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: [42], attributes: {} } } },
        detail: 'resource type x.y has an invalid operation name',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: [''], attributes: {} } } },
        detail: 'resource type x.y has an invalid operation name',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['bad:verb'], attributes: {} } } },
        detail: 'resource type x.y has an invalid operation name',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['a', 'a'], attributes: {} } } },
        detail: 'resource type x.y repeats operation a',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: null } } },
        detail: 'resource type x.y attributes must be an object',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: [] } } },
        detail: 'resource type x.y attributes must be an object',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: 'none' } } },
        detail: 'resource type x.y attributes must be an object',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { '': 'string' } } } },
        detail: 'resource type x.y has an empty attribute name',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: 'number' } } } },
        detail: 'resource attribute x.y.a must be string, boolean or a non-empty enum',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: [] } } } },
        detail: 'resource attribute x.y.a must be string, boolean or a non-empty enum',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: [1] } } } },
        detail: 'resource attribute x.y.a must be string, boolean or a non-empty enum',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: ['one', 1] } } } },
        detail: 'resource attribute x.y.a must be string, boolean or a non-empty enum',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: [[1]] } } } },
        detail: 'resource attribute x.y.a must be string, boolean or a non-empty enum',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: [''] } } } },
        detail: 'resource attribute x.y.a must be string, boolean or a non-empty enum',
      },
      {
        input: { resourceTypes: { 'x.y': { operations: ['read'], attributes: { a: ['one', 'one'] } } } },
        detail: 'resource attribute x.y.a repeats an enum value',
      },
    ];
    for (const { input, detail } of badInputs) {
      const error = refusal(() => defineTenancyVocabulary(input as never));
      expect(error.code).toBe('E_VOCABULARY_INVALID');
      expect(error.detail).toBe(detail);
      expect(error.message).toBe(`E_VOCABULARY_INVALID: ${detail}`);
    }
  });
});

describe('IT-357.2 — the same primitive validates and evaluates a synthetic host vocabulary', () => {
  it('validates operations, attributes and conditions against the host table', () => {
    expect(() => validateRoleOperationsWith(ACME, ['acme.ledger.entry:read', 'acme.ledger.entry:post'])).not.toThrow();
    expect(code(() => validateRoleOperationsWith(ACME, ['acme.ledger.entry:delete']))).toBe('E_OPERATION_UNKNOWN');
    const empty = defineTenancyVocabulary({ resourceTypes: {} });
    expect(code(() => validateRoleOperationsWith(empty, ['acme.ledger.entry:read']))).toBe('E_OPERATION_UNKNOWN');
    expect(() =>
      validateResourceAttributesWith(ACME, 'acme.ledger.entry', {
        account: 'a-1',
        currency: 'USD',
        region: 'eu',
      }),
    ).not.toThrow();
    expect(code(() => validateResourceAttributesWith(ACME, 'acme.missing', {}))).toBe('E_RESOURCE_TYPE_UNKNOWN');
    expect(code(() => validateResourceAttributesWith(ACME, 'acme.ledger.entry', { mystery: 1 }))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(code(() => validateResourceAttributesWith(ACME, 'acme.ledger.entry', { currency: 'GBP' }))).toBe(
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
    expect(() => validateConditionWith(ACME, condition, 'acme.ledger.entry')).not.toThrow();
    expect(code(() => validateConditionWith(ACME, { eq: ['resource.mystery', 'x'] }, 'acme.ledger.entry'))).toBe(
      'E_ATTRIBUTE_UNKNOWN',
    );
    expect(code(() => validateConditionWith(empty, { eq: ['resource.account', 'a-1'] }, 'acme.ledger.entry'))).toBe(
      'E_RESOURCE_TYPE_UNKNOWN',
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
    expect(checkTenancyAccessWith(ACME, input)).toEqual({
      allowed: true,
      checks: { masked: ['account'] },
    });
    expect(
      checkTenancyAccessWith(ACME, { ...input, role: { ...input.role, attributes: { duty: 'auditor' } } }),
    ).toEqual({
      allowed: true,
      checks: { masked: [] },
    });
    expect(checkTenancyAccessWith(ACME, { ...input, bindings })).toEqual({
      allowed: false,
      code: 'E_EXPLICIT_DENY',
      checks: { masked: [] },
    });
    expect(
      checkTenancyAccessWith(ACME, {
        ...input,
        resource: { ...input.resource, attributes: { currency: 'EUR' } },
      }),
    ).toEqual({ allowed: false, code: 'E_CONDITION_UNMET', checks: { masked: [] } });
    expect(
      checkTenancyAccessWith(ACME, {
        ...input,
        resource: { type: 'acme.ledger.book', id: 'b-1', attributes: { owner: 'o' } },
      }),
    ).toEqual({ allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } });
    expect(
      checkTenancyAccessWith(ACME, {
        ...input,
        resource: { type: 'acme.missing', id: 'm-1', attributes: {} },
        bindings: [{ selector: { type: 'acme.missing' }, effect: 'allow' }],
      }),
    ).toEqual({ allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } });
    expect(
      checkTenancyAccessWith(ACME, {
        ...input,
        operation: 'acme.ledger.entry:read',
        role: { operations: ['acme.ledger.entry:read'], attributes: {} },
        resource: { type: 'acme.missing', id: 'm-1', attributes: {} },
        bindings: [],
      }),
    ).toEqual({ allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } });
    expect(checkTenancyAccessWith(ACME, { ...input, tenant: { status: 'suspended' } })).toEqual({
      allowed: false,
      code: 'E_TENANT_SUSPENDED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccessWith(ACME, { ...input, role: null })).toEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
    expect(checkTenancyAccessWith(ACME, { ...input, resource: null })).toEqual({
      allowed: false,
      code: 'E_NOT_GRANTED',
      checks: { masked: [] },
    });
  });

  it('validates bindings against the host vocabulary', () => {
    expect(() =>
      validateBindingWith(ACME, {
        selector: { type: 'acme.ledger.entry', role: { eq: ['role.duty', 'clerk'] } },
        effect: 'allow',
        mask: [{ property: 'account', unless: { eq: ['resource.currency', 'EUR'] } }],
      }),
    ).not.toThrow();
    expect(code(() => validateBindingWith(ACME, { selector: { type: 'acme.missing' }, effect: 'allow' }))).toBe(
      'E_RESOURCE_TYPE_UNKNOWN',
    );
    expect(
      code(() =>
        validateBindingWith(ACME, {
          selector: { type: 'acme.ledger.entry' },
          effect: 'allow',
          mask: [{ property: '' }],
        }),
      ),
    ).toBe('E_CONDITION_INVALID');
  });
});

describe('IT-357.3 — an explicit vocabulary is the only tenancy entry point', () => {
  it('exports no legacy host table or default-vocabulary wrapper', () => {
    const retired = [
      'STANDARD_RESOURCE_TYPES',
      'STANDARD_OPERATIONS',
      'STANDARD_VOCABULARY',
      'validateResourceAttributes',
      'validateRoleOperations',
      'validateCondition',
      'validateBinding',
      'checkTenancyAccess',
    ];
    for (const name of retired) {
      expect(Object.hasOwn(tenancy, name)).toBe(false);
    }
    for (const name of [
      'validateResourceAttributesWith',
      'validateRoleOperationsWith',
      'validateConditionWith',
      'validateBindingWith',
      'checkTenancyAccessWith',
      'defineTenancyVocabulary',
    ]) {
      expect(Object.hasOwn(tenancy, name)).toBe(true);
    }
  });

  it('keeps vocabularies independent and rejects a foreign operation or type', () => {
    const other = defineTenancyVocabulary({
      resourceTypes: { 'other.item': { operations: ['read'], attributes: { name: 'string' } } },
    });
    expect(() => validateRoleOperationsWith(other, ['other.item:read'])).not.toThrow();
    expect(code(() => validateRoleOperationsWith(other, ['acme.ledger.entry:read']))).toBe('E_OPERATION_UNKNOWN');
    expect(code(() => validateResourceAttributesWith(other, 'acme.ledger.entry', {}))).toBe('E_RESOURCE_TYPE_UNKNOWN');
    expect(code(() => validateResourceAttributesWith(ACME, 'other.item', {}))).toBe('E_RESOURCE_TYPE_UNKNOWN');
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
  it('removes the host compatibility modules and keeps host literals out of the primitives', () => {
    const identityDir = new URL('../identity/', import.meta.url);
    for (const file of ['StandardTenancy.ts', 'LegacyHostVocabulary.ts']) {
      expect(existsSync(new URL(file, identityDir))).toBe(false);
    }
    for (const file of ['TenancyVocabulary.ts', 'ConditionLanguage.ts', 'Catalog.ts', 'AccessContext.ts']) {
      const text = readFileSync(new URL(file, identityDir), 'utf8');
      expect(text).not.toMatch(/novadb/i);
    }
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
