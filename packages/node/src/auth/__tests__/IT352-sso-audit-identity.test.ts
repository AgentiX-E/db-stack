/**
 * IT-352 — typed audit identity block and named identity operations
 * (issue #19, R3/R4).
 *
 * The identity block travels inside `AuditEntry.details.identity`, which the
 * frozen 13-element chain pre-image already covers. These tests pin the strict
 * validator (token material cannot be smuggled in), the redaction rule (digest
 * stays over the complete claim set), the closed operation vocabulary, and the
 * fact that a trail carrying identities verifies until an identity field is
 * edited — at which point the existing chain check reports the edit.
 */
import { describe, expect, it } from 'vitest';

import { InMemoryAuditStore, verifyTrail, type WriteAuditEntryOptions } from '../../audit/index.js';
import {
  AUDIT_IDENTITY_VERSION,
  AuditIdentityError,
  SSO_AUDIT_OPERATIONS,
  SsoVerificationError,
  SsoVerifier,
  StaticJwksSource,
  SSO_CONFORMANCE_FIXTURE,
  SSO_CONFORMANCE_VECTORS,
  identityAttributeChangedEvent,
  identityAuthorizeEvent,
  identityBlockFromPrincipal,
  identityKeyRotatedEvent,
  identityVerifyFailureEvent,
  identityVerifySuccessEvent,
  principalToSubject,
  readAuditIdentity,
  ssoClaimsDigest,
  validateAuditIdentityBlock,
  withAuditIdentity,
  type AuditIdentityBlock,
  type SsoJwk,
  type SsoPrincipal,
} from '../sso/index.js';
import type { AuditEntry } from '../../core/types.js';

const FIXTURE = SSO_CONFORMANCE_FIXTURE;

async function verifiedPrincipal(): Promise<SsoPrincipal> {
  const vector = SSO_CONFORMANCE_VECTORS.find((entry) => entry.id === 'valid-rs256')!;
  const verifier = new SsoVerifier({ jwks: new StaticJwksSource(FIXTURE.jwks.keys as readonly SsoJwk[]) });
  const result = await verifier.verify({
    token: vector.token,
    nowMs: FIXTURE.nowMs,
    expectedIssuer: FIXTURE.expectedIssuer,
    expectedAudience: FIXTURE.expectedAudience,
    algorithms: FIXTURE.algorithms,
  });
  if (!result.ok) throw new Error('canonical vector must verify');
  return result.principal;
}

function validBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    principalId: 'https://idp.example|user-1',
    issuer: 'https://idp.example',
    subject: 'user-1',
    audience: 'db-stack',
    claims: { sub: 'user-1', email: 'alice@example.test', clearance: 3, roles: ['admin'] },
    claimsDigest: 'a'.repeat(64),
    verifiedWith: { kid: 'k1', alg: 'RS256' },
    verifiedAt: FIXTURE.nowMs,
    ...overrides,
  };
}

function without(member: string): Record<string, unknown> {
  const block = validBlock();
  delete block[member];
  return block;
}

function expectInvalid(value: unknown): void {
  expect(() => validateAuditIdentityBlock(value)).toThrowError(AuditIdentityError);
  try {
    validateAuditIdentityBlock(value);
  } catch (error) {
    const refusal = error as AuditIdentityError;
    expect(refusal.code).toBe('E_IDENTITY_BLOCK_INVALID');
    expect(refusal.name).toBe('AuditIdentityError');
    expect(refusal.message.startsWith('E_IDENTITY_BLOCK_INVALID: ')).toBe(true);
  }
}

describe('AuditIdentityError', () => {
  it('carries the closed code and detail', () => {
    const error = new AuditIdentityError('bad block');
    expect(error.code).toBe('E_IDENTITY_BLOCK_INVALID');
    expect(error.detail).toBe('bad block');
    expect(error.message).toBe('E_IDENTITY_BLOCK_INVALID: bad block');
    expect(error).toBeInstanceOf(Error);
  });
});

describe('validateAuditIdentityBlock', () => {
  it('accepts a valid block and returns a deeply frozen copy', () => {
    const input = validBlock({ redactedClaims: ['email'] });
    const validated = validateAuditIdentityBlock(input);
    expect(validated.version).toBe(AUDIT_IDENTITY_VERSION);
    expect(validated.principalId).toBe('https://idp.example|user-1');
    expect(validated.audience).toBe('db-stack');
    expect(validated.redactedClaims).toEqual(['email']);
    expect(Object.isFrozen(validated)).toBe(true);
    expect(Object.isFrozen(validated.claims)).toBe(true);
    expect(Object.isFrozen(validated.claims['roles'])).toBe(true);
    expect(Object.isFrozen(validated.verifiedWith)).toBe(true);
    expect(Object.isFrozen(validated.redactedClaims)).toBe(true);
    (input['claims'] as Record<string, unknown>)['email'] = 'mutated';
    expect(validated.claims['email']).toBe('alice@example.test');
  });

  it('accepts a non-empty audience array and freezes it', () => {
    const audience = ['db-stack', 'auditor'];
    const validated = validateAuditIdentityBlock(validBlock({ audience }));
    expect(validated.audience).toEqual(['db-stack', 'auditor']);
    expect(Object.isFrozen(validated.audience)).toBe(true);
    audience.push('later');
    expect(validated.audience).toEqual(['db-stack', 'auditor']);
  });

  it('refuses non-objects and unknown top-level fields by name', () => {
    for (const value of [null, 'block', 3, [], true, undefined]) expectInvalid(value);
    for (const field of ['token', 'idToken', 'signature', 'id_token', 'notes']) {
      expectInvalid(validBlock({ [field]: 'secret-material' }));
    }
  });

  it('refuses a wrong version', () => {
    expectInvalid(validBlock({ version: 2 }));
    expectInvalid(validBlock({ version: '1' }));
    expectInvalid(without('version'));
  });

  it('refuses missing or empty identity members', () => {
    for (const member of ['principalId', 'issuer', 'subject']) {
      for (const value of [undefined, '', 42, null]) {
        expectInvalid(validBlock({ [member]: value }));
      }
      expectInvalid(without(member));
    }
  });

  it('refuses a malformed audience', () => {
    for (const audience of ['', [], ['db-stack', ''], ['db-stack', 3], 42, null, {}]) {
      expectInvalid(validBlock({ audience }));
    }
    expectInvalid(without('audience'));
  });

  it('refuses malformed claims and digests', () => {
    for (const claims of [null, undefined, [], 'claims', 3]) {
      expectInvalid(validBlock({ claims }));
    }
    for (const claimsDigest of [undefined, '', 'abc', 'A'.repeat(64), 'g'.repeat(64), 7]) {
      expectInvalid(validBlock({ claimsDigest }));
    }
  });

  it('refuses malformed verifiedWith and verifiedAt', () => {
    for (const verifiedWith of [
      undefined,
      null,
      'k1',
      [],
      { kid: 'k1' },
      { alg: 'RS256' },
      { kid: '', alg: 'RS256' },
      { kid: 'k1', alg: '' },
      { kid: 1, alg: 'RS256' },
    ]) {
      expectInvalid(validBlock({ verifiedWith }));
    }
    for (const verifiedAt of [undefined, 'now', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectInvalid(validBlock({ verifiedAt }));
    }
  });

  it('refuses malformed redactedClaims', () => {
    for (const redactedClaims of ['email', null, 3, ['email', ''], [42], {}]) {
      expectInvalid(validBlock({ redactedClaims }));
    }
  });
});

describe('identityBlockFromPrincipal', () => {
  it('builds the typed block from a verified principal', async () => {
    const principal = await verifiedPrincipal();
    const block = identityBlockFromPrincipal(principal, { verifiedAt: FIXTURE.nowMs });
    expect(block.version).toBe(1);
    expect(block.principalId).toBe(principal.principalId);
    expect(block.issuer).toBe(principal.issuer);
    expect(block.subject).toBe(principal.subject);
    expect(block.audience).toBe(principal.audience);
    expect(block.claims).toEqual(principal.claims);
    expect(block.claimsDigest).toBe(principal.claimsDigest);
    expect(block.verifiedWith).toEqual({ kid: 'k1', alg: 'RS256' });
    expect(block.verifiedAt).toBe(FIXTURE.nowMs);
    expect('redactedClaims' in block).toBe(false);
    expect(JSON.stringify(block)).not.toContain('eyJ');
  });

  it('redacts named claims while keeping the digest of the complete set', async () => {
    const principal = await verifiedPrincipal();
    const block = identityBlockFromPrincipal(principal, {
      verifiedAt: FIXTURE.nowMs,
      redactedClaims: ['manager', 'email'],
    });
    expect(block.claims).not.toHaveProperty('email');
    expect(block.claims).not.toHaveProperty('manager');
    expect(Object.keys(block.claims)).toHaveLength(12);
    expect(block.claimsDigest).toBe(principal.claimsDigest);
    expect(block.claimsDigest).toBe(ssoClaimsDigest(FIXTURE.identityClaims));
    expect(block.redactedClaims).toEqual(['email', 'manager']);
    expect(JSON.stringify(block)).not.toContain('alice@example.test');
  });

  it('preserves an array audience as a frozen copy', async () => {
    const principal = await verifiedPrincipal();
    const withArrayAudience: SsoPrincipal = { ...principal, audience: ['db-stack', 'other'] };
    const block = identityBlockFromPrincipal(withArrayAudience, { verifiedAt: FIXTURE.nowMs });
    expect(block.audience).toEqual(['db-stack', 'other']);
    expect(Object.isFrozen(block.audience)).toBe(true);
  });

  it('refuses an invalid verifiedAt, invalid redaction names and absent claims', async () => {
    const principal = await verifiedPrincipal();
    for (const verifiedAt of [Number.NaN, Number.POSITIVE_INFINITY, 'now' as unknown as number]) {
      expect(() => identityBlockFromPrincipal(principal, { verifiedAt })).toThrowError(AuditIdentityError);
    }
    expect(() =>
      identityBlockFromPrincipal(principal, { verifiedAt: FIXTURE.nowMs, redactedClaims: [''] }),
    ).toThrowError(/redactedClaims must contain non-empty names/);
    expect(() =>
      identityBlockFromPrincipal(principal, { verifiedAt: FIXTURE.nowMs, redactedClaims: ['missing'] }),
    ).toThrowError(/redacted claim missing is not present/);
  });
});

describe('withAuditIdentity and readAuditIdentity', () => {
  it('attaches a validated identity block to fresh or existing details', async () => {
    const block = identityBlockFromPrincipal(await verifiedPrincipal(), { verifiedAt: FIXTURE.nowMs });
    const fresh = withAuditIdentity(undefined, block);
    expect(readAuditIdentity({ details: fresh })).toEqual(block);
    const existing = withAuditIdentity({ action: 'read' }, block);
    expect(existing['action']).toBe('read');
    expect(existing['identity']).toBeDefined();
    expect(Object.isFrozen(existing['identity'])).toBe(true);
  });

  it('refuses to attach an invalid block', () => {
    expect(() => withAuditIdentity({}, validBlock({ token: 'secret' }) as unknown as AuditIdentityBlock)).toThrowError(
      AuditIdentityError,
    );
  });

  it('returns null when no identity is present and refuses a malformed one', async () => {
    expect(readAuditIdentity({})).toBeNull();
    expect(readAuditIdentity({ details: { action: 'read' } })).toBeNull();
    expect(() => readAuditIdentity({ details: { identity: { version: 2 } } })).toThrowError(AuditIdentityError);
  });
});

describe('named identity audit events', () => {
  it('pins the closed operation vocabulary', () => {
    expect(SSO_AUDIT_OPERATIONS).toEqual([
      'identity.verify.success',
      'identity.verify.failure',
      'identity.authorize',
      'identity.attribute.changed',
      'identity.key.rotated',
    ]);
    expect(AUDIT_IDENTITY_VERSION).toBe(1);
  });

  it('identityVerifySuccessEvent embeds the block and derives actor defaults', async () => {
    const principal = await verifiedPrincipal();
    const event = identityVerifySuccessEvent({ principal, verifiedAt: FIXTURE.nowMs });
    expect(event.operation).toBe('identity.verify.success');
    expect(event.actor).toBe(principal.principalId);
    expect(event.resource).toBe('sso:token');
    expect(event.result).toBe('success');
    expect(event.severity).toBe('info');
    expect(event.traceId).toBeUndefined();
    const block = readAuditIdentity({ details: event.details });
    expect(block).not.toBeNull();
    expect(block!.claims).toEqual(principal.claims);
    const custom = identityVerifySuccessEvent({
      principal,
      verifiedAt: FIXTURE.nowMs,
      actor: 'gateway',
      resource: 'sso:session',
      traceId: 'trace-1',
      redactedClaims: ['email'],
    });
    expect(custom.actor).toBe('gateway');
    expect(custom.resource).toBe('sso:session');
    expect(custom.traceId).toBe('trace-1');
    expect(readAuditIdentity({ details: custom.details })!.redactedClaims).toEqual(['email']);
  });

  it('identityVerifyFailureEvent carries only the code and token shape', () => {
    const shape = { segments: 3, alg: 'none', kid: null, bytes: 88 };
    const error = new SsoVerificationError('E_ALGORITHM_NOT_ALLOWED', 'alg none', shape);
    const event = identityVerifyFailureEvent({ error });
    expect(event.operation).toBe('identity.verify.failure');
    expect(event.actor).toBe('sso');
    expect(event.resource).toBe('sso:token');
    expect(event.result).toBe('failure');
    expect(event.severity).toBe('warning');
    expect(event.details).toEqual({ code: 'E_ALGORITHM_NOT_ALLOWED', shape });
    expect('identity' in event.details).toBe(false);
    expect(Object.keys(event.details).sort()).toEqual(['code', 'shape']);
    shape.segments = 99;
    expect((event.details['shape'] as { segments: number }).segments).toBe(3);

    const custom = identityVerifyFailureEvent({
      error,
      actor: 'gateway',
      resource: 'sso:session',
      traceId: 'trace-2',
    });
    expect(custom.actor).toBe('gateway');
    expect(custom.resource).toBe('sso:session');
    expect(custom.traceId).toBe('trace-2');
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('eyJ');
    expect(serialized).not.toContain('claims');
  });

  it('identityAuthorizeEvent records permit and deny decisions with policy ids', async () => {
    const principal = await verifiedPrincipal();
    const block = identityBlockFromPrincipal(principal, { verifiedAt: FIXTURE.nowMs });
    const subject = principalToSubject(principal);
    const policyIds = ['policy-1', 'policy-2'];
    const permit = identityAuthorizeEvent({
      actor: subject.principalId,
      resource: 'novadb.table:orders',
      decision: 'permit',
      policyIds,
      claimsDigest: subject.claimsDigest,
      identity: block,
      traceId: 'trace-3',
    });
    expect(permit.operation).toBe('identity.authorize');
    expect(permit.result).toBe('success');
    expect(permit.severity).toBe('info');
    expect(permit.traceId).toBe('trace-3');
    expect(permit.details['policyIds']).toEqual(['policy-1', 'policy-2']);
    expect(permit.details['claimsDigest']).toBe(subject.claimsDigest);
    expect(readAuditIdentity({ details: permit.details })).toEqual(block);
    policyIds.push('later');
    expect(permit.details['policyIds']).toHaveLength(2);

    const deny = identityAuthorizeEvent({
      actor: subject.principalId,
      resource: 'novadb.table:orders',
      decision: 'deny',
      policyIds: ['policy-1'],
      claimsDigest: subject.claimsDigest,
    });
    expect(deny.result).toBe('denied');
    expect(deny.severity).toBe('warning');
    expect('identity' in deny.details).toBe(false);
  });

  it('identityAttributeChangedEvent records drift with defaults and custom values', async () => {
    const principal = await verifiedPrincipal();
    const block = identityBlockFromPrincipal(principal, { verifiedAt: FIXTURE.nowMs });
    const event = identityAttributeChangedEvent({
      subject: 'user-1',
      source: 'idp-sync',
      priorDigest: 'a'.repeat(64),
      nextDigest: 'b'.repeat(64),
    });
    expect(event.operation).toBe('identity.attribute.changed');
    expect(event.actor).toBe('user-1');
    expect(event.resource).toBe('principal/user-1');
    expect(event.result).toBe('success');
    expect(event.severity).toBe('info');
    expect(event.details).toEqual({
      subject: 'user-1',
      source: 'idp-sync',
      priorDigest: 'a'.repeat(64),
      nextDigest: 'b'.repeat(64),
    });
    const custom = identityAttributeChangedEvent({
      subject: 'user-1',
      source: 'idp-sync',
      priorDigest: 'a'.repeat(64),
      nextDigest: 'b'.repeat(64),
      actor: 'sync-job',
      resource: 'principal/user-1/profile',
      identity: block,
      traceId: 'trace-4',
    });
    expect(custom.actor).toBe('sync-job');
    expect(custom.resource).toBe('principal/user-1/profile');
    expect(custom.traceId).toBe('trace-4');
    expect(readAuditIdentity({ details: custom.details })).toEqual(block);
  });

  it('identityAttributeChangedEvent refuses an empty subject or source', () => {
    const base = { subject: 'user-1', source: 'idp', priorDigest: 'a'.repeat(64), nextDigest: 'b'.repeat(64) };
    const invalid: Array<Record<string, unknown>> = [
      { ...base, subject: '' },
      { ...base, subject: 4 },
      { ...base, source: '' },
      { ...base, source: null },
    ];
    for (const input of invalid) {
      expect(() =>
        identityAttributeChangedEvent(input as unknown as Parameters<typeof identityAttributeChangedEvent>[0]),
      ).toThrowError(AuditIdentityError);
    }
  });

  it('identityKeyRotatedEvent records added and retired key ids', () => {
    const added = ['k2'];
    const retired = ['k1'];
    const event = identityKeyRotatedEvent({ actor: 'sso-admin', added, retired });
    expect(event.operation).toBe('identity.key.rotated');
    expect(event.actor).toBe('sso-admin');
    expect(event.resource).toBe('sso:jwks');
    expect(event.result).toBe('success');
    expect(event.severity).toBe('info');
    expect(event.details).toEqual({ added: ['k2'], retired: ['k1'] });
    added.push('k3');
    expect((event.details['added'] as string[]).length).toBe(1);
    const custom = identityKeyRotatedEvent({
      actor: 'sso-admin',
      added: [],
      retired: [],
      resource: 'sso:jwks/primary',
      traceId: 'trace-5',
    });
    expect(custom.resource).toBe('sso:jwks/primary');
    expect(custom.traceId).toBe('trace-5');
    expect(() => identityKeyRotatedEvent({ actor: '', added: [], retired: [] })).toThrowError(AuditIdentityError);
  });

  it('omits traceId entirely when none is supplied and keeps it when supplied', async () => {
    const principal = await verifiedPrincipal();
    const error = new SsoVerificationError('E_BAD_SIGNATURE', 'bad', {
      segments: 3,
      alg: 'RS256',
      kid: 'k1',
      bytes: 9,
    });
    const events = [
      identityVerifySuccessEvent({ principal, verifiedAt: FIXTURE.nowMs }),
      identityVerifyFailureEvent({ error }),
      identityAuthorizeEvent({
        actor: 'actor',
        resource: 'novadb.table:orders',
        decision: 'permit',
        policyIds: ['policy-1'],
        claimsDigest: principal.claimsDigest,
      }),
      identityAttributeChangedEvent({
        subject: 'user-1',
        source: 'idp',
        priorDigest: 'a'.repeat(64),
        nextDigest: 'b'.repeat(64),
      }),
      identityKeyRotatedEvent({ actor: 'admin', added: [], retired: [] }),
    ];
    for (const event of events) {
      expect(Object.hasOwn(event, 'traceId')).toBe(false);
    }
    expect(
      Object.hasOwn(identityKeyRotatedEvent({ actor: 'admin', added: [], retired: [], traceId: 't-1' }), 'traceId'),
    ).toBe(true);
  });

  it('every event conforms to WriteAuditEntryOptions', () => {
    const error = new SsoVerificationError('E_BAD_SIGNATURE', 'bad', {
      segments: 3,
      alg: 'RS256',
      kid: 'k1',
      bytes: 9,
    });
    const events: WriteAuditEntryOptions[] = [
      identityVerifyFailureEvent({ error }),
      identityKeyRotatedEvent({ actor: 'a', added: ['k2'], retired: ['k1'] }),
      identityAttributeChangedEvent({
        subject: 's',
        source: 'src',
        priorDigest: 'a'.repeat(64),
        nextDigest: 'b'.repeat(64),
      }),
      identityAuthorizeEvent({
        actor: 'a',
        resource: 'r',
        decision: 'permit',
        policyIds: [],
        claimsDigest: 'c'.repeat(64),
      }),
    ];
    for (const event of events) {
      expect(typeof event.operation).toBe('string');
      expect(typeof event.actor).toBe('string');
      expect(typeof event.resource).toBe('string');
      expect(['success', 'failure', 'denied']).toContain(event.result);
    }
  });
});

describe('identity blocks inside the tamper-evident audit chain', () => {
  async function storeWithEvents(): Promise<InMemoryAuditStore> {
    const store = new InMemoryAuditStore('writer-sso');
    const principal = await verifiedPrincipal();
    const block = identityBlockFromPrincipal(principal, { verifiedAt: FIXTURE.nowMs });
    await store.write(identityVerifySuccessEvent({ principal, verifiedAt: FIXTURE.nowMs }));
    await store.write(
      identityAuthorizeEvent({
        actor: principal.principalId,
        resource: 'novadb.table:orders',
        decision: 'permit',
        policyIds: ['p-1'],
        claimsDigest: principal.claimsDigest,
        identity: block,
      }),
    );
    await store.write(
      identityAttributeChangedEvent({
        subject: principal.subject,
        source: 'idp-sync',
        priorDigest: principal.claimsDigest,
        nextDigest: ssoClaimsDigest({ ...principal.claims, department: 'security' }),
        identity: block,
      }),
    );
    await store.write(identityKeyRotatedEvent({ actor: 'sso-admin', added: ['k2'], retired: ['k1'] }));
    await store.write(
      identityVerifyFailureEvent({
        error: new SsoVerificationError('E_TOKEN_EXPIRED', 'expired', {
          segments: 3,
          alg: 'RS256',
          kid: 'k1',
          bytes: 120,
        }),
      }),
    );
    return store;
  }

  it('verifies a trail whose entries carry identity blocks', async () => {
    const store = await storeWithEvents();
    const verification = await store.verify();
    expect(verification.ok).toBe(true);
    expect(verification.entries).toBe(5);
    expect(verification.chained).toBe(5);
    const entries = await store.query({ limit: 10 });
    expect(entries).toHaveLength(5);
    expect(entries.map((entry) => entry.operation)).toEqual([
      'identity.verify.success',
      'identity.authorize',
      'identity.attribute.changed',
      'identity.key.rotated',
      'identity.verify.failure',
    ]);
    const stored = readAuditIdentity(entries[0]!);
    expect(stored).not.toBeNull();
    expect(stored!.claims).toEqual(FIXTURE.identityClaims);
    expect(stored!.claimsDigest).toBe(ssoClaimsDigest(FIXTURE.identityClaims));
    expect(readAuditIdentity(entries[3]!)).toBeNull();
  });

  it('detects an edit to any identity field because details are inside the pre-image', async () => {
    const store = await storeWithEvents();
    const entries = (await store.query({ limit: 10 })) as AuditEntry[];
    const tamperCases: Array<(entry: AuditEntry) => void> = [
      (entry) => {
        const identity = (entry.details as { identity: { claims: Record<string, unknown> } }).identity;
        identity.claims['email'] = 'mallory@example.test';
      },
      (entry) => {
        const identity = (entry.details as { identity: { subject: string } }).identity;
        identity.subject = 'user-2';
      },
      (entry) => {
        const identity = (entry.details as { identity: { claimsDigest: string } }).identity;
        identity.claimsDigest = 'f'.repeat(64);
      },
      (entry) => {
        const identity = (entry.details as { identity: { verifiedWith: { kid: string } } }).identity;
        identity.verifiedWith.kid = 'k2';
      },
    ];
    for (const tamper of tamperCases) {
      const copy = structuredClone(entries);
      tamper(copy[0]!);
      const result = verifyTrail(copy);
      expect(result.ok).toBe(false);
      expect(result.failures).toBeGreaterThan(0);
      expect(result.firstFailure).toMatchObject({ reason: 'content', where: copy[0]!.id });
    }
  });

  it('rejects a tampered identity block when read back through the strict validator', async () => {
    const store = await storeWithEvents();
    const entries = (await store.query({ limit: 1 })) as AuditEntry[];
    const tampered = structuredClone(entries[0]!);
    (tampered.details as Record<string, unknown>)['identity'] = {
      ...(tampered.details as { identity: Record<string, unknown> }).identity,
      token: 'smuggled',
    };
    expect(() => readAuditIdentity(tampered)).toThrowError(AuditIdentityError);
  });
});
