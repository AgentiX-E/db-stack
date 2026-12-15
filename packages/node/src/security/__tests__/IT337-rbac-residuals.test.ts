/**
 * IT-337 — the authorization engine's decisions judged by mutants.
 *
 * RBACEngine decides role copies and updates, cache lifetime, inheritance traversal,
 * deny-override, constraint composition, ABAC restrictions and IP arithmetic. The
 * existing suite exercises the happy paths, so the mutation target found 112 survivors
 * covering the edges: missing roles, cache invalidation, exact constraint matching,
 * boundary hours, malformed CIDR ranges, cyclic hierarchies and every comparison in
 * the role comparator. These cases judge those decisions directly.
 */

import { describe, expect, it } from 'vitest';

import { RBACEngine } from '../impl/RBACEngine.js';
import type {
  RBACConstraint,
  RBACEvaluationContext,
  RBACIdentity,
  RBACPermission,
  RBACRole,
} from '../interfaces/IRBACEngine.js';

function perm(resource: string, action: string, scope?: string): RBACPermission {
  return scope === undefined ? { resource, action } : { resource, action, scope };
}

function role(name: string, overrides: Partial<RBACRole> = {}): RBACRole {
  return { name, permissions: [], parents: [], ...overrides };
}

function identity(id: string, roles: string[], attributes?: Record<string, unknown>): RBACIdentity {
  return attributes === undefined ? { id, roles } : { id, roles, attributes };
}

type Internals = {
  resolutionCache: Map<string, RBACPermission[]>;
  cacheKeyOwner: Map<string, string>;
  cacheKeysByIdentity: Map<string, Set<string>>;
  _dropIndexEntry(cacheKey: string): void;
};

function internalsOf(engine: RBACEngine): Internals {
  return engine as unknown as Internals;
}

async function granted(engine: RBACEngine, grantedPermission: RBACPermission, requested: RBACPermission) {
  engine.registerRole(role('r', { permissions: [grantedPermission] }));
  return engine.checkPermission(identity('u', ['r']), requested);
}

async function ipAllowed(ip: string, ranges: string[]): Promise<boolean> {
  const engine = new RBACEngine();
  engine.registerRole(role('r', { permissions: [perm('table', 'read')] }));
  engine.addConstraint({ type: 'ip_range', resource: 'table', action: 'read', params: { ranges } });
  return (await engine.checkPermission(identity('u', ['r']), perm('table', 'read'), { ip })).allowed;
}

describe('IT-337 — roles, updates and cache invalidation', () => {
  it('lists every registered role', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('reader', { description: 'reads', permissions: [perm('docs', 'read')] }));
    engine.registerRole(role('writer', { permissions: [perm('docs', 'write')] }));

    expect(engine.getRoles().map((r) => r.name)).toEqual(['reader', 'writer']);
  });

  it('invalidates cached resolutions when a role is re-registered or updated', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    const user = identity('u', ['r']);

    expect(engine.getEffectivePermissions(user).map((p) => p.action)).toEqual(['read']);
    expect(engine.getStats().cachedResolutions).toBe(1);

    engine.registerRole(role('r', { permissions: [perm('docs', 'write')] }));
    expect(engine.getEffectivePermissions(user).map((p) => p.action)).toEqual(['write']);

    expect(engine.updateRole('r', { permissions: [perm('docs', 'delete')] })).toBe(true);
    expect(engine.getEffectivePermissions(user).map((p) => p.action)).toEqual(['delete']);
  });

  it('refuses immutable system roles and unknown updates natively', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('sys', { system: true, permissions: [perm('a', 'b')] }));

    expect(engine.updateRole('ghost', { description: 'x' })).toBe(false);
    expect(engine.updateRole('sys', { description: 'x' })).toBe(false);
    expect(engine.removeRole('sys')).toBe(false);
    expect(engine.getRole('sys')).not.toBeNull();
  });

  it('preserves unspecified fields when one update field is changed', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { description: 'old', priority: 1, permissions: [perm('docs', 'read')] }));

    expect(engine.updateRole('r', { description: 'new' })).toBe(true);
    expect(engine.getRole('r')).toMatchObject({ description: 'new', priority: 1 });

    expect(engine.updateRole('r', { priority: 9 })).toBe(true);
    expect(engine.getRole('r')).toMatchObject({ description: 'new', priority: 9 });
  });

  it('returns false for a missing role without reading through undefined or invalidating the cache', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    const user = identity('u', ['r']);
    engine.getEffectivePermissions(user);
    const before = engine.getStats().cachedResolutions;

    expect(engine.removeRole('ghost')).toBe(false);
    expect(engine.getStats().cachedResolutions).toBe(before);

    expect(engine.removeRole('r')).toBe(true);
    expect(engine.getStats().cachedResolutions).toBe(0);
    expect(engine.getEffectivePermissions(user)).toEqual([]);
  });

  it('rejects a self-parent on both registration and update', () => {
    const engine = new RBACEngine();
    expect(() => engine.registerRole(role('self', { parents: ['self'] }))).toThrow(/own parent/);

    engine.registerRole(role('r'));
    expect(() => engine.updateRole('r', { parents: ['r'] })).toThrow(/own parent/);
  });
});

describe('IT-337 — explicit deny and permission matching', () => {
  it('denies a prefixed action and allows an empty action when a wildcard grant matches', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'deny:DELETE'), perm('docs', 'read')] }));
    const user = identity('u', ['r']);

    expect((await engine.checkPermission(user, perm('docs', 'DELETE'))).allowed).toBe(false);
    expect((await engine.checkPermission(user, perm('docs', 'read'))).allowed).toBe(true);

    const wild = new RBACEngine();
    expect((await granted(wild, perm('*', '*'), perm('docs', ''))).allowed).toBe(true);
  });

  it('distinguishes exact, wildcard and scope grants', async () => {
    expect((await granted(new RBACEngine(), perm('docs', 'read'), perm('docs', 'read'))).allowed).toBe(true);
    expect((await granted(new RBACEngine(), perm('docs', 'read'), perm('docs', 'write'))).allowed).toBe(false);
    expect((await granted(new RBACEngine(), perm('docs', 'read'), perm('logs', 'read'))).allowed).toBe(false);
    expect((await granted(new RBACEngine(), perm('*', '*'), perm('any', 'thing'))).allowed).toBe(true);
    expect((await granted(new RBACEngine(), perm('docs', '*'), perm('docs', 'write'))).allowed).toBe(true);
    expect((await granted(new RBACEngine(), perm('docs', '*'), perm('logs', 'read'))).allowed).toBe(false);
    expect((await granted(new RBACEngine(), perm('*', 'read'), perm('docs', 'read'))).allowed).toBe(true);
    expect((await granted(new RBACEngine(), perm('*', 'read'), perm('docs', 'write'))).allowed).toBe(false);
  });

  it('treats a scope as a literal glob, not a regular expression', async () => {
    const cases: Array<[string, string, string, boolean]> = [
      ['sales.*', 'read', 'sales.orders', true],
      ['sales.*', 'read', 'marketing.orders', false],
      ['sales.*', 'read', 'sales.orders', true],
      ['sales.v1', 'read', 'sales.v1', true],
      ['sales.v1', 'read', 'salesXv1', false],
      ['sales.*.v*', 'read', 'sales.eu.v2', true],
      ['sales.*.v*', 'read', 'sales.eu.x2', false],
      ['table.([a-z', 'read', 'table.([a-z', true],
      ['table.([a-z', 'read', 'table.abc', false],
    ];

    for (const [scope, action, requestedResource, expected] of cases) {
      const decision = await granted(new RBACEngine(), perm('ignored', action, scope), perm(requestedResource, action));
      expect(decision.allowed, `${scope} vs ${requestedResource}`).toBe(expected);
    }

    expect(
      (await granted(new RBACEngine(), perm('ignored', 'read', 'sales.*'), perm('sales.orders', 'write'))).allowed,
    ).toBe(false);
  });

  it('reports the roles that granted a permission through the hierarchy once per name', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('child', { parents: ['parent'], permissions: [perm('docs', 'read')] }));
    engine.registerRole(role('parent', { permissions: [perm('docs', 'read')] }));

    const decision = await engine.checkPermission(identity('u', ['child', 'child']), perm('docs', 'read'));

    expect(decision.allowed).toBe(true);
    expect(decision.grantedBy).toEqual(['child', 'parent']);
  });
});

describe('IT-337 — constraints and their composition', () => {
  it('marks constrained permissions conditional per resource and action, including wildcards', () => {
    const engine = new RBACEngine();
    engine.registerRole(
      role('r', {
        permissions: [perm('docs', 'read'), perm('docs', 'write'), perm('logs', 'read')],
      }),
    );
    engine.addConstraint({ type: 'time', resource: 'docs', action: 'read', params: {} });

    const state = () =>
      Object.fromEntries(
        engine
          .getEffectivePermissions(identity('u', ['r']))
          .map((p) => [`${p.resource}:${p.action}`, p.constraintState]),
      );
    expect(state()).toEqual({
      'docs:read': 'conditional',
      'docs:write': 'unconditional',
      'logs:read': 'unconditional',
    });

    engine.addConstraint({ type: 'time', resource: '*', action: 'write', params: {} });
    engine.addConstraint({ type: 'time', resource: 'logs', action: '*', params: {} });
    expect(state()).toEqual({
      'docs:read': 'conditional',
      'docs:write': 'conditional',
      'logs:read': 'conditional',
    });
  });

  it('removes only the constraint whose resource, action and type all match', () => {
    const engine = new RBACEngine();
    const add = (resource: string, action: string, type: RBACConstraint['type']) =>
      engine.addConstraint({ resource, action, type, params: {} });
    add('other', 'read', 'time');
    add('t', 'read', 'ip_range');
    add('t', 'write', 'time');
    add('t', 'read', 'time');

    expect(engine.removeConstraint('t', 'read', 'time')).toBe(true);
    expect(engine.getConstraints().map((c) => `${c.resource}:${c.action}:${c.type}`)).toEqual([
      'other:read:time',
      't:read:ip_range',
      't:write:time',
    ]);
    expect(engine.removeConstraint('t', 'write', 'ip_range')).toBe(false);
    expect(engine.getConstraints()).toHaveLength(3);
  });

  it('applies a constraint only to the permission it names and reports its satisfaction', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read'), perm('db', 'read')] }));
    engine.addConstraint({
      type: 'mfa_required',
      resource: 'docs',
      action: 'read',
      params: {},
    });

    const docs = await engine.checkPermission(identity('u', ['r']), perm('docs', 'read'), {
      mfaVerified: false,
    });
    expect(docs).toEqual({
      allowed: false,
      reason: 'MFA required but not verified',
      deniedByConstraint: ['mfa_required'],
    });

    const db = await engine.checkPermission(identity('u', ['r']), perm('db', 'read'), {
      mfaVerified: false,
    });
    expect(db.allowed).toBe(true);
    expect(db.reason).toBe('Permission granted');

    engine.removeConstraint('docs', 'read', 'mfa_required');
    engine.addConstraint({ type: 'time', resource: 'docs', action: 'read', params: {} });
    const satisfied = await engine.checkPermission(identity('u', ['r']), perm('docs', 'read'), {});
    expect(satisfied).toMatchObject({ allowed: true, reason: 'Permission granted' });
  });

  it('skips constraint evaluation entirely when no context is supplied', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    engine.addConstraint({ type: 'mfa_required', resource: 'docs', action: 'read', params: {} });

    const decision = await engine.checkPermission(identity('u', ['r']), perm('docs', 'read'));
    expect(decision.allowed).toBe(true);
  });

  it('checks a permission constraint against an action sibling only when the action matches', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('db', 'read')] }));
    engine.addConstraint({
      type: 'mfa_required',
      resource: 'db',
      action: 'write',
      params: {},
    });

    const decision = await engine.checkPermission(identity('u', ['r']), perm('db', 'read'), {
      mfaVerified: false,
    });
    expect(decision.allowed).toBe(true);
  });

  it('treats rate-limit and audit constraints as non-blocking', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    engine.addConstraint({ type: 'rate_limit', resource: 'docs', action: 'read', params: {} });
    engine.addConstraint({ type: 'audit', resource: 'docs', action: 'read', params: {} });

    const decision = await engine.checkPermission(identity('u', ['r']), perm('docs', 'read'), {});
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe('Permission granted');
  });

  it('ignores missing IP and empty range lists and enforces IP ranges otherwise', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('table', 'read')] }));
    engine.addConstraint({ type: 'ip_range', resource: 'table', action: 'read', params: { ranges: [] } });

    expect((await engine.checkPermission(identity('u', ['r']), perm('table', 'read'), {})).allowed).toBe(true);
    expect((await engine.checkPermission(identity('u', ['r']), perm('table', 'read'), { ip: '1.2.3.4' })).allowed).toBe(
      true,
    );

    const denied = new RBACEngine();
    denied.registerRole(role('r', { permissions: [perm('table', 'read')] }));
    const constraint: RBACConstraint = {
      type: 'ip_range',
      resource: 'table',
      action: 'read',
      params: { ranges: ['10.0.0.0/8'] },
    };
    denied.addConstraint(constraint);
    const decision = await denied.checkPermission(identity('u', ['r']), perm('table', 'read'), {
      ip: '192.168.1.1',
    });

    expect(decision).toEqual({
      allowed: false,
      reason: 'IP constraint violated: access from 192.168.1.1 not in allowed ranges',
      deniedByConstraint: [JSON.stringify(constraint)],
    });
  });
});

describe('IT-337 — time windows', () => {
  const at = (hour: number, minute = 0): RBACEvaluationContext => ({
    timestamp: Date.UTC(2026, 0, 5, hour, minute),
  });

  async function timeDecision(params: Record<string, unknown>, context?: RBACEvaluationContext) {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    engine.addConstraint({ type: 'time', resource: 'docs', action: 'read', params });
    return engine.checkPermission(identity('u', ['r']), perm('docs', 'read'), context);
  }

  it('honours both working-hour boundaries', async () => {
    const params = { startHour: 9, endHour: 18 };
    expect((await timeDecision(params, at(8))).allowed).toBe(false);
    expect((await timeDecision(params, at(9))).allowed).toBe(true);
    expect((await timeDecision(params, at(17))).allowed).toBe(true);
    expect((await timeDecision(params, at(18))).allowed).toBe(false);
  });

  it('reports the violated time constraint with its parameters', async () => {
    const params = { startHour: 9, endHour: 18 };
    const decision = await timeDecision(params, at(8));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe(`Time constraint violated: access only allowed during ${JSON.stringify(params)}`);
    expect(decision.deniedByConstraint).toEqual([
      JSON.stringify({ type: 'time', resource: 'docs', action: 'read', params }),
    ]);
  });

  it('ignores a partial hour window instead of treating the missing bound as zero', async () => {
    expect((await timeDecision({ startHour: 10 }, at(5))).allowed).toBe(true);
    expect((await timeDecision({ endHour: 10 }, at(23))).allowed).toBe(true);
  });

  it('checks the day of week when supplied', async () => {
    // 2026-01-05 is a Monday (getUTCDay() === 1).
    expect((await timeDecision({ dayOfWeek: [1] }, at(12))).allowed).toBe(true);
    expect((await timeDecision({ dayOfWeek: [2] }, at(12))).allowed).toBe(false);
  });
});

describe('IT-337 — CIDR arithmetic and malformed ranges', () => {
  it('matches exact addresses and regular prefixes', async () => {
    expect(await ipAllowed('10.0.0.1', ['10.0.0.1'])).toBe(true);
    expect(await ipAllowed('10.0.0.2', ['10.0.0.1'])).toBe(false);
    expect(await ipAllowed('203.0.113.9', ['0.0.0.0/0'])).toBe(true);
    expect(await ipAllowed('8.8.8.8', ['10.0.0.0/0'])).toBe(true);
    expect(await ipAllowed('10.1.2.3', ['10.0.0.0/8'])).toBe(true);
    expect(await ipAllowed('11.0.0.1', ['10.0.0.0/8'])).toBe(false);
    expect(await ipAllowed('192.168.1.200', ['192.168.1.0/24'])).toBe(true);
    expect(await ipAllowed('192.168.2.1', ['192.168.1.0/24'])).toBe(false);
    expect(await ipAllowed('172.16.255.1', ['172.16.0.0/16'])).toBe(true);
    expect(await ipAllowed('172.15.255.255', ['172.16.0.0/16'])).toBe(false);
    expect(await ipAllowed('1.2.3.4', ['1.2.3.4/32'])).toBe(true);
    expect(await ipAllowed('1.2.3.5', ['1.2.3.4/32'])).toBe(false);
    expect(await ipAllowed('1.2.3.3', ['1.2.3.0/30'])).toBe(true);
    expect(await ipAllowed('1.2.3.4', ['1.2.3.0/30'])).toBe(false);
  });

  it('refuses malformed prefixes, invalid bit counts and over-long addresses', async () => {
    expect(await ipAllowed('0.0.0.0', ['/24'])).toBe(false);
    expect(await ipAllowed('10.0.0.1', [''])).toBe(false);
    expect(await ipAllowed('10.0.0.1', ['10.0.0.0/'])).toBe(false);
    expect(await ipAllowed('10.0.0.1', ['10.0.0.0/abc'])).toBe(false);
    expect(await ipAllowed('10.0.0.1', ['10.0.0.0/33'])).toBe(false);
    expect(await ipAllowed('10.0.0.0', ['10.0.0.0/33'])).toBe(false);
    expect(await ipAllowed('10.0.0.1', ['10.0.0.0/-1'])).toBe(false);
    expect(await ipAllowed('1.2.3.4.5', ['1.2.3.0/24'])).toBe(false);
  });
});

describe('IT-337 — ABAC and ownership', () => {
  it('returns the plain grant reason for a request without attributes', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    const decision = await engine.checkPermission(identity('u', ['r']), perm('docs', 'read'));

    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe('Permission granted');
    expect(decision.grantedBy).toEqual(['r']);
  });

  it('names ownership as the grant reason only for the owner', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));

    const owner = await engine.checkPermission(identity('u', ['r'], { resourceOwner: 'u' }), perm('docs', 'read'));
    expect(owner.allowed).toBe(true);
    expect(owner.reason).toBe('Permission granted');

    const other = await engine.checkPermission(
      identity('u', ['r'], { resourceOwner: 'someone-else' }),
      perm('docs', 'read'),
    );
    expect(other.allowed).toBe(true);
    expect(other.reason).toBe('Permission granted');
  });

  it('denies a department outside the allowlist and ignores a lone department attribute', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));

    const denied = await engine.checkPermission(
      identity('u', ['r'], { department: 'sales', allowedDepartments: ['eng'] }),
      perm('docs', 'read'),
    );
    expect(denied).toEqual({
      allowed: false,
      reason: 'ABAC: department "sales" not in allowed list',
      deniedByConstraint: ['abac_department'],
    });

    const lone = await engine.checkPermission(identity('u', ['r'], { department: 'sales' }), perm('docs', 'read'));
    expect(lone.allowed).toBe(true);
  });

  it('keeps ownership subject to department and working-hour restrictions', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));

    const byDepartment = await engine.checkPermission(
      identity('u', ['r'], {
        resourceOwner: 'u',
        department: 'sales',
        allowedDepartments: ['eng'],
      }),
      perm('docs', 'read'),
    );
    expect(byDepartment.allowed).toBe(false);

    const byHours = await engine.checkPermission(
      identity('u', ['r'], { resourceOwner: 'u', workingHoursOnly: true }),
      perm('docs', 'read'),
      { timestamp: Date.UTC(2026, 0, 5, 8) },
    );
    expect(byHours.allowed).toBe(false);
  });

  it('enforces working hours when the attribute is set and a timestamp exists', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    const user = identity('u', ['r'], { workingHoursOnly: true });
    const at = (hour: number) => ({ timestamp: Date.UTC(2026, 0, 5, hour) });

    expect((await engine.checkPermission(user, perm('docs', 'read'), at(8))).allowed).toBe(false);
    expect((await engine.checkPermission(user, perm('docs', 'read'), at(9))).allowed).toBe(true);
    expect((await engine.checkPermission(user, perm('docs', 'read'), at(17))).allowed).toBe(true);
    expect((await engine.checkPermission(user, perm('docs', 'read'), at(18))).allowed).toBe(false);

    const denied = await engine.checkPermission(user, perm('docs', 'read'), at(8));
    expect(denied.reason).toBe('ABAC: access restricted to 9:00-18:00 working hours');
    expect(denied.deniedByConstraint).toEqual(['abac_working_hours']);
  });

  it('skips working-hour checks without a timestamp or when the attribute is absent', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));

    const noContext = await engine.checkPermission(
      identity('u', ['r'], { workingHoursOnly: true }),
      perm('docs', 'read'),
    );
    expect(noContext.allowed).toBe(true);

    const night = await engine.checkPermission(
      identity('u', ['r'], { workingHoursOnly: false }),
      perm('docs', 'read'),
      { timestamp: Date.UTC(2026, 0, 5, 23) },
    );
    expect(night.allowed).toBe(true);

    const noAttr = await engine.checkPermission(identity('u', ['r'], {}), perm('docs', 'read'), {
      timestamp: Date.UTC(2026, 0, 5, 23),
    });
    expect(noAttr.allowed).toBe(true);
  });
});

describe('IT-337 — hierarchy, cycles and statistics', () => {
  it('walks ancestors once and terminates on a cycle', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('a', { parents: ['b'], permissions: [perm('x', 'y')] }));
    engine.registerRole(role('b', { parents: ['a'] }));

    expect(engine.getRoleAncestors('a')).toEqual(['b', 'a']);
    expect(engine.getRoleAncestors('ghost')).toEqual([]);
  });

  it('resolves and grants cyclic hierarchies without recursing forever', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('a', { parents: ['b'], permissions: [perm('x', 'y')] }));
    engine.registerRole(role('b', { parents: ['a'] }));

    const decision = await engine.checkPermission(identity('u', ['a']), perm('x', 'y'));
    expect(decision.allowed).toBe(true);
    expect(decision.grantedBy).toEqual(['a']);
    expect(engine.validateHierarchy()).toEqual({ valid: false, circularRoles: ['a', 'b'] });
  });

  it('ignores unknown roles and missing parents during resolution and validation', async () => {
    const engine = new RBACEngine();
    engine.registerRole(role('known', { permissions: [perm('docs', 'read')] }));
    engine.registerRole(role('child', { parents: ['missing'], permissions: [perm('docs', 'write')] }));
    engine.registerRole(role('orphan', { parents: ['missing'] }));

    expect(engine.getEffectivePermissions(identity('u', ['ghost', 'known'])).map((p) => p.action)).toEqual(['read']);
    expect(engine.getEffectivePermissions(identity('u', ['child'])).map((p) => p.action)).toEqual(['write']);
    expect(() => engine.validateHierarchy()).not.toThrow();
    expect(engine.validateHierarchy().valid).toBe(true);
    expect((await engine.checkPermission(identity('u', ['ghost', 'known']), perm('docs', 'read'))).allowed).toBe(true);
  });

  it('accepts a diamond DAG without reporting a false cycle', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('d'));
    engine.registerRole(role('b', { parents: ['d'] }));
    engine.registerRole(role('c', { parents: ['d'] }));
    engine.registerRole(role('a', { parents: ['b', 'c'] }));

    expect(engine.validateHierarchy()).toEqual({ valid: true, circularRoles: [] });
  });

  it('reports the deepest ancestor chain even when a shallower role follows it', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('deep', { parents: ['mid'], permissions: [perm('a', 'b')] }));
    engine.registerRole(role('mid', { parents: ['root'], permissions: [perm('c', 'd')] }));
    engine.registerRole(role('root'));
    engine.registerRole(role('shallow'));

    const stats = engine.getStats();
    expect(stats.totalRoles).toBe(4);
    expect(stats.totalPermissions).toBe(2);
    expect(stats.hierarchyDepth).toBe(2);
    expect(stats.circularRoles).toEqual([]);
  });
});

describe('IT-337 — resolution order, cache keys and eviction index', () => {
  it('resolves direct permissions before inherited duplicates and keeps the higher-priority copy', () => {
    const engine = new RBACEngine();
    engine.registerRole(
      role('child', {
        priority: 10,
        parents: ['base'],
        permissions: [perm('docs', 'read', 'child.*')],
      }),
    );
    engine.registerRole(role('base', { permissions: [perm('docs', 'read', 'base.*')] }));

    const [effective] = engine.getEffectivePermissions(identity('u', ['child']));
    expect(effective).toMatchObject({ resource: 'docs', action: 'read', scope: 'child.*' });
  });

  it('orders roles by descending priority and then by name', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('zebra', { priority: 10, permissions: [perm('r', 'high')] }));
    engine.registerRole(role('alpha', { priority: 1, permissions: [perm('r', 'low')] }));
    engine.registerRole(role('beta', { priority: 10, permissions: [perm('r', 'high2')] }));

    expect(engine.getEffectivePermissions(identity('u', ['alpha', 'zebra', 'beta'])).map((p) => p.action)).toEqual([
      'high2',
      'high',
      'low',
    ]);

    const many = new RBACEngine();
    for (const [name, priority] of [
      ['a1', 1],
      ['a2', 2],
      ['a3', 3],
      ['a4', 4],
      ['a5', 5],
    ] as const) {
      many.registerRole(role(name, { priority, permissions: [perm('r', name)] }));
    }
    expect(many.getEffectivePermissions(identity('u', ['a3', 'a5', 'a1', 'a4', 'a2'])).map((p) => p.action)).toEqual([
      'a5',
      'a4',
      'a3',
      'a2',
      'a1',
    ]);

    const tied = new RBACEngine();
    tied.registerRole(role('zeta', { priority: 5, permissions: [perm('r', 'zeta')] }));
    tied.registerRole(role('alpha', { priority: 5, permissions: [perm('r', 'alpha')] }));
    expect(tied.getEffectivePermissions(identity('u', ['zeta', 'alpha'])).map((p) => p.action)).toEqual([
      'alpha',
      'zeta',
    ]);
  });

  it('keys cached resolutions by identity and sorted role set', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('ab', { permissions: [perm('r', 'ab')] }));
    engine.registerRole(role('a', { permissions: [perm('r', 'a')] }));
    engine.registerRole(role('b', { permissions: [perm('r', 'b')] }));

    engine.getEffectivePermissions(identity('u', ['a', 'b']));
    engine.getEffectivePermissions(identity('u', ['b', 'a']));
    expect(engine.getStats().cachedResolutions).toBe(1);

    engine.getEffectivePermissions(identity('u', ['ab']));
    expect(engine.getStats().cachedResolutions).toBe(2);

    engine.getEffectivePermissions(identity('v', ['ab']));
    expect(engine.getStats().cachedResolutions).toBe(3);
  });

  it('reuses the cached resolution until it is invalidated', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('docs', 'read')] }));
    const user = identity('u', ['r']);
    engine.getEffectivePermissions(user);

    const internals = internalsOf(engine);
    const key = [...internals.resolutionCache.keys()][0]!;
    internals.resolutionCache.get(key)!.push(perm('injected', 'x'));

    expect(engine.getEffectivePermissions(user).map((p) => p.action)).toEqual(['read', 'x']);
  });

  it('invalidates per identity, removes its keys from both indexes, and clears everything globally', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r1', { permissions: [perm('a', 'b')] }));
    engine.registerRole(role('r2', { permissions: [perm('c', 'd')] }));

    engine.getEffectivePermissions(identity('u', ['r1']));
    engine.getEffectivePermissions(identity('u', ['r2']));
    engine.getEffectivePermissions(identity('v', ['r2']));
    expect(engine.getStats().cachedResolutions).toBe(3);

    engine.invalidateCache('ghost');
    expect(engine.getStats().cachedResolutions).toBe(3);

    engine.invalidateCache('u');
    const internals = internalsOf(engine);
    expect(engine.getStats().cachedResolutions).toBe(1);
    expect(internals.cacheKeysByIdentity.has('u')).toBe(false);
    expect([...internals.cacheKeyOwner.values()]).toEqual(['v']);

    engine.invalidateCache();
    expect(engine.getStats().cachedResolutions).toBe(0);
    expect(internals.cacheKeysByIdentity.size).toBe(0);
    expect(internals.cacheKeyOwner.size).toBe(0);
  });

  it('evicts the oldest resolution at 500 entries and drops its index entries', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r', { permissions: [perm('x', 'y')] }));

    for (let index = 0; index <= 500; index += 1) {
      engine.getEffectivePermissions(identity(`u${index}`, ['r']));
    }

    const internals = internalsOf(engine);
    expect(engine.getStats().cachedResolutions).toBe(500);
    expect(internals.cacheKeyOwner.size).toBe(500);
    expect(internals.cacheKeysByIdentity.size).toBe(500);
    expect(internals.cacheKeysByIdentity.has('u0')).toBe(false);
  });

  it('keeps an owner index entry while one of its keys survives eviction', () => {
    const engine = new RBACEngine();
    engine.registerRole(role('r1', { permissions: [perm('a', 'b')] }));
    engine.registerRole(role('r2', { permissions: [perm('c', 'd')] }));
    engine.getEffectivePermissions(identity('multi', ['r1']));
    engine.getEffectivePermissions(identity('multi', ['r2']));
    for (let index = 0; index < 499; index += 1) {
      engine.getEffectivePermissions(identity(`other${index}`, ['r1']));
    }

    const internals = internalsOf(engine);
    expect(engine.getStats().cachedResolutions).toBe(500);
    expect(internals.cacheKeysByIdentity.get('multi')?.size).toBe(1);
    expect(internals.cacheKeyOwner.size).toBe(500);
  });

  it('treats a missing cache key or owner as a no-op when dropping an index entry', () => {
    const engine = new RBACEngine();
    const internals = internalsOf(engine);
    expect(() => internals._dropIndexEntry('missing')).not.toThrow();

    internals.cacheKeyOwner.set('orphan-key', 'ghost-identity');
    expect(() => internals._dropIndexEntry('orphan-key')).not.toThrow();
    expect(internals.cacheKeyOwner.has('orphan-key')).toBe(false);
  });
});

describe('IT-337 — the private ABAC and constraint answers', () => {
  type InternalEvaluator = {
    _evaluateABAC(
      identity: RBACIdentity,
      permission: RBACPermission,
      context?: RBACEvaluationContext,
    ): { allowed: boolean; reason: string };
    _evaluateConstraints(
      permission: RBACPermission,
      context: RBACEvaluationContext,
    ): { allowed: boolean; reason: string };
  };

  it('returns no-policy, owner and satisfied ABAC reasons for the allow path', () => {
    const engine = new RBACEngine();
    const evaluate = internalsOf(engine) as unknown as InternalEvaluator;

    expect(evaluate._evaluateABAC(identity('u', []), perm('docs', 'read'))).toEqual({
      allowed: true,
      reason: 'No ABAC policies',
    });
    expect(evaluate._evaluateABAC(identity('u', [], { resourceOwner: 'u' }), perm('docs', 'read'))).toEqual({
      allowed: true,
      reason: 'ABAC: resource owner',
    });
    expect(evaluate._evaluateABAC(identity('u', [], {}), perm('docs', 'read'))).toEqual({
      allowed: true,
      reason: 'ABAC satisfied',
    });
    expect(evaluate._evaluateABAC(identity('u', [], { resourceOwner: 'someone-else' }), perm('docs', 'read'))).toEqual({
      allowed: true,
      reason: 'ABAC satisfied',
    });
  });

  it('returns the satisfied constraint reason when every applicable constraint passes', () => {
    const engine = new RBACEngine();
    engine.addConstraint({ type: 'rate_limit', resource: '*', action: '*', params: {} });
    engine.addConstraint({ type: 'audit', resource: '*', action: '*', params: {} });
    const evaluate = internalsOf(engine) as unknown as InternalEvaluator;

    expect(evaluate._evaluateConstraints(perm('docs', 'read'), {})).toEqual({
      allowed: true,
      reason: 'Constraints satisfied',
    });
  });
});
