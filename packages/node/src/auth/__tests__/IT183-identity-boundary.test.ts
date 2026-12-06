/**
 * IT-183 — C-69…C-84 identity/authorization decision primitives.
 *
 * The blueprints define an opt-in, host-injected identity boundary that is
 * never hard-wired into the data plane (BLUEPRINT-ADOPTION-DESIGN.md §6). This
 * suite drives the pure decision primitives with real in-memory components:
 * no mock, no network, no runtime dependency. Each case encodes a named
 * contract clause from the blueprint:
 *   C-70  bootstrap config whitelist + dotted readPath + claim match (E.7)
 *   C-71  single bootstrap log root, DUPLICATE on replay, no second root (E.4/E.5/E.6)
 *   C-72  access context TTL/digest/revocation decisions (E.9)
 *   C-73  decision engine, fail-closed PEP, frozen plan, capability gap (H.14/H.15)
 *   C-74  resource registration six validations (C.1–C.8)
 *   C-76  judgeOperationSet named verdicts + all-or-nothing batch
 *   C-77  superadmin-only gate (E_SUPERADMIN_REQUIRED)
 */

import { describe, it, expect } from 'vitest';
import { validateBootstrapConfig, readPath, claimMatches, type BootstrapConfig } from '../identity/BootstrapConfig.js';
import { BootstrapRoot } from '../identity/BootstrapRoot.js';
import { AccessContextVerdict, type AccessContextInput } from '../identity/AccessContext.js';
import { DecisionEngine, type DecisionRequest, type PolicySet } from '../identity/DecisionEngine.js';
import {
  registerResource,
  judgeOperationSet,
  assignOperationSets,
  type ResourceRegistration,
} from '../identity/Catalog.js';
import { SuperAdminGate } from '../identity/SuperAdminGate.js';

function validConfig(overrides: Partial<BootstrapConfig> = {}): BootstrapConfig {
  return {
    issuer: 'https://idp.example.test/realms/db-stack',
    audience: 'db-stack-control',
    claimPath: 'groups',
    claimValue: 'super_admin',
    subjectBinding: 'iss+sub',
    bootstrapOpId: 'bootstrap:principal:root',
    contextAudience: 'db-stack-data',
    contextTtlSeconds: 300,
    ...overrides,
  };
}

describe('IT-183 / C-70: bootstrap config boundary', () => {
  it('RED: a config carrying a subject allowlist is rejected (E.7)', () => {
    const bad = { ...validConfig(), allowlist: ['alice'] } as unknown as BootstrapConfig;
    expect(() => validateBootstrapConfig(bad)).toThrow(/E_CONFIG_FORBIDDEN_KEY/);
  });

  it('an unknown key is rejected', () => {
    const bad = { ...validConfig(), mystery: 1 } as unknown as BootstrapConfig;
    expect(() => validateBootstrapConfig(bad)).toThrow(/E_CONFIG_UNKNOWN_KEY/);
  });

  it('a valid eight-key config passes', () => {
    expect(() => validateBootstrapConfig(validConfig())).not.toThrow();
  });

  it('readPath walks a dotted path through object and array values', () => {
    const claims = { realm: { groups: ['super_admin', 'dev'] } };
    expect(readPath(claims, 'realm.groups')).toEqual(['super_admin', 'dev']);
    expect(readPath(claims, 'realm.missing')).toBeUndefined();
  });

  it('claimMatches uses includes for arrays and equality for scalars', () => {
    expect(claimMatches(['a', 'b'], 'b')).toBe(true);
    expect(claimMatches(['a', 'b'], 'c')).toBe(false);
    expect(claimMatches('b', 'b')).toBe(true);
    expect(claimMatches('b', 'c')).toBe(false);
  });
});

describe('IT-183 / C-71: single bootstrap log root', () => {
  it('RED: the first matching principal appends exactly one fixed-opId log', () => {
    const root = new BootstrapRoot(validConfig());
    const result = root.resolveAndBootstrap({ iss: 'https://idp', sub: 'u1', groups: ['super_admin'] });
    expect(result.op).toBe('BOOTSTRAP_PRINCIPAL');
    expect(result.opId).toBe('bootstrap:principal:root');
    expect(result.logLength).toBe(1);
    expect(result.principals()).toEqual(['https://idp|u1']);
  });

  it('a non-matching claim produces no log (E.3)', () => {
    const root = new BootstrapRoot(validConfig());
    const result = root.resolveAndBootstrap({ iss: 'https://idp', sub: 'u1', groups: ['dev'] });
    expect(result.reason).toBe('E_PRINCIPAL_NOT_MATCHED');
    expect(result.logLength).toBe(0);
  });

  it('a replay with the same opId is DUPLICATE with no log growth (E.5)', () => {
    const root = new BootstrapRoot(validConfig());
    root.resolveAndBootstrap({ iss: 'https://idp', sub: 'u1', groups: ['super_admin'] });
    const replay = root.resolveAndBootstrap({ iss: 'https://idp', sub: 'u1', groups: ['super_admin'] });
    expect(replay.reason).toBe('DUPLICATE');
    expect(replay.logLength).toBe(1);
  });

  it('RED: tampering the claim value cannot create a second root (E.6)', () => {
    const root = new BootstrapRoot(validConfig());
    root.resolveAndBootstrap({ iss: 'https://idp', sub: 'u1', groups: ['super_admin'] });
    // Attacker mutates config so a different assertion now "matches".
    const tampered = new BootstrapRoot(validConfig({ claimValue: 'admin' }));
    tampered.adoptLog(root.snapshotLog());
    const second = tampered.resolveAndBootstrap({ iss: 'https://idp', sub: 'attacker', groups: ['admin'] });
    expect(second.reason).toBe('DUPLICATE');
    expect(second.logLength).toBe(1);
    expect(second.principals()).toEqual(['https://idp|u1']);
  });

  it('isSuperAdmin reads only the log projection, never the token claim', () => {
    const root = new BootstrapRoot(validConfig());
    root.resolveAndBootstrap({ iss: 'https://idp', sub: 'u1', groups: ['super_admin'] });
    expect(root.isSuperAdmin('https://idp|u1')).toBe(true);
    // A token claiming superAdmin for another subject is not trusted.
    expect(root.isSuperAdmin('https://idp|attacker')).toBe(false);
  });
});

describe('IT-183 / C-72: access context decisions', () => {
  function ctx(overrides: Partial<AccessContextInput> = {}): AccessContextInput {
    return {
      principalId: 'u1',
      tenant: 't1',
      digest: 'sha256:abc',
      issuedAtMs: 1_000,
      ttlSeconds: 300,
      revoked: false,
      nowMs: 2_000,
      ...overrides,
    };
  }

  it('a fresh, non-revoked context is valid', () => {
    expect(AccessContextVerdict(ctx()).decision).toBe('allow');
  });

  it('RED: an expired context is rejected (E_CONTEXT_EXPIRED)', () => {
    expect(AccessContextVerdict(ctx({ nowMs: 1_000 + 301_000 })).reason).toBe('E_CONTEXT_EXPIRED');
  });

  it('RED: a revoked context is rejected even if not expired (E.9)', () => {
    expect(AccessContextVerdict(ctx({ revoked: true })).reason).toBe('E_CONTEXT_REVOKED');
  });

  it('TTL is capped at 300 seconds', () => {
    const decision = AccessContextVerdict(ctx({ ttlSeconds: 10_000, nowMs: 1_000 + 600_000 }));
    // 10_000 requested but capped to 300: 600s later is expired.
    expect(decision.reason).toBe('E_CONTEXT_EXPIRED');
  });
});

describe('IT-183 / C-73: decision engine', () => {
  const policy: PolicySet = {
    id: 'policy-1',
    rules: [
      { effect: 'permit', subjectMatch: { id: 'u1' }, actionMatch: 'read' },
      { effect: 'deny', subjectMatch: { id: 'u2' }, actionMatch: 'read' },
    ],
  };

  function request(overrides: Partial<DecisionRequest> = {}): DecisionRequest {
    return {
      subject: { type: 'user', id: 'u1', groups: [], attributes: {} },
      resource: { type: 'record', id: 'r1', attributes: {} },
      action: 'read',
      context: {},
      ...overrides,
    };
  }

  it('a matching permit rule yields a permit decision', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet(policy);
    const result = engine.evaluate(request(), compiled);
    expect(result.decision).toBe('permit');
    expect(result.policyId).toBe('policy-1');
  });

  it('RED: an indeterminate decision fails closed at the PEP', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet({
      id: 'p-ind',
      rules: [{ effect: 'indeterminate', subjectMatch: { id: 'u1' }, actionMatch: 'read' }],
    });
    const result = engine.evaluate(request(), compiled);
    const pep = engine.pepEnforce(result.decision, {});
    expect(pep.allow).toBe(false);
    expect(pep.reason).toBe('E_INDETERMINATE_DENY');
  });

  it('RED: a decision plan is frozen and carries no host handles', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet(policy);
    const decision = engine.evaluate(request(), compiled);
    const plan = engine.compileDecisionPlan(decision);
    expect(Object.isFrozen(plan)).toBe(true);
    const json = JSON.stringify(plan);
    expect(json).not.toMatch(/sql|driver|connection/i);
  });

  it('RED: a missing capability is named, never silently degraded (E_CAPABILITY_GAP)', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet(policy);
    const decision = engine.evaluate(request(), compiled);
    expect(() => engine.compileDecisionPlan(decision, { requiredCapabilities: ['mask'], available: ['read'] })).toThrow(
      /E_CAPABILITY_GAP/,
    );
  });
});

describe('IT-183 / C-74 + C-76: catalog registration and operation-set judging', () => {
  const reg = (overrides: Partial<ResourceRegistration> = {}): ResourceRegistration => ({
    resourceId: 'relation.orders',
    operations: ['read', 'write', 'approve'],
    source: 'host',
    integrity: 'sha256:abc',
    ...overrides,
  });

  it('a valid host registration passes the six checks', () => {
    expect(() => registerResource(reg())).not.toThrow();
  });

  it('RED: an empty operation set is rejected', () => {
    expect(() => registerResource(reg({ operations: [] }))).toThrow(/E_MISSING_UNITS/);
  });

  it('RED: duplicate operations are rejected', () => {
    expect(() => registerResource(reg({ operations: ['read', 'read'] }))).toThrow(/E_DUPLICATE_UNITS/);
  });

  it('RED: an unknown source is rejected', () => {
    expect(() => registerResource(reg({ source: 'evil' as any }))).toThrow(/E_UNKNOWN_SOURCE/);
  });

  it('RED: judgeOperationSet names an unknown operation', () => {
    const verdict = judgeOperationSet(['read', 'write'], ['delete'], { contiguous: false });
    expect(verdict.code).toBe('E_UNKNOWN_UNIT');
    expect(verdict.units).toContain('delete');
  });

  it('judgeOperationSet detects a hole in a contiguous range', () => {
    const verdict = judgeOperationSet(['a', 'b', 'c', 'd'], ['a', 'c'], { contiguous: true });
    expect(verdict.code).toBe('E_RANGE_HOLE');
    expect(verdict.units).toContain('b');
  });

  it('RED: a batch assignment is all-or-nothing on a failing item', () => {
    const result = assignOperationSets([
      { roleId: 'r1', resourceId: 'relation.orders', operationSet: ['read'], registered: ['read', 'write'] },
      { roleId: 'r1', resourceId: 'kv.session', operationSet: ['delete'], registered: ['read', 'write'] },
    ]);
    expect(result.code).toBe('E_PARTIAL_FAILURE');
    expect(result.materialized).toBe(0);
  });

  it('a fully valid batch materializes all items atomically', () => {
    const result = assignOperationSets([
      { roleId: 'r1', resourceId: 'relation.orders', operationSet: ['read'], registered: ['read', 'write'] },
      { roleId: 'r1', resourceId: 'kv.session', operationSet: ['write'], registered: ['read', 'write'] },
    ]);
    expect(result.code).toBe('OK');
    expect(result.materialized).toBe(2);
  });
});

describe('IT-183 / C-77: superadmin-only gate', () => {
  it('RED: a non-superadmin is refused with E_SUPERADMIN_REQUIRED', () => {
    const root = new BootstrapRoot(validConfig());
    const gate = new SuperAdminGate(root);
    const verdict = gate.requireSuperAdmin('https://idp|outsider', 'DEFINE_ROLE');
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe('E_SUPERADMIN_REQUIRED');
  });

  it('a log-materialized superadmin is allowed', () => {
    const root = new BootstrapRoot(validConfig());
    root.resolveAndBootstrap({ iss: 'https://idp', sub: 'root', groups: ['super_admin'] });
    const gate = new SuperAdminGate(root);
    expect(gate.requireSuperAdmin('https://idp|root', 'DEFINE_ROLE').allowed).toBe(true);
  });
});

describe('IT-183: coverage of named validation branches', () => {
  const request = (overrides: Partial<DecisionRequest> = {}): DecisionRequest => ({
    subject: { type: 'user', id: 'u1', groups: [], attributes: {}, tenant: 't1' },
    resource: { type: 'record', id: 'r1', attributes: {} },
    action: 'read',
    context: {},
    ...overrides,
  });

  it('rejects a null/non-object config', () => {
    expect(() => validateBootstrapConfig(null as unknown as BootstrapConfig)).toThrow(/E_CONFIG_INVALID/);
    expect(() => validateBootstrapConfig('nope' as unknown as BootstrapConfig)).toThrow(/E_CONFIG_INVALID/);
  });

  it('rejects each missing/invalid required field', () => {
    expect(() => validateBootstrapConfig(validConfig({ issuer: '' }))).toThrow(/E_CONFIG_INVALID/);
    expect(() => validateBootstrapConfig(validConfig({ audience: '' }))).toThrow(/E_CONFIG_INVALID/);
    expect(() => validateBootstrapConfig(validConfig({ claimPath: '' }))).toThrow(/E_CONFIG_INVALID/);
    expect(() => validateBootstrapConfig(validConfig({ claimValue: undefined as unknown as string }))).toThrow(
      /E_CONFIG_INVALID/,
    );
    expect(() => validateBootstrapConfig(validConfig({ bootstrapOpId: '' }))).toThrow(/E_CONFIG_INVALID/);
    expect(() => validateBootstrapConfig(validConfig({ contextAudience: '' }))).toThrow(/E_CONFIG_INVALID/);
    expect(() => validateBootstrapConfig(validConfig({ contextTtlSeconds: Number.NaN }))).toThrow(/E_CONFIG_INVALID/);
    expect(() => validateBootstrapConfig(validConfig({ contextTtlSeconds: 0 }))).toThrow(/E_CONFIG_INVALID/);
  });

  it('readPath returns undefined when a scalar is encountered mid-path', () => {
    expect(readPath({ a: 5 }, 'a.b')).toBeUndefined();
    expect(readPath(undefined, 'a')).toBeUndefined();
  });

  it('a log with the opId already present rejects append (DUPLICATE arm)', () => {
    const root = new BootstrapRoot(validConfig());
    root.resolveAndBootstrap({ iss: 'https://idp', sub: 'u1', groups: ['super_admin'] });
    // adoptLog replays into an empty log through append; a second adopt of the
    // same entry exercises the duplicate-opId arm inside append.
    const snapshot = root.snapshotLog();
    root.adoptLog(snapshot);
    expect(root.principals()).toHaveLength(1);
  });

  it('registerResource rejects an invalid id, undefined operations and missing integrity', () => {
    expect(() =>
      registerResource({ resourceId: 'BAD ID', operations: ['read'], source: 'host', integrity: 'sha' }),
    ).toThrow(/E_INVALID_RESOURCE_ID/);
    expect(() =>
      registerResource({
        resourceId: 'valid.id',
        operations: undefined as unknown as string[],
        source: 'host',
        integrity: 'sha',
      }),
    ).toThrow(/E_MISSING_UNITS/);
    expect(() =>
      registerResource({ resourceId: 'valid.id', operations: ['read'], source: 'host', integrity: '' }),
    ).toThrow(/E_MISSING_INTEGRITY/);
  });

  it('judgeOperationSet names empty and duplicate selections', () => {
    expect(judgeOperationSet(['a'], [], { contiguous: false }).code).toBe('E_MISSING_UNITS');
    const dup = judgeOperationSet(['a', 'b'], ['a', 'a'], { contiguous: false });
    expect(dup.code).toBe('E_DUPLICATE_UNITS');
    expect(dup.units).toContain('a');
  });

  it('assignOperationSets rejects an empty batch', () => {
    expect(assignOperationSets([])).toEqual({ code: 'E_PARTIAL_FAILURE', materialized: 0 });
  });

  it('ruleMatches checks action, type and tenant mismatches', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet({
      id: 'p-mismatch',
      rules: [{ effect: 'permit', subjectMatch: { id: 'u1', type: 'user', tenant: 't1' }, actionMatch: 'read' }],
    });
    // Wrong action -> no match -> default deny.
    expect(engine.evaluate(request({ action: 'write' }), compiled).decision).toBe('deny');
    // Correct action but wrong type -> default deny.
    expect(
      engine.evaluate(
        request({ subject: { type: 'service', id: 'u1', groups: [], attributes: {}, tenant: 't1' } }),
        compiled,
      ).decision,
    ).toBe('deny');
    // Correct action/type but wrong tenant -> default deny.
    expect(
      engine.evaluate(
        request({ subject: { type: 'user', id: 'u1', groups: [], attributes: {}, tenant: 't2' } }),
        compiled,
      ).decision,
    ).toBe('deny');
  });

  it('PEP fails closed on a deny decision and allows a permit decision', () => {
    const engine = new DecisionEngine();
    expect(engine.pepEnforce('deny').reason).toBe('E_POLICY_DENY');
    expect(engine.pepEnforce('permit').allow).toBe(true);
  });

  it('an all-capabilities decision plan is accepted with no gap', () => {
    const engine = new DecisionEngine();
    const compiled = engine.compilePolicySet({
      id: 'p-ok',
      rules: [{ effect: 'permit', subjectMatch: { id: 'u1' }, actionMatch: 'read' }],
    });
    const decision = engine.evaluate(request(), compiled);
    expect(() =>
      engine.compileDecisionPlan(decision, {
        requiredCapabilities: ['read', 'mask'],
        available: ['read', 'mask', 'write'],
      }),
    ).not.toThrow();
  });
});
