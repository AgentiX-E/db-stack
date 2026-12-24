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
import { createHash } from 'node:crypto';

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
  const error = caught as DecisionConditionError;
  expect(error.name).toBe('DecisionConditionError');
  expect(error.detail.trim().length).toBeGreaterThan(0);
  expect(error.message.startsWith(`${error.code}: `)).toBe(true);
  return error;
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
      { in: ['subject.groups', ['finance', { nested: 1 }]] },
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
      { exists: undefined },
      { all: new Array(16).fill({ exists: 'subject.mfa' }), extra: true },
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
    // The same budget through the branching `all` recursion, not only through `not`.
    let allDepthEight: Condition = { exists: 'subject.mfa' };
    for (let i = 0; i < 8; i += 1) allDepthEight = { all: [allDepthEight] };
    expect(() => validateSubjectCondition(allDepthEight)).not.toThrow();
    expect(refusal({ all: [allDepthEight] }).code).toBe('E_CONDITION_DEPTH');
  });

  it('pins every compile refusal code and detail', () => {
    const cases: Array<[unknown, string, string]> = [
      [
        { contains: ['subject.department', 'fin'] },
        'E_CONDITION_OPERATOR_UNKNOWN',
        'unknown subject condition operator contains',
      ],
      [
        { eq: ['resource.type', 'x'] },
        'E_CONDITION_REFERENCE_UNKNOWN',
        'unknown subject condition reference resource.type',
      ],
      [
        { exists: 'resource.region' },
        'E_CONDITION_REFERENCE_UNKNOWN',
        'unknown subject condition reference resource.region',
      ],
      [{ exists: 7 }, 'E_CONDITION_SHAPE_INVALID', 'exists takes a reference'],
      [{ all: [null] }, 'E_CONDITION_SHAPE_INVALID', 'subject condition node must be an object'],
      [{ all: ['x'] }, 'E_CONDITION_SHAPE_INVALID', 'subject condition node must be an object'],
      [{ all: [[]] }, 'E_CONDITION_SHAPE_INVALID', 'subject condition node must be an object'],
      [
        { eq: ['subject.department', 'a'], ne: ['subject.department', 'b'] },
        'E_CONDITION_SHAPE_INVALID',
        'subject condition node carries exactly one operator',
      ],
      [{ all: [] }, 'E_CONDITION_SHAPE_INVALID', 'all takes one to 16 conditions'],
      [{ any: 5 }, 'E_CONDITION_SHAPE_INVALID', 'any takes one to 16 conditions'],
      [{ eq: ['subject.department'] }, 'E_CONDITION_SHAPE_INVALID', 'eq takes [reference, value]'],
      [{ eq: ['subject.department', 'a', 'b'] }, 'E_CONDITION_SHAPE_INVALID', 'eq takes [reference, value]'],
      [{ eq: [7, 'x'] }, 'E_CONDITION_SHAPE_INVALID', 'eq takes a reference as its first operand'],
      [{ in: ['subject.groups', []] }, 'E_CONDITION_SHAPE_INVALID', 'in takes a list of one to 64 scalar values'],
      [
        { in: ['subject.groups', 'finance'] },
        'E_CONDITION_SHAPE_INVALID',
        'in takes a list of one to 64 scalar values',
      ],
      [
        { in: ['subject.groups', [{ nested: 1 }]] },
        'E_CONDITION_SHAPE_INVALID',
        'in takes a list of one to 64 scalar values',
      ],
      [{ nin: ['subject.groups', []] }, 'E_CONDITION_SHAPE_INVALID', 'nin takes a list of one to 64 scalar values'],
      [{ lt: ['subject.clearance', 'three'] }, 'E_CONDITION_SHAPE_INVALID', 'lt takes a finite number'],
      [{ lte: ['subject.clearance', 'three'] }, 'E_CONDITION_SHAPE_INVALID', 'lte takes a finite number'],
      [{ gt: ['subject.clearance', Number.NaN] }, 'E_CONDITION_SHAPE_INVALID', 'gt takes a finite number'],
      [
        { gte: ['subject.clearance', Number.POSITIVE_INFINITY] },
        'E_CONDITION_SHAPE_INVALID',
        'gte takes a finite number',
      ],
      [{ prefix: ['subject.department', 7] }, 'E_CONDITION_SHAPE_INVALID', 'prefix takes a string'],
      [{ eq: ['subject.department', undefined] }, 'E_CONDITION_SHAPE_INVALID', 'eq takes a JSON value'],
      [{ eq: ['subject.department', () => undefined] }, 'E_CONDITION_SHAPE_INVALID', 'eq takes a JSON value'],
    ];
    for (const [shape, code, detail] of cases) {
      const error = refusal(shape);
      expect(error.code).toBe(code);
      expect(error.detail).toBe(detail);
    }
    const deep = (() => {
      let current: Condition = { exists: 'subject.mfa' };
      for (let i = 0; i < 9; i += 1) current = { not: current };
      return current;
    })();
    const depthError = refusal(deep);
    expect(depthError.code).toBe('E_CONDITION_DEPTH');
    expect(depthError.detail).toBe('subject condition exceeds the nesting depth of 8');
    const node: Condition = { all: new Array(16).fill({ all: new Array(4).fill({ exists: 'subject.mfa' }) }) };
    const budgetError = refusal(node);
    expect(budgetError.code).toBe('E_CONDITION_BUDGET');
    expect(budgetError.detail).toBe('subject condition exceeds the node budget of 64');
  });

  it('accepts every JSON literal type and refuses non-JSON values', () => {
    for (const value of [null, 1, true, 'text', ['a'], { a: 1 }]) {
      expect(() => validateSubjectCondition({ eq: ['subject.department', value] })).not.toThrow();
    }
    for (const value of [undefined, () => undefined, Symbol('s'), 1n]) {
      expect(() => validateSubjectCondition({ eq: ['subject.department', value] })).toThrow(DecisionConditionError);
    }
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

describe('IT-355.4a — the request digest binds the condition results', () => {
  it('names every rule condition result in the digest pre-image', () => {
    const engine = new DecisionEngine();
    const req = request();
    const digestOf = (conditions: string[]) =>
      `sha256:${createHash('sha256')
        .update(
          JSON.stringify({
            subject: req.subject,
            resource: req.resource,
            action: req.action,
            context: req.context,
            conditions,
          }),
        )
        .digest('hex')}`;
    const compiled = engine.compilePolicySet({
      id: 'p',
      rules: [
        permit(),
        permit({ eq: ['subject.department', 'finance'] }),
        permit({ eq: ['subject.department', 'engineering'] }),
      ],
    });
    const decision = engine.evaluate(req, compiled);
    expect(decision.requestDigest).toBe(digestOf(['none', 'true', 'false']));
    expect(Object.isFrozen(decision.obligations)).toBe(true);
    expect(Object.isFrozen(decision.advice)).toBe(true);
  });
});

describe('IT-355.4b — compiled policy metadata, plan and enforcement shapes', () => {
  it('lists the ten combining algorithms in documented order', () => {
    const compiled = new DecisionEngine().compilePolicySet({ id: 'p', rules: [] });
    expect(compiled.algos).toEqual([
      'deny-overrides',
      'permit-overrides',
      'first-applicable',
      'only-one-applicable',
      'ordered-deny-overrides',
      'ordered-permit-overrides',
      'deny-unless-permit',
      'permit-unless-deny',
      'ordered-indeterminate-deny',
      'ordered-indeterminate-permit',
    ]);
    expect(Object.isFrozen(compiled.algos)).toBe(true);
  });

  it('enforces PEP verdicts and compiles a plan with frozen obligation and no gap', () => {
    const engine = new DecisionEngine();
    expect(engine.pepEnforce('indeterminate')).toEqual({
      allow: false,
      reason: 'E_INDETERMINATE_DENY',
      missing: [],
    });
    expect(engine.pepEnforce('deny')).toEqual({ allow: false, reason: 'E_POLICY_DENY', missing: [] });
    expect(engine.pepEnforce('permit')).toEqual({ allow: true, missing: [] });
    const compiled = engine.compilePolicySet({ id: 'p', rules: [permit()] });
    const decision = engine.evaluate(request(), compiled);
    const plan = engine.compileDecisionPlan(decision);
    expect(plan.decision).toBe('permit');
    expect(plan.digest).toBe(decision.requestDigest);
    expect(plan.obligations).toEqual([]);
    expect(plan.policyId).toBe('p');
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.obligations)).toBe(true);
    expect(plan.mask).toBeUndefined();
    expect(
      engine.compileDecisionPlan(decision, { requiredCapabilities: ['read'], available: ['read', 'write'] }),
    ).toMatchObject({ decision: 'permit' });
    expect(() =>
      engine.compileDecisionPlan(decision, { requiredCapabilities: ['read'], available: ['write'] }),
    ).toThrow('E_CAPABILITY_GAP: read');
    const withObligations = engine.compileDecisionPlan({
      decision: 'permit',
      obligations: ['notify-owner'],
      advice: [],
      policyId: 'p',
      requestDigest: decision.requestDigest,
    });
    expect(withObligations.obligations).toEqual(['notify-owner']);
    expect(Object.isFrozen(withObligations.obligations)).toBe(true);
    // An all-denied or unmatched set stays deny, and no rule match is permit.
    expect(decide(permit(), { ...request(), action: 'other' })).toBe('deny');
    const denyRule: PolicyRule = { effect: 'deny', subjectMatch: {}, actionMatch: 'record:read' };
    expect(decide(denyRule, request())).toBe('deny');
    const indeterminateRule: PolicyRule = { effect: 'indeterminate', subjectMatch: {}, actionMatch: 'record:read' };
    expect(decide(indeterminateRule, request())).toBe('indeterminate');
    // Subject match narrows by id, type and tenant.
    const withTenant: PolicyRule = {
      effect: 'permit',
      subjectMatch: { tenant: 'tenant-1' },
      actionMatch: 'record:read',
    };
    expect(decide(withTenant, request({ tenant: 'tenant-1' }))).toBe('permit');
    expect(decide(withTenant, request({ tenant: 'tenant-2' }))).toBe('deny');
    expect(decide(withTenant, request())).toBe('deny');
    // A rule that names no tenant still matches a principal that carries one.
    expect(decide(permit(), request({ tenant: 'tenant-1' }))).toBe('permit');
    const withId: PolicyRule = { effect: 'permit', subjectMatch: { id: 'alice' }, actionMatch: 'record:read' };
    expect(decide(withId, request({ id: 'alice' }))).toBe('permit');
    expect(decide(withId, request({ id: 'bob' }))).toBe('deny');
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
    'subject.letters': ['a', 'b'],
    'subject.single': ['a'],
    'subject.code': { 0: 1, 1: 2 },
    'subject.digits': '123',
    'subject.ab': 'ab',
    'subject.empty': {},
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
    // An array and a non-array with the same key-looking shape are never equal.
    expect(evaluateConditionTree({ eq: ['subject.letters', 'ab'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.letters', { 0: 'a', 1: 'b' }] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: [{ 0: 'a', 1: 'b' }, 'subject.letters'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.code', [1, 2]] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: [{ team: 'finance' }, 'subject.department'] }, isReference, read)).toBe(false);
    // Length, null, primitive and array-versus-object boundaries are never equal.
    expect(evaluateConditionTree({ eq: ['subject.single', ['a', 'b']] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.array', [1, 2, 3, 4]] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.count', 6] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.letters', { 0: 'a', 1: 'b', length: 2 }] }, isReference, read)).toBe(
      false,
    );
    expect(evaluateConditionTree({ eq: ['subject.null', 'subject.object'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.object', 'subject.null'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.ab', { 0: 'a', 1: 'b' }] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.count', {}] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.empty', 5] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ eq: ['subject.count', 6] }, isReference, read)).toBe(false);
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
    expect(evaluateConditionTree({ lte: ['subject.count', 5, 6] } as unknown as Condition, isReference, read)).toBe(
      false,
    );
    expect(evaluateConditionTree({ gt: ['subject.count', 5, 6] } as unknown as Condition, isReference, read)).toBe(
      false,
    );
    expect(evaluateConditionTree({ gte: ['subject.count', 5, 6] } as unknown as Condition, isReference, read)).toBe(
      false,
    );
    expect(evaluateConditionTree({ ne: 'subject.text' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ ne: ['subject.text'] } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ in: 'subject.text' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ nin: 'subject.text' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ prefix: 'subject.text' } as unknown as Condition, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ prefix: ['subject.text', 5] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ exists: 5 } as unknown as Condition, isReference, read)).toBe(false);
    expect(
      evaluateConditionTree({ exists: 'subject.mfa' }, isReference, (ref) => (ref === 'subject.mfa' ? undefined : 1)),
    ).toBe(false);
    expect(
      evaluateConditionTree({ exists: 'subject.mfa' }, isReference, (ref) =>
        ref === 'subject.mfa' ? null : undefined,
      ),
    ).toBe(true);
    // A permissive resolver cannot make a non-string exist or be a reference.
    const anyReference = () => true;
    expect(evaluateConditionTree({ exists: 5 } as unknown as Condition, anyReference, () => 1)).toBe(false);
    // An array or function carrying a named operator property is still not a plain condition object.
    const arrayWithOperator: unknown[] = [];
    (arrayWithOperator as unknown as Record<string, unknown>)['all'] = [{ exists: 'subject.mfa' }];
    expect(evaluateConditionTree(arrayWithOperator as unknown as Condition, isReference, read)).toBe(false);
    const arrayWithEq: unknown[] = [];
    (arrayWithEq as unknown as Record<string, unknown>)['eq'] = ['subject.text', 'prefix-value'];
    expect(evaluateConditionTree(arrayWithEq as unknown as Condition, isReference, read)).toBe(false);
    const functionWithEq = Object.assign(() => undefined, { eq: ['subject.text', 'prefix-value'] });
    expect(evaluateConditionTree(functionWithEq as unknown as Condition, isReference, read)).toBe(false);
    // A non-array whose iterable characters look like a pair is still malformed.
    const permissive = () => true;
    const doubleB = () => 'b';
    expect(evaluateConditionTree({ eq: 'ab' } as unknown as Condition, permissive, doubleB)).toBe(false);
    expect(
      evaluateConditionTree(
        { eq: ['subject.text', 'prefix-value', 'extra'] } as unknown as Condition,
        isReference,
        read,
      ),
    ).toBe(false);
    expect(evaluateConditionTree({ eq: null } as unknown as Condition, isReference, read)).toBe(false);
  });

  it('evaluates membership and ordering over scalars and arrays', () => {
    expect(evaluateConditionTree({ in: ['subject.list', ['b', 'c']] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ in: ['subject.list', ['c']] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ nin: ['subject.list', ['c']] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ nin: ['subject.text', ['other']] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ nin: ['subject.text', ['prefix-value']] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ prefix: ['subject.text', 'prefix'] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ prefix: ['subject.count', 'prefix'] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ prefix: ['subject.digits', 1] }, isReference, read)).toBe(false);
    expect(evaluateConditionTree({ lte: ['subject.count', 5] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ gt: ['subject.count', 4] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ gte: ['subject.count', 5] }, isReference, read)).toBe(true);
    expect(evaluateConditionTree({ lt: ['subject.count', 5] }, isReference, read)).toBe(false);
  });
});
