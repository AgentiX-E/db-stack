/**
 * E2E — real open-source IdP (Keycloak 26.0.7) over OIDC/OAuth 2.0.
 *
 * The GitHub Runner's `e2e-host-infra` job starts a pinned Keycloak container,
 * imports `e2e/fixtures/keycloak/db-stack-realm.json`, and runs this suite with
 * `DBSTACK_KEYCLOAK_URL` pointing at it. Unlike the local HTTPS provider in
 * `host-infrastructure.test.ts`, this IdP is a real product: it serves OIDC
 * discovery, signs tokens with its own rotating RSA key set, issues tokens
 * through the standard token endpoint, and rejects bad credentials itself.
 * Locally the suite runs when `DBSTACK_KEYCLOAK_URL` is set; setting
 * `DBSTACK_REQUIRE_REAL_IDP=1` turns a missing URL into a failure instead of a
 * skip, so the CI step cannot pass without the IdP.
 *
 * Acceptance criteria:
 *   IDP-1  discovery names the real issuer, token endpoint and JWKS; the JWKS
 *          carries a real RS256 signing key
 *   IDP-2  the product verifier accepts a Keycloak-issued access token through
 *          `HttpJwksSource` and preserves every asserted claim
 *   IDP-3  claim projection and the decision engine authorize on real claims:
 *          permit, deny and deny-overrides follow the IdP assertions
 *   IDP-4  real tokens and the real token endpoint fail closed with the named
 *          refusal codes for wrong audience, tampered payload, unknown kid,
 *          wrong issuer, expiry, alg:none, malformed input and bad credentials
 *   IDP-5  the ID token verifies, and the audit identity block built from the
 *          real principal validates without carrying token material
 *   IDP-6  the JWKS cache refreshes against the real endpoint after its TTL
 *
 * Scope boundary: the product verifies OIDC/OAuth 2.0 JWS tokens over a JWKS
 * port; it does not implement SAML 2.0 assertion verification or the
 * authorization-code/PKCE browser flow. Those stay with the host IdP. Keycloak
 * is also the open-source IdP used here because it speaks both OIDC/OAuth 2.0
 * and SAML 2.0 and can federate with Microsoft Entra ID; this suite exercises
 * the OIDC path the product implements.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import {
  DecisionEngine,
  HttpJwksSource,
  SSO_ALGORITHMS,
  SsoVerifier,
  identityAuthorizeEvent,
  identityBlockFromPrincipal,
  identityVerifySuccessEvent,
  principalToSubject,
  validateAuditIdentityBlock,
  type PolicySet,
  type SsoPrincipal,
  type SsoVerifyResult,
} from '@agentix-e/db-node/auth';

const IDP_BASE = (process.env.DBSTACK_KEYCLOAK_URL ?? '').replace(/\/+$/, '');
const REQUIRED = process.env.DBSTACK_REQUIRE_REAL_IDP === '1';
const REALM = 'db-stack';
const ISSUER = `${IDP_BASE}/realms/${REALM}`;
const AUDIENCE = 'db-stack';
const REQUEST_TIMEOUT_MS = 15_000;

const suite = IDP_BASE || REQUIRED ? describe : describe.skip;

interface Discovery {
  issuer: string;
  token_endpoint: string;
  jwks_uri: string;
  authorization_endpoint: string;
  response_types_supported: string[];
  id_token_signing_alg_values_supported: string[];
}

interface Jwks {
  keys: Array<Record<string, unknown>>;
}

interface TokenResponse {
  access_token: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
}

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`${url} answered HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

async function tokenEndpoint(discovery: Discovery): Promise<string> {
  return discovery.token_endpoint;
}

suite('real open-source IdP — Keycloak OIDC/OAuth 2.0 end to end', () => {
  let discovery: Discovery;
  let verifier: SsoVerifier;
  let aliceAccessToken: string;
  let aliceIdToken: string;
  let bobAccessToken: string;
  let carolAccessToken: string;
  let otherAudienceToken: string;
  let alicePrincipal: SsoPrincipal;
  let bobPrincipal: SsoPrincipal;
  let carolPrincipal: SsoPrincipal;

  async function requestToken(
    username: string,
    password: string,
    clientId = 'db-stack',
    scope?: string,
  ): Promise<Response> {
    const body = new URLSearchParams({
      grant_type: 'password',
      client_id: clientId,
      username,
      password,
    });
    if (scope !== undefined) body.set('scope', scope);
    return fetch(await tokenEndpoint(discovery), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  async function issueToken(username: string, password: string, clientId = 'db-stack'): Promise<TokenResponse> {
    const response = await requestToken(username, password, clientId);
    expect(response.status, `${username} token request`).toBe(200);
    return (await response.json()) as TokenResponse;
  }

  async function verify(
    token: string,
    overrides: Partial<Parameters<SsoVerifier['verify']>[0]> = {},
  ): Promise<SsoVerifyResult> {
    return verifier.verify({
      token,
      nowMs: Date.now(),
      expectedIssuer: ISSUER,
      expectedAudience: AUDIENCE,
      algorithms: [...SSO_ALGORITHMS],
      clockSkewSeconds: 30,
      ...overrides,
    });
  }

  beforeAll(async () => {
    expect(IDP_BASE, 'DBSTACK_KEYCLOAK_URL must name the running Keycloak base URL').not.toBe('');
    discovery = await fetchJson<Discovery>(`${ISSUER}/.well-known/openid-configuration`);
    verifier = new SsoVerifier({
      jwks: new HttpJwksSource({ url: discovery.jwks_uri, timeoutMs: REQUEST_TIMEOUT_MS }),
      ttlMs: 300_000,
      rotationGraceMs: 300_000,
    });

    const alice = await issueToken('alice', 'alice-password');
    aliceAccessToken = alice.access_token;

    const aliceScoped = await requestToken('alice', 'alice-password', 'db-stack', 'openid email profile');
    expect(aliceScoped.status).toBe(200);
    const aliceScopedBody = (await aliceScoped.json()) as TokenResponse;
    expect(typeof aliceScopedBody.id_token).toBe('string');
    aliceIdToken = aliceScopedBody.id_token!;

    bobAccessToken = (await issueToken('bob', 'bob-password')).access_token;
    carolAccessToken = (await issueToken('carol', 'carol-password')).access_token;
    otherAudienceToken = (await issueToken('alice', 'alice-password', 'other-client')).access_token;

    const aliceResult = await verify(aliceAccessToken);
    expect(aliceResult.ok).toBe(true);
    alicePrincipal = (aliceResult as { ok: true; principal: SsoPrincipal }).principal;

    const bobResult = await verify(bobAccessToken);
    expect(bobResult.ok).toBe(true);
    bobPrincipal = (bobResult as { ok: true; principal: SsoPrincipal }).principal;

    const carolResult = await verify(carolAccessToken);
    expect(carolResult.ok).toBe(true);
    carolPrincipal = (carolResult as { ok: true; principal: SsoPrincipal }).principal;
  }, 120_000);

  it('IDP-1: discovery names the real issuer, token endpoint and JWKS signing key', async () => {
    expect(discovery.issuer).toBe(ISSUER);
    expect(discovery.authorization_endpoint).toBe(`${ISSUER}/protocol/openid-connect/auth`);
    expect(discovery.token_endpoint).toBe(`${ISSUER}/protocol/openid-connect/token`);
    expect(discovery.jwks_uri).toBe(`${ISSUER}/protocol/openid-connect/certs`);
    expect(discovery.response_types_supported).toContain('code');
    expect(discovery.id_token_signing_alg_values_supported).toContain('RS256');

    const jwks = await fetchJson<Jwks>(discovery.jwks_uri);
    const signingKeys = jwks.keys.filter(
      (key) =>
        key['kty'] === 'RSA' && (key['use'] === 'sig' || key['use'] === undefined) && typeof key['kid'] === 'string',
    );
    expect(signingKeys.length).toBeGreaterThan(0);
    const key = signingKeys[0]!;
    expect(key['alg']).toBe('RS256');
    expect(typeof key['n']).toBe('string');
    expect(typeof key['e']).toBe('string');
  });

  it('IDP-2: the product verifier accepts a Keycloak access token and preserves every claim', () => {
    expect(alicePrincipal.issuer).toBe(ISSUER);
    expect(alicePrincipal.principalId).toBe(`${ISSUER}|${alicePrincipal.subject}`);
    expect(alicePrincipal.subject).toMatch(/^[0-9a-f-]{36}$/);
    expect(alicePrincipal.audience).toBe(AUDIENCE);
    expect(alicePrincipal.verifiedWith.alg).toBe('RS256');
    expect(alicePrincipal.verifiedWith.kid.length).toBeGreaterThan(0);
    expect(alicePrincipal.claimsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(alicePrincipal.expiresAt).toBeGreaterThan(Date.now());

    const claims = alicePrincipal.claims;
    expect(claims['email']).toBe('alice@example.test');
    expect(claims['preferred_username']).toBe('alice');
    expect(claims['department']).toBe('finance');
    expect(claims['clearance']).toBe(4);
    expect(claims['tenant']).toBe('tenant-1');
    expect(claims['costCenter']).toBe('CC-77');
    expect(claims['employeeId']).toBe('E-1042');
    expect(claims['roles']).toEqual(expect.arrayContaining(['reader', 'auditor']));
    expect(claims['groups']).toEqual(['auditors']);
    expect(Object.isFrozen(alicePrincipal.claims)).toBe(true);
  });

  it('IDP-3: projection and the decision engine authorize on real IdP claims', () => {
    const aliceSubject = principalToSubject(alicePrincipal);
    const bobSubject = principalToSubject(bobPrincipal);
    const carolSubject = principalToSubject(carolPrincipal);

    expect(aliceSubject.tenant).toBe('tenant-1');
    expect(aliceSubject.groups).toEqual(['auditors']);
    expect(aliceSubject.roles).toEqual(expect.arrayContaining(['reader', 'auditor']));
    expect(aliceSubject.attributes['department']).toBe('finance');
    expect(aliceSubject.attributes['clearance']).toBe(4);
    expect(aliceSubject.attributes['email']).toBe('alice@example.test');
    expect(aliceSubject.claimsDigest).toBe(alicePrincipal.claimsDigest);
    expect(bobSubject.tenant).toBe('tenant-2');
    expect(carolSubject.attributes['department']).toBe('finance');
    expect(carolSubject.groups).toEqual([]);

    const engine = new DecisionEngine();
    const ledgerRead: PolicySet = {
      id: 'ledger-read-policy',
      rules: [
        {
          effect: 'permit',
          subjectMatch: { type: 'principal' },
          actionMatch: 'ledger.entry:read',
          subjectCondition: {
            all: [
              { eq: ['subject.department', 'finance'] },
              { gte: ['subject.clearance', 3] },
              { in: ['subject.groups', ['auditors']] },
            ],
          },
        },
      ],
    };
    const compiled = engine.compilePolicySet(ledgerRead);
    const resource = { type: 'ledger.entry', id: 'entry-1', attributes: {} };
    const aliceDecision = engine.evaluate(
      { subject: aliceSubject, resource, action: 'ledger.entry:read', context: { purpose: 'audit' } },
      compiled,
    );
    const bobDecision = engine.evaluate(
      { subject: bobSubject, resource, action: 'ledger.entry:read', context: { purpose: 'audit' } },
      compiled,
    );
    const carolDecision = engine.evaluate(
      { subject: carolSubject, resource, action: 'ledger.entry:read', context: { purpose: 'audit' } },
      compiled,
    );
    expect(aliceDecision.decision).toBe('permit');
    expect(bobDecision.decision).toBe('deny');
    expect(carolDecision.decision).toBe('deny');
    expect(aliceDecision.requestDigest).not.toBe(bobDecision.requestDigest);

    const denyOverrides: PolicySet = {
      id: 'deny-overrides-policy',
      rules: [
        { effect: 'permit', subjectMatch: { type: 'principal' }, actionMatch: 'ledger.entry:read' },
        {
          effect: 'deny',
          subjectMatch: { type: 'principal' },
          actionMatch: 'ledger.entry:read',
          subjectCondition: { eq: ['subject.tenant', 'tenant-2'] },
        },
      ],
    };
    const overrideCompiled = engine.compilePolicySet(denyOverrides);
    expect(
      engine.evaluate({ subject: aliceSubject, resource, action: 'ledger.entry:read', context: {} }, overrideCompiled)
        .decision,
    ).toBe('permit');
    expect(
      engine.evaluate({ subject: bobSubject, resource, action: 'ledger.entry:read', context: {} }, overrideCompiled)
        .decision,
    ).toBe('deny');
    expect(
      engine.evaluate({ subject: carolSubject, resource, action: 'ledger.entry:read', context: {} }, overrideCompiled)
        .decision,
    ).toBe('permit');
  });

  it('IDP-4: real tokens and the real token endpoint fail closed with named refusals', async () => {
    const wrongAudience = await verify(otherAudienceToken);
    expect(wrongAudience.ok).toBe(false);
    expect(wrongAudience.ok ? '' : wrongAudience.error.code).toBe('E_AUDIENCE_MISMATCH');

    const parts = aliceAccessToken.split('.');
    const payload = decodeSegment(parts[1]!);
    const tamperedPayload = b64url(JSON.stringify({ ...payload, department: 'sales' }));
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
    const tamperedResult = await verify(tampered);
    expect(tamperedResult.ok).toBe(false);
    expect(tamperedResult.ok ? '' : tamperedResult.error.code).toBe('E_BAD_SIGNATURE');

    const header = decodeSegment(parts[0]!);
    const unknownKidHeader = b64url(JSON.stringify({ ...header, kid: 'missing-kid' }));
    const unknownKidResult = await verify(`${unknownKidHeader}.${parts[1]}.${parts[2]}`);
    expect(unknownKidResult.ok).toBe(false);
    expect(unknownKidResult.ok ? '' : unknownKidResult.error.code).toBe('E_UNKNOWN_KID');

    const wrongIssuer = await verify(aliceAccessToken, { expectedIssuer: `${ISSUER}-other` });
    expect(wrongIssuer.ok).toBe(false);
    expect(wrongIssuer.ok ? '' : wrongIssuer.error.code).toBe('E_ISSUER_MISMATCH');

    const expired = await verify(aliceAccessToken, { nowMs: Date.now() + 3_600_000 });
    expect(expired.ok).toBe(false);
    expect(expired.ok ? '' : expired.error.code).toBe('E_TOKEN_EXPIRED');

    const noneHeader = b64url(JSON.stringify({ ...header, alg: 'none' }));
    const noneResult = await verify(`${noneHeader}.${parts[1]}.`);
    expect(noneResult.ok).toBe(false);
    expect(noneResult.ok ? '' : noneResult.error.code).toBe('E_ALGORITHM_NOT_ALLOWED');

    const malformed = await verify('not-a-jwt');
    expect(malformed.ok).toBe(false);
    expect(malformed.ok ? '' : malformed.error.code).toBe('E_MALFORMED_TOKEN');

    const badCredentials = await requestToken('alice', 'wrong-password');
    expect(badCredentials.status).toBe(401);
    const badBody = (await badCredentials.json()) as { error?: string };
    expect(badBody.error).toBe('invalid_grant');
  });

  it('IDP-5: the ID token verifies and the audit identity block carries no token material', async () => {
    const idResult = await verify(aliceIdToken);
    expect(idResult.ok).toBe(true);
    const idPrincipal = (idResult as { ok: true; principal: SsoPrincipal }).principal;
    expect(idPrincipal.subject).toBe(alicePrincipal.subject);
    expect(idPrincipal.issuer).toBe(ISSUER);
    expect(idPrincipal.claims['email']).toBe('alice@example.test');

    const verifiedAt = 1_800_000_000_000;
    const block = identityBlockFromPrincipal(alicePrincipal, { verifiedAt });
    const validated = validateAuditIdentityBlock(block);
    expect(validated.principalId).toBe(alicePrincipal.principalId);
    expect(validated.issuer).toBe(ISSUER);
    expect(validated.subject).toBe(alicePrincipal.subject);
    expect(validated.claimsDigest).toBe(alicePrincipal.claimsDigest);
    expect(JSON.stringify(validated)).not.toContain(aliceAccessToken);
    expect(JSON.stringify(validated)).not.toContain(aliceAccessToken.split('.')[2]!);

    const verifyEvent = identityVerifySuccessEvent({ principal: alicePrincipal, verifiedAt });
    expect(verifyEvent.operation).toBe('identity.verify.success');
    expect(verifyEvent.result).toBe('success');
    expect(JSON.stringify(verifyEvent)).not.toContain(aliceAccessToken);

    const authorizeEvent = identityAuthorizeEvent({
      actor: alicePrincipal.principalId,
      resource: 'ledger.entry:entry-1',
      decision: 'permit',
      policyIds: ['ledger-read-policy'],
      claimsDigest: alicePrincipal.claimsDigest,
      identity: validated,
    });
    expect(authorizeEvent.operation).toBe('identity.authorize');
    expect(authorizeEvent.result).toBe('success');
    expect(JSON.stringify(authorizeEvent)).not.toContain(aliceAccessToken);
  });

  it('IDP-6: the JWKS cache refreshes against the real endpoint after its TTL', async () => {
    const fresh = new SsoVerifier({
      jwks: new HttpJwksSource({ url: discovery.jwks_uri, timeoutMs: REQUEST_TIMEOUT_MS }),
      ttlMs: 200,
      rotationGraceMs: 200,
    });
    const first = await fresh.verify({
      token: aliceAccessToken,
      nowMs: Date.now(),
      expectedIssuer: ISSUER,
      expectedAudience: AUDIENCE,
      algorithms: [...SSO_ALGORITHMS],
      clockSkewSeconds: 30,
    });
    expect(first.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const second = await fresh.verify({
      token: bobAccessToken,
      nowMs: Date.now(),
      expectedIssuer: ISSUER,
      expectedAudience: AUDIENCE,
      algorithms: [...SSO_ALGORITHMS],
      clockSkewSeconds: 30,
    });
    expect(second.ok).toBe(true);
  });
});
