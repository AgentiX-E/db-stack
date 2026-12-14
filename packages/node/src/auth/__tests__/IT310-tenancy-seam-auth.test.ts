/**
 * IT-310 — the tenancy seam in the identity primitives (issue #15, asks 1 and 3).
 *
 * The two halves here are the same seam from the caller's side:
 *
 *   - an access context is minted for a class (tenant or principal), so a class
 *     can be invalidated by moving its epoch instead of enumerating contexts; and
 *     the 300-second cap is refused at the mint site rather than clamped in the
 *     verifier, so the issuer is told it cannot mint that context.
 *   - an assignment carries what the grantor holds, so `registered` and
 *     `grantable` are no longer the same question. A grant that includes an
 *     operation the grantor does not hold is refused by name as
 *     `E_ESCALATION_REFUSED`, with `units` naming the offending operations.
 *
 * Both additions are additive: absent epoch fields keep today's verdict, absent
 * `grantorOperations` keeps today's assignment result.
 */
import { describe, it, expect } from 'vitest';
import {
  AccessContextVerdict,
  MAX_CONTEXT_TTL_SECONDS,
  mintAccessContext,
  type AccessContextInput,
  type AccessContextMintInput,
} from '../identity/AccessContext.js';
import { assignOperationSets, registerResource, type AssignmentItem } from '../identity/Catalog.js';

describe('IT-310.1 — minting an access context refuses the cap', () => {
  const mintInput = (overrides: Partial<AccessContextMintInput> = {}): AccessContextMintInput => ({
    principalId: 'u1',
    tenant: 'acme',
    digest: 'sha256:abc',
    issuedAtMs: 10_000,
    ttlSeconds: 300,
    ...overrides,
  });

  it('mints a context at the cap and keeps its fields', () => {
    const minted = mintAccessContext(mintInput({ ttlSeconds: MAX_CONTEXT_TTL_SECONDS, epoch: 7 }));
    expect(minted).toEqual({
      principalId: 'u1',
      tenant: 'acme',
      digest: 'sha256:abc',
      issuedAtMs: 10_000,
      ttlSeconds: 300,
      epoch: 7,
    });
    const verdict = AccessContextVerdict({ ...minted, revoked: false, nowMs: 10_000 });
    expect(verdict).toEqual({ decision: 'allow' });
  });

  it('omits epoch when it was not supplied', () => {
    const minted = mintAccessContext(mintInput());
    expect('epoch' in minted).toBe(false);
  });

  it('REFUSES a TTL above 300 s with E_CONTEXT_TTL_EXCEEDED instead of clamping', () => {
    expect(() => mintAccessContext(mintInput({ ttlSeconds: 3_600 }))).toThrow(/E_CONTEXT_TTL_EXCEEDED/);
    expect(() => mintAccessContext(mintInput({ ttlSeconds: MAX_CONTEXT_TTL_SECONDS + 1 }))).toThrow(
      /E_CONTEXT_TTL_EXCEEDED/,
    );
  });

  it('refuses a negative or fractional TTL as E_CONTEXT_TTL_INVALID', () => {
    expect(() => mintAccessContext(mintInput({ ttlSeconds: -1 }))).toThrow(/E_CONTEXT_TTL_INVALID/);
    expect(() => mintAccessContext(mintInput({ ttlSeconds: 1.5 }))).toThrow(/E_CONTEXT_TTL_INVALID/);
  });

  it('a context minted outside the helper is still clamped by the verdict, unchanged', () => {
    // The verdict keeps its existing behaviour for raw inputs: the cap refusal is
    // at the mint site, and the verifier still bounds a legacy context.
    const decision = AccessContextVerdict({
      principalId: 'u1',
      tenant: 'acme',
      digest: 'sha256:abc',
      issuedAtMs: 1_000,
      ttlSeconds: 10_000,
      revoked: false,
      nowMs: 1_000 + 600_000,
    });
    expect(decision).toEqual({ decision: 'deny', reason: 'E_CONTEXT_EXPIRED' });
  });
});

describe('IT-310.2 — an epoch invalidates a class of contexts', () => {
  const ctx = (overrides: Partial<AccessContextInput> = {}): AccessContextInput => ({
    principalId: 'u1',
    tenant: 'acme',
    digest: 'sha256:abc',
    issuedAtMs: 1_000,
    ttlSeconds: 300,
    revoked: false,
    nowMs: 2_000,
    epoch: 3,
    ...overrides,
  });

  it('allows a context whose epoch matches the host current epoch', () => {
    expect(AccessContextVerdict(ctx({ currentEpoch: 3 }))).toEqual({ decision: 'allow' });
  });

  it('denies a stale epoch with E_CONTEXT_EPOCH_MISMATCH, before expiry is considered', () => {
    expect(AccessContextVerdict(ctx({ currentEpoch: 4 }))).toEqual({
      decision: 'deny',
      reason: 'E_CONTEXT_EPOCH_MISMATCH',
    });
  });

  it('revocation is still the first named reason', () => {
    expect(AccessContextVerdict(ctx({ revoked: true, currentEpoch: 4 }))).toEqual({
      decision: 'deny',
      reason: 'E_CONTEXT_REVOKED',
    });
  });

  it('a missing epoch on either side leaves the verdict as before', () => {
    expect(AccessContextVerdict(ctx({ epoch: undefined, currentEpoch: 4 }))).toEqual({ decision: 'allow' });
    expect(AccessContextVerdict(ctx({ currentEpoch: undefined }))).toEqual({ decision: 'allow' });
  });

  it('an expired context with a matching epoch is still named expired', () => {
    expect(AccessContextVerdict(ctx({ currentEpoch: 3, nowMs: 1_000 + 300_000 }))).toEqual({
      decision: 'deny',
      reason: 'E_CONTEXT_EXPIRED',
    });
  });
});

describe('IT-310.3 — a grant requires the grantor to hold what it grants', () => {
  const item = (overrides: Partial<AssignmentItem> = {}): AssignmentItem => ({
    roleId: 'tenant-admin',
    resourceId: 'novadb.tenant',
    operationSet: ['novadb.tenant:create'],
    registered: ['novadb.tenant:create', 'novadb.tenant:delete'],
    ...overrides,
  });

  it('refuses an operation the grantor does not hold, naming it in units', () => {
    const result = assignOperationSets([
      item({
        operationSet: ['novadb.tenant:create', 'novadb.tenant:delete'],
        grantorOperations: ['novadb.tenant:create'],
      }),
    ]);
    expect(result).toEqual({
      code: 'E_ESCALATION_REFUSED',
      materialized: 0,
      units: ['novadb.tenant:delete'],
    });
  });

  it('materializes nothing when a later item in the batch escalates', () => {
    const result = assignOperationSets([
      item({ operationSet: ['novadb.tenant:create'], grantorOperations: ['novadb.tenant:create'] }),
      item({ grantorOperations: ['novadb.table:read'] }),
    ]);
    expect(result).toEqual({
      code: 'E_ESCALATION_REFUSED',
      materialized: 0,
      units: ['novadb.tenant:create'],
    });
  });

  it('accepts a grant the grantor holds, with extra grantor operations ignored', () => {
    const result = assignOperationSets([
      item({ grantorOperations: ['novadb.tenant:create', 'novadb.tenant:delete', 'novadb.table:read'] }),
    ]);
    expect(result).toEqual({ code: 'OK', materialized: 1 });
  });

  it('an empty grantor set grants nothing', () => {
    expect(assignOperationSets([item({ grantorOperations: [] })])).toEqual({
      code: 'E_ESCALATION_REFUSED',
      materialized: 0,
      units: ['novadb.tenant:create'],
    });
  });

  it('keeps the existing result shape when grantorOperations is absent', () => {
    expect(assignOperationSets([item()])).toEqual({ code: 'OK', materialized: 1 });
    expect(assignOperationSets([])).toEqual({ code: 'E_PARTIAL_FAILURE', materialized: 0 });
  });

  it('still validates registration before authority', () => {
    const result = assignOperationSets([
      item({ operationSet: ['novadb.unknown:read'], grantorOperations: ['novadb.table:read'] }),
    ]);
    expect(result).toEqual({ code: 'E_PARTIAL_FAILURE', materialized: 0 });
  });

  it('the resource registration path is unchanged', () => {
    expect(() =>
      registerResource({
        resourceId: 'novadb.tenant',
        operations: ['novadb.tenant:create'],
        source: 'host',
        integrity: 'sha256:abc',
      }),
    ).not.toThrow();
  });
});
