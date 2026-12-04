/**
 * IT-174 — getEffectivePermissions must reflect constraints.
 *
 * Contract (IRBACEngine): the effective-permission read view is the transitive
 * closure of role inheritance. Before this fix the method returned that closure
 * with no indication that a permission was gated by a context-dependent
 * constraint, so a caller could treat a constrained grant as unconditional.
 * The read view now annotates each permission with an optional constraintState:
 * 'conditional' when at least one constraint matches it, 'unconditional'
 * otherwise. The authoritative verdict still belongs to checkPermission with a
 * real context.
 */
import { describe, it, expect } from 'vitest';
import { RBACEngine } from '../impl/RBACEngine.js';
import type { RBACPermission, RBACIdentity, RBACRole, RBACConstraint } from '../interfaces/IRBACEngine.js';

function perm(resource: string, action: string): RBACPermission {
  return { resource, action };
}
function identity(id: string, roles: string[]): RBACIdentity {
  return { id, roles };
}
function role(name: string, permissions: RBACPermission[], parents: string[] = []): RBACRole {
  return { name, permissions, parents };
}
function seeded(constraints: RBACConstraint[] = []): RBACEngine {
  const e = new RBACEngine();
  e.registerRole(role('reader', [perm('orders', 'READ'), perm('orders', 'WRITE')]));
  e.registerRole(role('admin', [perm('users', 'DELETE')], ['reader']));
  for (const c of constraints) e.addConstraint(c);
  return e;
}
function stateOf(e: RBACEngine, roles: string[], resource: string, action: string): RBACPermission['constraintState'] {
  return e.getEffectivePermissions(identity('u', roles)).find((p) => p.resource === resource && p.action === action)
    ?.constraintState;
}

describe('IT-174 RBAC effective permissions expose constraint state', () => {
  it('marks every permission unconditional when no constraint is registered', () => {
    const e = seeded();
    const effective = e.getEffectivePermissions(identity('u', ['admin']));
    expect(effective.length).toBeGreaterThanOrEqual(3);
    for (const p of effective) expect(p.constraintState).toBe('unconditional');
  });

  it('marks only the constrained permission conditional', () => {
    const e = seeded([{ type: 'mfa_required', resource: 'orders', action: 'WRITE', params: {} }]);
    expect(stateOf(e, ['admin'], 'orders', 'WRITE')).toBe('conditional');
    expect(stateOf(e, ['admin'], 'orders', 'READ')).toBe('unconditional');
    expect(stateOf(e, ['admin'], 'users', 'DELETE')).toBe('unconditional');
  });

  it('applies wildcard constraints to every matching permission', () => {
    const e = seeded([{ type: 'time', resource: '*', action: '*', params: { startHour: 9, endHour: 18 } }]);
    for (const p of e.getEffectivePermissions(identity('u', ['admin']))) {
      expect(p.constraintState).toBe('conditional');
    }
  });

  it('marks inherited permissions conditional too (transitive closure intact)', () => {
    const e = seeded([{ type: 'ip_range', resource: 'orders', action: '*', params: { ranges: ['10.0.0.0/8'] } }]);
    expect(stateOf(e, ['admin'], 'orders', 'READ')).toBe('conditional');
    expect(stateOf(e, ['admin'], 'orders', 'WRITE')).toBe('conditional');
  });

  it('keeps the legacy shape: callers reading only resource/action are unaffected', () => {
    const e = seeded([{ type: 'audit', resource: 'orders', action: 'READ', params: {} }]);
    const actions = e
      .getEffectivePermissions(identity('u', ['admin']))
      .map((p) => p.action)
      .sort();
    expect(actions).toContain('READ');
    expect(actions).toContain('WRITE');
    expect(actions).toContain('DELETE');
  });
});
