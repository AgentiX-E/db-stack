/**
 * IT-355 — subject-attribute conditions in the decision engine (issue #21).
 *
 * The projected claims of a verified principal reach `DecisionRequest.subject`,
 * and these cases prove they now decide: a rule without a condition still matches
 * every principal with the right action, while a rule with a `subjectCondition`
 * evaluates typed claims (string, number, boolean, arrays) with the closed
 * language shared with the tenancy bindings, refuses malformed conditions at
 * compile time with named codes, keeps deny-overrides and default-deny, and
 * mixes the condition result into the deterministic request digest.
 */

import { describe, it, expect } from 'vitest';

import {
  DecisionConditionError,
  DecisionEngine,
  validateSubjectCondition,
  type DecisionRequest,
  type PolicyRule,
  type PolicySet,
} from '../identity/DecisionEngine.js';
import type { Condition } from '../identity/TenancyVocabulary.js';
import { evaluateConditionTree } from '../identity/ConditionLanguage.js';

function subject(
  overrides: {
    id?: string;
    department?: unknown;
    clearance?: unknown;
    mfa?: unknown;
    groups?: string[];
    scopes?: unknown;
    roles?: string[];
    tenant?: string;
    extra?: Record<string, unknown>;
  } = {},
): DecisionRequest['subject'] {
  const attributes: Record<string, unknown> = {
    department: overrides.department ?? 'finance',
    clearance: overrides.clearance ?? 3,
    mfa: overrides.mfa ?? true,
    scopes: overrides.scopes ?? ['read', 'export'],
    ...(overrides.extra ?? {}),
  };
  const base: DecisionRequest['subject'] = {
    type: 'principal',
    id: overrides.id ?? 'https://idp|alice',
    groups: overrides.groups ?? ['finance', 'auditors'],
    attributes,
  };
  if (overrides.roles !== undefined) base.roles = overrides.roles;
  if (overrides.tenant !== undefined) base.tenant = overrides.tenant;
  return base;
}

function request(
  subjectOverrides: Parameters<typeof subject>[0] = {},
  context: Record<string, unknown> = { purpose: 'audit', risk: 2 },
): DecisionRequest {
  return {
    subject: subject(subjectOverrides),
    resource: { type: 'record', id: 'r-1', attributes: {} },
    action: 'record:read',
    context,
  };
}

function permit(subjectCondition?: Condition): PolicyRule {
  return {
    effect: 'permit',
    subjectMatch: { type: 'principal' },
    actionMatch: 'record:read',
    ...(subjectCondition === undefined ? {} : { subjectCondition }),
  };
}

function decide(rule: PolicyRule, req: DecisionRequest): string {
  const engine = new DecisionEngine();
  const set: PolicySet = { id: 'p', rules: [rule] };
  return engine.evaluate(req, engine.compilePolicySet(set)).decision;
}

function refusal(condition: unknown): DecisionConditionError {
  let caught: unknown;
  try {
    validateSubjectCondition(condition as Condition);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DecisionConditionError);
  return caught as DecisionConditionError;
}

describe('IT-355.1 — a rule without a condition behaves as before; a condition decides', () => {
  it('permits both principals when the rule carries no condition', () => {
    const rule = permit();
    expect(decide(rule, request({ department: 'finance' }))).toBe('permit');
    expect(decide(rule, request({ department: 'engineering' }))).toBe('permit');
  });

  it('permits only the matching department when the condition names it', () => {
    const rule = permit({ eq: ['subject.department', 'finance'] });
    expect(decide(rule, request({ department: 'finance' }))).toBe('permit');
    expect(decide(rule, request({ department: 'engineering' }))).toBe('deny');
  });

  it('evaluates numeric, boolean, array and tenant claims', () => {
    expect(decide(permit({ gte: ['subject.clearance', 3] }), request({ clearance: 3 }))).toBe('permit');
    expect(decide(permit({ gte: ['subject.clearance', 3] }), request({ clearance: 2 }))).toBe('deny');
    expect(decide(permit({ lt: ['subject.clearance', 3] }), request({ clearance: 2 }))).toBe('permit');
    expect(decide(permit({ lte: ['subject.clearance', 3] }), request({ clearance: 3 }))).toBe('permit');
    expect(decide(permit({ gt: ['subject.clearance', 3] }), request({ clearance: 4 }))).toBe('permit');
    expect(decide(permit({ eq: ['subject.mfa', true] }), request({ mfa: true }))).toBe('permit');
    expect(decide(permit({ eq: ['subject.mfa', true] }), request({ mfa: false }))).toBe('deny');
    expect(decide(permit({ in: ['subject.groups', ['finance']] }), request({ groups: ['finance'] }))).toBe('permit');
    expect(decide(permit({ in: ['subject.groups', ['admin']] }), request({ groups: ['finance'] }))).toBe('deny');
    expect(decide(permit({ nin: ['subject.groups', ['banned']] }), request({ groups: ['finance'] }))).toBe('permit');
    expect(decide(permit({ in: ['subject.scopes', ['export']] }), request({ scopes: ['read', 'export'] }))).toBe(
      'permit',
    );
    expect(
      decide(permit({ eq: ['subject.groups', ['finance', 'auditors']] }), request({ groups: ['finance', 'auditors'] })),
    ).toBe('permit');
    expect(
      decide(permit({ eq: ['subject.groups', ['auditors', 'finance']] }), request({ groups: ['finance', 'auditors'] })),
    ).toBe('deny');
    expect(decide(permit({ eq: ['subject.tenant', 'tenant-1'] }), request({ tenant: 'tenant-1' }))).toBe('permit');
    expect(decide(permit({ eq: ['subject.tenant', 'tenant-1'] }), request({ tenant: 'tenant-2' }))).toBe('deny');
  });

  it('resolves roles from the top-level subject and falls back to attributes', () => {
    expect(decide(permit({ in: ['subject.roles', ['reader']] }), request({ roles: ['reader'] }))).toBe('permit');
    expect(decide(permit({ in: ['subject.roles', ['reader']] }), request({ roles: ['writer'] }))).toBe('deny');
    expect(decide(permit({ in: ['subject.roles', ['reader']] }), request({ extra: { roles: ['reader'] } }))).toBe(
      'permit',
    );
  });

  it('evaluates context, prefix, exists, all, any and not, and right-hand references', () => {
    expect(decide(permit({ eq: ['context.purpose', 'audit'] }), request())).toBe('permit');
    expect(decide(permit({ prefix: ['subject.department', 'fin'] }), request())).toBe('permit');
    expect(decide(permit({ prefix: ['subject.department', 'eng'] }), request())).toBe('deny');
    expect(decide(permit({ exists: 'subject.mfa' }), request())).toBe('permit');
    expect(decide(permit({ exists: 'subject.absent' }), request())).toBe('deny');
    expect(
      decide(permit({ eq: ['subject.department', 'context.expected'] }), request({}, { expected: 'finance' })),
    ).toBe('permit');
    expect(
      decide(
        permit({
          all: [
            { eq: ['subject.department', 'finance'] },
            { gte: ['subject.clearance', 3] },
            { any: [{ eq: ['subject.mfa', true] }, { eq: ['subject.mfa', 'never'] }] },
            { not: { eq: ['context.purpose', 'breakglass'] } },
          ],
        }),
        request(),
      ),
    ).toBe('permit');
    expect(decide(permit({ all: [{ eq: ['subject.department', 'engineering'] }] }), request())).toBe('deny');
    expect(decide(permit({ any: [{ eq: ['subject.department', 'finance'] }] }), request())).toBe('permit');
    expect(decide(permit({ not: { eq: ['subject.department', 'engineering'] } }), request())).toBe('permit');
  });

  it('is total: missing attributes and wrong types evaluate false without throwing', () => {
    expect(decide(permit({ eq: ['subject.absent', 'x'] }), request())).toBe('deny');
    expect(decide(permit({ ne: ['subject.absent', 'x'] }), request())).toBe('deny');
    expect(decide(permit({ in: ['subject.absent', ['x']] }), request())).toBe('deny');
    expect(decide(permit({ nin: ['subject.absent', ['x']] }), request())).toBe('deny');
    expect(decide(permit({ lt: ['subject.department', 5] }), request())).toBe('deny');
    expect(decide(permit({ eq: ['subject.clearance', '3'] }), request())).toBe('deny');
    expect(decide(permit({ ne: ['subject.clearance', 3] }), request())).toBe('deny');
    expect(decide(permit({ eq: ['subject.absent', 'subject.alsoAbsent'] }), request())).toBe('deny');
    expect(decide(permit({ ne: ['subject.department', 'subject.absent'] }), request())).toBe('deny');
  });
});

describe('IT-355.2 — deny-overrides and default-deny survive conditions', () => {
  it('a deny whose condition holds overrides a permit whose condition holds', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet({
      id: 'p',
      rules: [
        permit({ eq: ['subject.department', 'finance'] }),
        {
          effect: 'deny',
          subjectMatch: { type: 'principal' },
          actionMatch: 'record:read',
          subjectCondition: { eq: ['subject.mfa', false] },
        },
      ],
    });
    expect(engine.evaluate(request({ mfa: false }), compiled).decision).toBe('deny');
    expect(engine.evaluate(request({ mfa: true }), compiled).decision).toBe('permit');
  });

  it('a deny whose condition fails does not block a permit', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet({
      id: 'p',
      rules: [
        permit(),
        {
          effect: 'deny',
          subjectMatch: { type: 'principal' },
          actionMatch: 'record:read',
          subjectCondition: { eq: ['subject.department', 'engineering'] },
        },
      ],
    });
    expect(engine.evaluate(request({ department: 'finance' }), compiled).decision).toBe('permit');
    expect(engine.evaluate(request({ department: 'engineering' }), compiled).decision).toBe('deny');
  });

  it('defaults to deny when every matching rule has a false condition or none match', () => {
    expect(decide(permit({ eq: ['subject.department', 'engineering'] }), request())).toBe('deny');
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet({
      id: 'p',
      rules: [{ ...permit(), actionMatch: 'other:action' }],
    });
    expect(engine.evaluate(request(), compiled).decision).toBe('deny');
  });
});

describe('IT-355.3 — compile-time refusals carry named codes', () => {
  it('refuses unknown operators', () => {
    const error = refusal({ contains: ['subject.department', 'fin'] });
    expect(error.code).toBe('E_CONDITION_OPERATOR_UNKNOWN');
    expect(error.message).toContain('contains');
    expect(() =>
      new DecisionEngine().compilePolicySet({ id: 'p', rules: [permit({ bogus: ['subject.x', 1] })] }),
    ).toThrow(DecisionConditionError);
  });

  it('refuses unknown reference roots and malformed references', () => {
    for (const reference of ['resource.type', 'role.duty', 'foo.bar', 'subject.', 'subject.a.b', 'context.']) {
      const error = refusal({ eq: [reference, 'x'] });
      expect(error.code).toBe('E_CONDITION_REFERENCE_UNKNOWN');
    }
    expect(refusal({ exists: 'resource.region' }).code).toBe('E_CONDITION_REFERENCE_UNKNOWN');
  });

  it('refuses wrong shapes', () => {
    const shapes: unknown[] = [
      [],
      'eq',
      {},
      { eq: ['subject.department'] },
      { eq: ['subject.department', 'x', 'y'] },
      { eq: [7, 'x'] },
      { exists: 7 },
      { in: ['subject.groups', []] },
      { in: ['subject.groups', 'finance'] },
      { in: ['subject.groups', [{ nested: 1 }]] },
      { in: ['subject.groups', new Array(65).fill('x')] },
      { prefix: ['subject.department', 7] },
      { lt: ['subject.clearance', 'three'] },
      { lt: ['subject.clearance', Number.NaN] },
      { gt: ['subject.clearance', Number.POSITIVE_INFINITY] },
      { eq: ['subject.department', undefined] },
      { all: [] },
      { any: [] },
      { all: new Array(17).fill({ exists: 'subject.mfa' }) },
      { not: undefined },
      { not: 'eq' },
    ];
    for (const shape of shapes) {
      const error = refusal(shape);
      expect(error.code).toBe('E_CONDITION_SHAPE_INVALID');
    }
  });

  it('accepts boundary shapes and refuses one past each budget', () => {
    expect(() => validateSubjectCondition({ in: ['subject.groups', new Array(64).fill('x')] })).not.toThrow();
    expect(() => validateSubjectCondition({ all: new Array(16).fill({ exists: 'subject.mfa' }) })).not.toThrow();
    // 64 nodes at depth 2: a root `all` of sixteen children where three are inner
    // `all` nodes (16 + 16 + 15 leaves) and thirteen are leaves: 1 + 3 + 13 + 47.
    const leaf: Condition = { exists: 'subject.mfa' };
    const inner = (count: number): Condition => ({ all: new Array(count).fill(leaf) });
    const leaves = (count: number): Condition[] => new Array(count).fill(leaf);
    const sixtyThree: Condition = { all: [inner(16), inner(16), inner(14), ...leaves(13)] };
    const sixtyFour: Condition = { all: [inner(16), inner(16), inner(15), ...leaves(13)] };
    const sixtyFive: Condition = { all: [inner(16), inner(16), inner(16), ...leaves(13)] };
    expect(() => validateSubjectCondition(sixtyThree)).not.toThrow();
    expect(() => validateSubjectCondition(sixtyFour)).not.toThrow();
    expect(refusal(sixtyFive).code).toBe('E_CONDITION_BUDGET');
    // Depth 8 accepted, depth 9 refused (leaf depth 0).
    let depthEight: Condition = { exists: 'subject.mfa' };
    for (let i = 0; i < 8; i += 1) depthEight = { not: depthEight };
    expect(() => validateSubjectCondition(depthEight)).not.toThrow();
    expect(refusal({ not: depthEight }).code).toBe('E_CONDITION_DEPTH');
  });

  it('accepts an absent condition', () => {
    expect(() => validateSubjectCondition(undefined)).not.toThrow();
    expect(() => validateSubjectCondition(null)).not.toThrow();
    expect(decide(permit(undefined), request())).toBe('permit');
  });

  it('accepts object and array JSON literals as comparison values', () => {
    const profile = { team: 'finance', flags: [true, false] };
    expect(() =>
      validateSubjectCondition({ eq: ['subject.profile', { team: 'finance', flags: [true, false] }] }),
    ).not.toThrow();
    expect(() => validateSubjectCondition({ ne: ['subject.profile', { team: 'ops' }] })).not.toThrow();
    expect(() => validateSubjectCondition({ in: ['subject.groups', ['finance', 1, true, null]] })).not.toThrow();
    expect(
      decide(
        permit({ eq: ['subject.profile', { team: 'finance', flags: [true, false] }] }),
        request({ extra: { profile } }),
      ),
    ).toBe('permit');
    expect(decide(permit({ ne: ['subject.profile', { team: 'ops' }] }), request({ extra: { profile } }))).toBe(
      'permit',
    );
  });
});

describe('IT-355.4 — requestDigest covers condition results deterministically', () => {
  it('is stable for equal requests and changes when a condition result or context changes', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet({
      id: 'p',
      rules: [permit({ eq: ['subject.department', 'finance'] })],
    });
    const first = engine.evaluate(request({ department: 'finance' }), compiled);
    const second = engine.evaluate(request({ department: 'finance' }), compiled);
    const other = engine.evaluate(request({ department: 'engineering' }), compiled);
    const contextChange = engine.evaluate(request({ department: 'finance' }, { purpose: 'other' }), compiled);
    expect(first.requestDigest).toBe(second.requestDigest);
    expect(first.requestDigest).not.toBe(other.requestDigest);
    expect(first.requestDigest).not.toBe(contextChange.requestDigest);
    expect(first.requestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('IT-355.5 — condition language structural equality and malformed nodes', () => {
  const isReference = (value: string) => value.startsWith('subject.');
  const values: Record<string, unknown> = {
    'subject.object': { a: 1, b: { c: [true, null] } },
    'subject.sameObject': { b: { c: [true, null] }, a: 1 },
    'subject.otherObject': { a: 2, b: { c: [true, null] } },
    'subject.extraObject': { a: 1, b: { c: [true, null] }, d: 3 },
    'subject.array': [1, 2, 3],
    'subject.null': null,
    'subject.text': 'prefix-value',
    'subject.count': 5,
    'subject.list': ['a', 'b'],
  };
  const read = (reference: string): unknown => values[reference];

  it('compares JSON objects and arrays structurally', () => {
    expect(evaluateConditionTree({ eq: ['subject.object', 'subject.sameObject'] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ eq: ['subject.object', 'subject.otherObject'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.object', 'subject.extraObject'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.object', { a: 1, b: { c: [true, null] } }] }, isReference, read)).toBe(
      true,
    );
    expect(
      evaluateConditionTree({ eq: ['subject.object', { a: 1, b: { c: [false, null] } }] }, isReference, read),
    ).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.object', { a: 1 }] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.object', { z: 1, b: { c: [true, null] } }] }, isReference, read)).toBe(
      false,
    );
    expect(evaluateConditionTree({ eq: ['subject.object', ['a']] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.array', [1, 2, 3]] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ eq: ['subject.array', [1, 2]] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.null', 'subject.count'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.count', 'subject.null'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.text', 5] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.object', 'subject.text'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.text', ['x']] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.array', 'subject.text'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.text', 'subject.text'] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ eq: ['context.missing', 'context.missing'] }, isReference, read)).toBe(false);
  });

  it('is total over malformed and unknown nodes', () => {
    expect(evaluateConditionTree(null, isReference, read)).toBe(true);
    expect(evaluateConditionTree(undefined, isReference, read)).toBe(true);
    expect(evaluateConditionTree('text' as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree([] as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({} as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ unknown: true } as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ all: 'not-an-array' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ any: 'not-an-array' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ not: null } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ exists: 'context.missing' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ exists: 'plain-text' } as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.text'] } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: 'subject.text' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ ne: ['subject.text'] } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ in: ['subject.text'] } as unknown as Condition, isReference, read)).toBe(false);
    expect(
      evaluateConditionTree({ nin: ['subject.text', 'not-a-list'] } as unknown as Condition, isReference, read),
    ).toBe(false);
    expect(evaluateConditionTree({ prefix: ['subject.text'] } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ lt: ['subject.count'] } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ lt: ['subject.text', 5] } as unknown as Condition, isReference, read)).toBe(false);
  });

  it('evaluates membership and ordering over scalars and arrays', () => {
    expect(evaluateConditionTree({ in: ['subject.list', ['b', 'c']] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ in: ['subject.list', ['c']] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ nin: ['subject.list', ['c']] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ nin: ['subject.text', ['other']] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ nin: ['subject.text', ['prefix-value']] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ prefix: ['subject.text', 'prefix'] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ prefix: ['subject.count', 'prefix'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ lte: ['subject.count', 5] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ gt: ['subject.count', 4] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ gte: ['subject.count', 5] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ lt: ['subject.count', 5] }, isReference, read)).toBe(false);
  });
});
