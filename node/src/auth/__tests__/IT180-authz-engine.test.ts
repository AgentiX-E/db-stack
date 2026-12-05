import { describe, it, expect } from 'vitest';
import {
  AuthZEngine,
  type AuthZPrincipal,
  type AuthZResource,
  type AuthZRule,
  type IAuthZRuleSource,
  type IAuthZContextSource,
} from '../AuthZEngine.js';

/** Real, Map-backed policy catalogue supplied by the host. */
class MapRuleSource implements IAuthZRuleSource {
  readonly calls: Array<{ principal: AuthZPrincipal; action: string; resource: AuthZResource }> = [];

  constructor(private readonly store: Map<string, AuthZRule[]>) {}

  rules(principal: AuthZPrincipal, action: string, resource: AuthZResource): AuthZRule[] | undefined {
    this.calls.push({ principal, action, resource });
    return this.store.get(`${principal.id}|${action}|${resource.kind}`);
  }
}

/** A host source that fails loudly if consulted; used to verify validation order. */
class ExplodingRuleSource implements IAuthZRuleSource {
  rules(): AuthZRule[] | undefined {
    throw new Error('Rule source must not be consulted before identity validation');
  }
}

/** Real, Map-backed conditional context supplied by the host. */
class MapContextSource implements IAuthZContextSource {
  constructor(private readonly store: Map<string, string>) {}

  get(key: string): string | undefined {
    return this.store.get(key);
  }
}

function makePrincipal(overrides: Partial<AuthZPrincipal> = {}): AuthZPrincipal {
  return { id: 'user-1', roles: ['reader'], ...overrides };
}

function makeResource(overrides: Partial<AuthZResource> = {}): AuthZResource {
  return { kind: 'document', id: 'doc-1', attributes: { owner: 'user-1' }, ...overrides };
}

function makeRule(overrides: Partial<AuthZRule> = {}): AuthZRule {
  return { role: 'reader', action: 'read', resourceKind: 'document', decision: 'allow', ...overrides };
}

function sourceWith(key: string, rules: AuthZRule[]): MapRuleSource {
  return new MapRuleSource(new Map<string, AuthZRule[]>([[key, rules]]));
}

describe('AuthZEngine default-deny behaviour', () => {
  it('denies with E_NO_POLICY when no rule source is injected', () => {
    const engine = new AuthZEngine();
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_POLICY',
    });
  });

  it('denies with E_NO_POLICY when the rule source returns undefined', () => {
    const engine = new AuthZEngine(new MapRuleSource(new Map<string, AuthZRule[]>()));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_POLICY',
    });
  });

  it('denies with E_NO_IDENTITY when the principal id is empty', () => {
    const engine = new AuthZEngine(sourceWith('|read|document', [makeRule()]));
    expect(engine.evaluate(makePrincipal({ id: '' }), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_IDENTITY',
    });
  });

  it('denies with E_NO_IDENTITY when the principal id is undefined', () => {
    const engine = new AuthZEngine(sourceWith('|read|document', [makeRule()]));
    const principal = makePrincipal();
    principal.id = undefined as unknown as string;
    expect(engine.evaluate(principal, 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_IDENTITY',
    });
  });

  it('denies with E_NO_IDENTITY when the principal itself is absent', () => {
    const engine = new AuthZEngine(sourceWith('|read|document', [makeRule()]));
    expect(engine.evaluate(undefined as unknown as AuthZPrincipal, 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_IDENTITY',
    });
  });

  it('denies with E_EMPTY_ROLE when the principal has no roles', () => {
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [makeRule()]));
    expect(engine.evaluate(makePrincipal({ roles: [] }), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_EMPTY_ROLE',
    });
  });

  it('denies with E_EMPTY_ROLE when the roles list is undefined', () => {
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [makeRule()]));
    const principal = makePrincipal();
    principal.roles = undefined as unknown as string[];
    expect(engine.evaluate(principal, 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_EMPTY_ROLE',
    });
  });

  it('validates identity before consulting the rule source', () => {
    const source = new ExplodingRuleSource();
    const engine = new AuthZEngine(source);
    expect(engine.evaluate(makePrincipal({ id: '' }), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_IDENTITY',
    });
    expect(engine.evaluate(makePrincipal({ roles: [] }), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_EMPTY_ROLE',
    });
  });

  it('allows a matching rule and returns the original rule object', () => {
    const rule = makeRule();
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [rule]));
    const verdict = engine.evaluate(makePrincipal(), 'read', makeResource());
    expect(verdict).toEqual({ allowed: true, reason: 'ALLOWED', matchedRule: rule });
    expect(verdict.matchedRule).toBe(rule);
  });

  it('lets deny rules override allow rules, even with multiple denies', () => {
    const allow = makeRule();
    const firstDeny = makeRule({ decision: 'deny' });
    const secondDeny = makeRule({ role: 'reader', decision: 'deny' });
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [allow, firstDeny, secondDeny]));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_POLICY_DENY',
    });
  });

  it('denies with E_NO_POLICY when the action does not match', () => {
    const engine = new AuthZEngine(sourceWith('user-1|write|document', [makeRule()]));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_POLICY',
    });
  });

  it('denies with E_NO_POLICY when the resource kind does not match', () => {
    const engine = new AuthZEngine(sourceWith('user-1|read|table', [makeRule()]));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_POLICY',
    });
  });

  it('denies with E_NO_POLICY when the rule role is not held by the principal', () => {
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [makeRule({ role: 'admin' })]));
    expect(engine.evaluate(makePrincipal({ roles: ['reader'] }), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_NO_POLICY',
    });
  });
});

describe('AuthZEngine conditional context behaviour', () => {
  it('allows a conditional rule when every required context key has a value', () => {
    const rule = makeRule({ requiresContext: ['tenant', 'region'] });
    const engine = new AuthZEngine(
      sourceWith('user-1|read|document', [rule]),
      new MapContextSource(
        new Map<string, string>([
          ['tenant', 'acme'],
          ['region', 'eu-west'],
        ]),
      ),
    );
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: true,
      reason: 'ALLOWED',
      matchedRule: rule,
    });
  });

  it('denies with E_CONTEXT_MISSING when a required context key is absent', () => {
    const engine = new AuthZEngine(
      sourceWith('user-1|read|document', [makeRule({ requiresContext: ['tenant'] })]),
      new MapContextSource(new Map<string, string>([['region', 'eu-west']])),
    );
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_CONTEXT_MISSING',
    });
  });

  it('denies with E_CONTEXT_MISSING when a required context value is empty', () => {
    const engine = new AuthZEngine(
      sourceWith('user-1|read|document', [makeRule({ requiresContext: ['tenant'] })]),
      new MapContextSource(new Map<string, string>([['tenant', '']])),
    );
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_CONTEXT_MISSING',
    });
  });

  it('denies with E_CONTEXT_MISSING when one of several context keys is missing', () => {
    const engine = new AuthZEngine(
      sourceWith('user-1|read|document', [makeRule({ requiresContext: ['tenant', 'region'] })]),
      new MapContextSource(new Map<string, string>([['tenant', 'acme']])),
    );
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_CONTEXT_MISSING',
    });
  });

  it('denies with E_CONTEXT_MISSING when the context port is absent for a conditional rule', () => {
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [makeRule({ requiresContext: ['tenant'] })]));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_CONTEXT_MISSING',
    });
  });

  it('allows an unconditional rule even when the context port is absent', () => {
    const rule = makeRule();
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [rule]));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: true,
      reason: 'ALLOWED',
      matchedRule: rule,
    });
  });

  it('treats an empty requiresContext list as unconditional', () => {
    const rule = makeRule({ requiresContext: [] });
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [rule]));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: true,
      reason: 'ALLOWED',
      matchedRule: rule,
    });
  });

  it('skips an ineligible conditional rule and grants access via a later unconditional rule', () => {
    const conditional = makeRule({ requiresContext: ['tenant'] });
    const unconditional = makeRule({ role: 'reader' });
    const engine = new AuthZEngine(
      sourceWith('user-1|read|document', [conditional, unconditional]),
      new MapContextSource(new Map<string, string>()),
    );
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: true,
      reason: 'ALLOWED',
      matchedRule: unconditional,
    });
  });

  it('still denies on a matching deny rule when another allow rule lacks required context', () => {
    const engine = new AuthZEngine(
      sourceWith('user-1|read|document', [makeRule({ requiresContext: ['tenant'] }), makeRule({ decision: 'deny' })]),
      new MapContextSource(new Map<string, string>()),
    );
    expect(engine.evaluate(makePrincipal(), 'read', makeResource())).toEqual({
      allowed: false,
      reason: 'E_POLICY_DENY',
    });
  });
});

describe('AuthZEngine selection stability and immutability', () => {
  it('selects the first eligible allow rule in input order', () => {
    const first = makeRule();
    const second = makeRule();
    const third = makeRule();
    const engine = new AuthZEngine(sourceWith('user-1|read|document', [first, second, third]));
    expect(engine.evaluate(makePrincipal(), 'read', makeResource()).matchedRule).toBe(first);
  });

  it('does not mutate principal, resource, or rule arrays during evaluation', () => {
    const principal = makePrincipal({ roles: ['reader', 'auditor'] });
    const resource = makeResource();
    const rules = [makeRule(), makeRule({ requiresContext: ['tenant'] })];
    const ruleSource = sourceWith('user-1|read|document', rules);
    const principalRolesBefore = [...principal.roles];
    const resourceAttributesBefore = { ...resource.attributes };
    const rulesBefore = [...rules];
    const rulesReference = ruleSource.rules(principal, 'read', resource);
    const engine = new AuthZEngine(ruleSource);

    engine.evaluate(principal, 'read', resource);

    expect(principal.roles).toEqual(principalRolesBefore);
    expect(principal).toEqual({ id: 'user-1', roles: principalRolesBefore });
    expect(resource.attributes).toEqual(resourceAttributesBefore);
    expect(resource).toEqual({ kind: 'document', id: 'doc-1', attributes: resourceAttributesBefore });
    expect(rules).toEqual(rulesBefore);
    expect(ruleSource.rules(principal, 'read', resource)).toBe(rulesReference);
  });
});
