/**
 * E2E — real open-source IdP (Keycloak 26.0.7) over SAML 2.0 Web Browser SSO.
 *
 * The GitHub Runner's `e2e-host-infra` job starts a pinned Keycloak container,
 * imports `e2e/fixtures/keycloak/db-stack-realm.json`, and runs this suite with
 * `DBSTACK_KEYCLOAK_URL` pointing at it. The suite drives the real browser SSO
 * flow: it encodes an HTTP-Redirect AuthnRequest, fetches the Keycloak login
 * page, posts credentials through the real login form and extracts the signed
 * Http-Post SAMLResponse Keycloak produces. Keycloak signs the Response with
 * its own RSA key published in its SAML metadata descriptor; the product under
 * test obtains that metadata over real HTTP, parses it strictly and verifies
 * the assertion profile. Locally the suite runs when `DBSTACK_KEYCLOAK_URL` is
 * set; setting `DBSTACK_REQUIRE_REAL_IDP=1` turns a missing URL into a failure
 * instead of a skip, so the CI step cannot pass without the IdP.
 *
 * Acceptance criteria:
 *   SIDP-1  real metadata names the IdP entity, HTTP-Redirect SSO and signing
 *           certificate; the product metadata parser and HTTP source accept it
 *   SIDP-2  the product verifier accepts a fresh Keycloak-signed Response,
 *           preserves Entra-compatible URI claims and canonical aliases, and
 *           reports the metadata certificate thumbprint as the signing kid
 *   SIDP-3  claim projection and the decision engine authorize on real asserts:
 *           permit, deny and deny-overrides follow the IdP assertions
 *   SIDP-4  real signed assertions fail closed with the named refusal codes for
 *           tampering, wrong audience/issuer/destination/recipient/InResponseTo,
 *           expiry and not-yet-valid windows, algorithm allow-list, stripped
 *           signatures, replay, unavailable replay store and unavailable
 *           metadata, while the IdP itself rejects bad credentials
 *   SIDP-5  the audit identity block and events built from the real principal
 *           validate without carrying assertion, signature or certificate
 *           material
 *   SIDP-6  the metadata cache refreshes against the real descriptor endpoint
 *           after its TTL and pinned certificate thumbprints are enforced
 */

import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  DecisionEngine,
  HttpSamlMetadataSource,
  SAML_SIGNATURE_ALGORITHMS,
  SamlVerifier,
  identityAuthorizeEvent,
  identityBlockFromPrincipal,
  identityVerifyFailureEvent,
  identityVerifySuccessEvent,
  parseSamlMetadataXml,
  principalToSubject,
  validateAuditIdentityBlock,
  type PolicySet,
  type SamlMetadataFetch,
  type SamlMetadataSource,
  type SamlReplayHook,
  type SamlVerifyRequest,
  type SamlVerifyResult,
  type SsoPrincipal,
} from '@agentix-e/db-node/auth';

const IDP_BASE = (process.env.DBSTACK_KEYCLOAK_URL ?? '').replace(/\/+$/, '');
const REQUIRED = process.env.DBSTACK_REQUIRE_REAL_IDP === '1';
const REALM = 'db-stack';
const ISSUER = `${IDP_BASE}/realms/${REALM}`;
const SP_ENTITY = 'https://db-stack.test/saml';
const ACS = 'https://db-stack.test/acs';
const METADATA_URL = `${ISSUER}/protocol/saml/descriptor`;
const REQUEST_TIMEOUT_MS = 15_000;

const suite = IDP_BASE || REQUIRED ? describe : describe.skip;

interface SamlLoginResult {
  readonly requestId: string;
  readonly relayState: string | null;
  readonly samlResponse: string | null;
  readonly html: string;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractHiddenInput(html: string, name: string): string | null {
  const pattern = new RegExp(
    `<input(?=[^>]*\\bname="${name}")[^>]*\\bvalue="([^"]*)"|<input(?=[^>]*\\bvalue="([^"]*)")(?=[^>]*\\bname="${name}")[^>]*>`,
    'i',
  );
  const match = html.match(pattern);
  if (!match) return null;
  return decodeHtmlEntities(match[1] ?? match[2] ?? '');
}

function encodeBase64(xml: string): string {
  return Buffer.from(xml, 'utf8').toString('base64');
}

function decodeSamlResponse(base64: string): string {
  return Buffer.from(base64, 'base64').toString('utf8');
}

/** A cookie-preserving browser over Node's real HTTP stack, without auto-redirects. */
function createBrowser(): (url: string, init?: RequestInit) => Promise<Response> {
  const cookies = new Map<string, string>();
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (cookies.size > 0) {
      headers.set('cookie', [...cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; '));
    }
    let currentUrl = url;
    let response: Response;
    for (let redirects = 0; ; redirects += 1) {
      response = await fetch(currentUrl, {
        ...init,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      for (const raw of response.headers.getSetCookie()) {
        const pair = raw.split(';')[0] ?? '';
        const boundary = pair.indexOf('=');
        if (boundary > 0) cookies.set(pair.slice(0, boundary), pair.slice(boundary + 1));
      }
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || location === null || redirects >= 10) {
        return response;
      }
      currentUrl = new URL(location, currentUrl).toString();
    }
  };
}

async function attemptSamlLogin(username: string, password: string, singleSignOnUrl: string): Promise<SamlLoginResult> {
  const requestId = `_req-${randomUUID()}`;
  const relayState = `relay-${randomUUID()}`;
  const issueInstant = new Date().toISOString();
  const authnRequest = `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${requestId}" Version="2.0" IssueInstant="${issueInstant}" Destination="${singleSignOnUrl}" AssertionConsumerServiceURL="${ACS}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"><saml:Issuer>${SP_ENTITY}</saml:Issuer></samlp:AuthnRequest>`;
  const encodedRequest = deflateRawSync(Buffer.from(authnRequest, 'utf8')).toString('base64');
  const browser = createBrowser();

  const loginPage = await browser(
    `${singleSignOnUrl}?SAMLRequest=${encodeURIComponent(encodedRequest)}&RelayState=${encodeURIComponent(relayState)}`,
  );
  expect(loginPage.status).toBe(200);
  const loginHtml = await loginPage.text();
  const actionMatch = loginHtml.match(/<form[^>]*\baction="([^"]+)"/i);
  expect(actionMatch?.[1], 'Keycloak login form action').toBeTruthy();
  const action = decodeHtmlEntities(actionMatch![1]!);

  const credentials = await browser(new URL(action, IDP_BASE).toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }),
  });
  expect(credentials.status).toBe(200);
  const html = await credentials.text();
  const samlResponse = extractHiddenInput(html, 'SAMLResponse');
  const returnedRelayState = extractHiddenInput(html, 'RelayState');
  return { requestId, relayState: returnedRelayState ?? relayState, samlResponse, html };
}

function metadataSource(): HttpSamlMetadataSource {
  return new HttpSamlMetadataSource({ url: METADATA_URL, timeoutMs: REQUEST_TIMEOUT_MS });
}

function verifierWith(
  metadata: SamlMetadataSource = metadataSource(),
  options: Partial<ConstructorParameters<typeof SamlVerifier>[0]> = {},
): SamlVerifier {
  return new SamlVerifier({ metadata, ...options });
}

function requestFor(
  samlResponse: string,
  inResponseTo: string,
  overrides: Partial<SamlVerifyRequest> = {},
): SamlVerifyRequest {
  return {
    samlResponse,
    nowMs: Date.now(),
    expectedIssuer: ISSUER,
    expectedAudience: SP_ENTITY,
    expectedRecipient: ACS,
    expectedDestination: ACS,
    expectedInResponseTo: inResponseTo,
    algorithms: [...SAML_SIGNATURE_ALGORITHMS],
    clockSkewSeconds: 30,
    ...overrides,
  };
}

function refusalCode(result: SamlVerifyResult): string {
  expect(result.ok).toBe(false);
  return result.ok ? '' : result.error.code;
}

suite('real open-source IdP — Keycloak SAML 2.0 end to end', () => {
  let metadataDocument: ReturnType<typeof parseSamlMetadataXml>;
  let singleSignOnUrl: string;
  let aliceResponse: string;
  let aliceRequestId: string;
  let bobResponse: string;
  let bobRequestId: string;
  let carolResponse: string;
  let carolRequestId: string;
  let alicePrincipal: SsoPrincipal;
  let bobPrincipal: SsoPrincipal;
  let carolPrincipal: SsoPrincipal;

  beforeAll(async () => {
    expect(IDP_BASE, 'DBSTACK_KEYCLOAK_URL must name the running Keycloak base URL').not.toBe('');
    const descriptor = await fetch(METADATA_URL, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    expect(descriptor.status).toBe(200);
    metadataDocument = parseSamlMetadataXml(await descriptor.text());
    expect(metadataDocument.singleSignOnUrl).toBeTruthy();
    singleSignOnUrl = metadataDocument.singleSignOnUrl!;

    const aliceLogin = await attemptSamlLogin('alice', 'alice-password', singleSignOnUrl);
    expect(aliceLogin.samlResponse).not.toBeNull();
    aliceResponse = aliceLogin.samlResponse!;
    aliceRequestId = aliceLogin.requestId;

    const bobLogin = await attemptSamlLogin('bob', 'bob-password', singleSignOnUrl);
    expect(bobLogin.samlResponse).not.toBeNull();
    bobResponse = bobLogin.samlResponse!;
    bobRequestId = bobLogin.requestId;

    const carolLogin = await attemptSamlLogin('carol', 'carol-password', singleSignOnUrl);
    expect(carolLogin.samlResponse).not.toBeNull();
    carolResponse = carolLogin.samlResponse!;
    carolRequestId = carolLogin.requestId;

    const verifier = verifierWith();
    const aliceResult = await verifier.verify(requestFor(aliceResponse, aliceRequestId));
    if (!aliceResult.ok) throw new Error(aliceResult.error.message);
    alicePrincipal = aliceResult.principal;

    const bobResult = await verifier.verify(requestFor(bobResponse, bobRequestId));
    if (!bobResult.ok) throw new Error(bobResult.error.message);
    bobPrincipal = bobResult.principal;

    const carolResult = await verifier.verify(requestFor(carolResponse, carolRequestId));
    if (!carolResult.ok) throw new Error(carolResult.error.message);
    carolPrincipal = carolResult.principal;
  }, 120_000);

  it('SIDP-1: real metadata names the IdP entity, SSO binding and signing certificate', async () => {
    expect(metadataDocument.entityId).toBe(ISSUER);
    expect(metadataDocument.singleSignOnUrl).toBe(`${ISSUER}/protocol/saml`);
    expect(metadataDocument.signingCertificates.length).toBeGreaterThan(0);
    for (const certificate of metadataDocument.signingCertificates) {
      expect(certificate.thumbprint).toMatch(/^[0-9a-f]{64}$/);
      expect(certificate.pem).toContain('BEGIN CERTIFICATE');
    }
    const viaHttp = await metadataSource().fetchMetadata();
    expect(viaHttp.entityId).toBe(ISSUER);
    expect(viaHttp.signingCertificates[0]!.thumbprint).toBe(metadataDocument.signingCertificates[0]!.thumbprint);
  });

  it('SIDP-2: the product verifier accepts a real Keycloak-signed Response and preserves Entra claims', () => {
    const expectedThumbprint = metadataDocument.signingCertificates[0]!.thumbprint;
    expect(alicePrincipal.issuer).toBe(ISSUER);
    expect(alicePrincipal.subject).toBe('alice@example.test');
    expect(alicePrincipal.principalId).toBe(`${ISSUER}|alice@example.test`);
    expect(alicePrincipal.audience).toBe(SP_ENTITY);
    expect(alicePrincipal.verifiedWith).toEqual({
      kid: expectedThumbprint,
      alg: 'RSA-SHA256',
    });
    expect(alicePrincipal.expiresAt).toBeGreaterThan(Date.now());
    expect(alicePrincipal.claimsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(alicePrincipal)).toBe(true);
    expect(Object.isFrozen(alicePrincipal.claims)).toBe(true);

    const claims = alicePrincipal.claims;
    expect(claims['iss']).toBe(ISSUER);
    expect(claims['sub']).toBe('alice@example.test');
    expect(claims['aud']).toBe(SP_ENTITY);
    expect(claims['nameIdFormat']).toBe('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress');
    expect(claims['department']).toBe('finance');
    expect(claims['clearance']).toBe('4');
    expect(claims['costCenter']).toBe('CC-77');
    expect(claims['employeeId']).toBe('E-1042');
    expect(claims['email']).toBe('alice@example.test');
    expect(claims['tenant']).toBe('tenant-1');
    expect(claims['roles']).toEqual(expect.arrayContaining(['reader', 'auditor']));
    expect(claims['groups']).toBe('auditors');
    expect(claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress']).toBe('alice@example.test');
    expect(claims['http://schemas.microsoft.com/identity/claims/tenantid']).toBe('tenant-1');
    expect(claims['http://schemas.microsoft.com/ws/2008/06/identity/claims/role']).toEqual(
      expect.arrayContaining(['reader', 'auditor']),
    );
    expect(claims['http://schemas.microsoft.com/ws/2008/06/identity/claims/groups']).toBe('auditors');
  });

  it('SIDP-3: projection and the decision engine authorize on real IdP assertions', () => {
    const aliceSubject = principalToSubject(alicePrincipal);
    const bobSubject = principalToSubject(bobPrincipal);
    const carolSubject = principalToSubject(carolPrincipal);

    expect(aliceSubject.tenant).toBe('tenant-1');
    expect(aliceSubject.groups).toEqual(['auditors']);
    expect(aliceSubject.roles).toEqual(expect.arrayContaining(['reader', 'auditor']));
    expect(aliceSubject.attributes['department']).toBe('finance');
    expect(aliceSubject.attributes['clearance']).toBe('4');
    expect(aliceSubject.attributes['email']).toBe('alice@example.test');
    expect(aliceSubject.claimsDigest).toBe(alicePrincipal.claimsDigest);
    expect(bobSubject.tenant).toBe('tenant-2');
    expect(bobSubject.groups).toEqual([]);
    expect(carolSubject.tenant).toBe('tenant-1');
    expect(carolSubject.groups).toEqual([]);

    const engine = new DecisionEngine();
    const ledgerRead: PolicySet = {
      id: 'saml-ledger-read-policy',
      rules: [
        {
          effect: 'permit',
          subjectMatch: { type: 'principal' },
          actionMatch: 'ledger.entry:read',
          subjectCondition: {
            all: [
              { eq: ['subject.department', 'finance'] },
              { eq: ['subject.clearance', '4'] },
              { eq: ['subject.tenant', 'tenant-1'] },
              { in: ['subject.groups', ['auditors']] },
              { in: ['subject.roles', ['auditor']] },
            ],
          },
        },
      ],
    };
    const compiled = engine.compilePolicySet(ledgerRead);
    const resource = { type: 'ledger.entry', id: 'entry-1', attributes: {} };
    const decide = (subject: typeof aliceSubject, policy = compiled) =>
      engine.evaluate({ subject, resource, action: 'ledger.entry:read', context: { purpose: 'audit' } }, policy);
    expect(decide(aliceSubject).decision).toBe('permit');
    expect(decide(bobSubject).decision).toBe('deny');
    expect(decide(carolSubject).decision).toBe('deny');
    expect(decide(aliceSubject).requestDigest).not.toBe(decide(bobSubject).requestDigest);

    const denyOverrides: PolicySet = {
      id: 'saml-deny-overrides-policy',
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
    expect(decide(aliceSubject, overrideCompiled).decision).toBe('permit');
    expect(decide(bobSubject, overrideCompiled).decision).toBe('deny');
    expect(decide(carolSubject, overrideCompiled).decision).toBe('permit');
  });

  it('SIDP-4: real signed assertions fail closed with named refusals', async () => {
    const verifier = verifierWith();
    const xml = decodeSamlResponse(aliceResponse);
    expect(xml).toContain('<dsig:Signature');

    const tamperedXml = xml.replace('finance', 'sales');
    expect(tamperedXml).not.toBe(xml);
    const tampered = await verifier.verify(requestFor(encodeBase64(tamperedXml), aliceRequestId));
    expect(refusalCode(tampered)).toBe('E_SAML_SIGNATURE_INVALID');
    if (!tampered.ok) {
      expect(tampered.error.shape).toEqual({
        bytes: Buffer.byteLength(encodeBase64(tamperedXml), 'utf8'),
        root: 'Response',
        assertions: 1,
        signatures: 2,
      });
      expect(JSON.stringify(tampered.error)).not.toContain('sales');
      expect(JSON.stringify(tampered.error)).not.toContain('<saml');
    }

    const strippedXml = xml.replace(/<dsig:Signature[\s\S]*?<\/dsig:Signature>/g, '');
    expect(strippedXml).not.toContain('Signature');
    expect(refusalCode(await verifier.verify(requestFor(encodeBase64(strippedXml), aliceRequestId)))).toBe(
      'E_SAML_SIGNATURE_MISSING',
    );

    expect(
      refusalCode(
        await verifier.verify(
          requestFor(aliceResponse, aliceRequestId, {
            expectedAudience: 'https://db-stack.test/saml-other',
          }),
        ),
      ),
    ).toBe('E_SAML_AUDIENCE_MISMATCH');
    expect(
      refusalCode(
        await verifier.verify(requestFor(aliceResponse, aliceRequestId, { expectedIssuer: `${ISSUER}-other` })),
      ),
    ).toBe('E_SAML_ISSUER_MISMATCH');
    expect(
      refusalCode(
        await verifier.verify(
          requestFor(aliceResponse, aliceRequestId, {
            expectedDestination: 'https://db-stack.test/acs-other',
          }),
        ),
      ),
    ).toBe('E_SAML_DESTINATION_MISMATCH');
    expect(
      refusalCode(
        await verifier.verify(
          requestFor(aliceResponse, aliceRequestId, {
            expectedRecipient: 'https://db-stack.test/acs-other',
          }),
        ),
      ),
    ).toBe('E_SAML_RECIPIENT_MISMATCH');
    expect(refusalCode(await verifier.verify(requestFor(aliceResponse, '_req-other')))).toBe(
      'E_SAML_IN_RESPONSE_TO_MISMATCH',
    );

    expect(
      refusalCode(
        await verifier.verify(
          requestFor(aliceResponse, aliceRequestId, {
            nowMs: Date.now() + 180_000,
            clockSkewSeconds: 0,
          }),
        ),
      ),
    ).toBe('E_SAML_EXPIRED');
    expect(
      refusalCode(
        await verifier.verify(
          requestFor(aliceResponse, aliceRequestId, {
            nowMs: Date.now() - 180_000,
            clockSkewSeconds: 0,
          }),
        ),
      ),
    ).toBe('E_SAML_NOT_YET_VALID');

    expect(
      refusalCode(
        await verifier.verify(requestFor(aliceResponse, aliceRequestId, { algorithms: ['not-an-algorithm'] })),
      ),
    ).toBe('E_SAML_ALGORITHM_NOT_ALLOWED');
    expect(refusalCode(await verifier.verify(requestFor(aliceResponse, aliceRequestId, { algorithms: [] })))).toBe(
      'E_SAML_ALGORITHM_NOT_ALLOWED',
    );

    let calls = 0;
    const replayHook: SamlReplayHook = () => {
      calls += 1;
      return calls === 1 ? 'fresh' : 'replay';
    };
    const replayVerifier = verifierWith(metadataSource(), { replay: replayHook });
    const first = await replayVerifier.verify(requestFor(aliceResponse, aliceRequestId));
    expect(first.ok).toBe(true);
    const second = await replayVerifier.verify(requestFor(aliceResponse, aliceRequestId));
    expect(refusalCode(second)).toBe('E_SAML_ASSERTION_REPLAYED');

    const unavailableHook: SamlReplayHook = () => {
      throw new Error('replay store down');
    };
    const unavailableReplay = verifierWith(metadataSource(), { replay: unavailableHook });
    expect(refusalCode(await unavailableReplay.verify(requestFor(aliceResponse, aliceRequestId)))).toBe(
      'E_SAML_REPLAY_UNAVAILABLE',
    );

    const missingMetadata = verifierWith(
      new HttpSamlMetadataSource({
        url: `${ISSUER}/protocol/saml/does-not-exist`,
        timeoutMs: REQUEST_TIMEOUT_MS,
      }),
    );
    expect(refusalCode(await missingMetadata.verify(requestFor(aliceResponse, aliceRequestId)))).toBe(
      'E_SAML_METADATA_UNAVAILABLE',
    );

    const badCredentials = await attemptSamlLogin('alice', 'wrong-password', singleSignOnUrl);
    expect(badCredentials.samlResponse).toBeNull();
    expect(badCredentials.html).toMatch(/invalid username or password/i);
  });

  it('SIDP-5: the audit identity block and events carry no assertion or signature material', async () => {
    const verifiedAt = 1_800_000_000_000;
    const block = identityBlockFromPrincipal(alicePrincipal, { verifiedAt });
    const validated = validateAuditIdentityBlock(block);
    expect(validated.principalId).toBe(alicePrincipal.principalId);
    expect(validated.issuer).toBe(ISSUER);
    expect(validated.subject).toBe('alice@example.test');
    expect(validated.claimsDigest).toBe(alicePrincipal.claimsDigest);
    const blockJson = JSON.stringify(validated);
    expect(blockJson).not.toContain(aliceResponse);
    expect(blockJson).not.toContain(decodeSamlResponse(aliceResponse));
    expect(blockJson).not.toContain('SignatureValue');
    expect(blockJson).not.toContain('BEGIN CERTIFICATE');

    const success = identityVerifySuccessEvent({ principal: alicePrincipal, verifiedAt });
    expect(success.operation).toBe('identity.verify.success');
    expect(success.result).toBe('success');
    expect(JSON.stringify(success)).not.toContain(aliceResponse);

    const authorize = identityAuthorizeEvent({
      actor: alicePrincipal.principalId,
      resource: 'ledger.entry:entry-1',
      decision: 'permit',
      policyIds: ['saml-ledger-read-policy'],
      claimsDigest: alicePrincipal.claimsDigest,
      identity: validated,
    });
    expect(authorize.operation).toBe('identity.authorize');
    expect(authorize.result).toBe('success');
    expect(JSON.stringify(authorize)).not.toContain(aliceResponse);

    const verifier = verifierWith();
    const tampered = decodeSamlResponse(aliceResponse).replace('finance', 'sales');
    const result = await verifier.verify(requestFor(encodeBase64(tampered), aliceRequestId));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const failure = identityVerifyFailureEvent({ error: result.error });
      expect(failure.operation).toBe('identity.verify.failure');
      expect(failure.result).toBe('failure');
      const failureJson = JSON.stringify(failure);
      expect(failureJson).toContain('E_SAML_SIGNATURE_INVALID');
      expect(failureJson).not.toContain(aliceResponse);
      expect(failureJson).not.toContain('finance');
      expect(failureJson).not.toContain('sales');
      expect(failureJson).not.toContain('SignatureValue');
    }
  });

  it('SIDP-6: metadata cache refreshes against the real endpoint and enforces pinning', async () => {
    let metadataFetches = 0;
    const countingFetch: SamlMetadataFetch = async (input, init) => {
      metadataFetches += 1;
      return (await fetch(input, { signal: init.signal, headers: init.headers })) as unknown as Awaited<
        ReturnType<SamlMetadataFetch>
      >;
    };
    const freshVerifier = verifierWith(
      new HttpSamlMetadataSource({ url: METADATA_URL, fetch: countingFetch, timeoutMs: REQUEST_TIMEOUT_MS }),
      { ttlMs: 200, rotationGraceMs: 200 },
    );
    const first = await freshVerifier.verify(requestFor(aliceResponse, aliceRequestId));
    expect(first.ok).toBe(true);
    expect(metadataFetches).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const second = await freshVerifier.verify(requestFor(bobResponse, bobRequestId));
    expect(second.ok).toBe(true);
    expect(metadataFetches).toBe(2);

    const thumbprint = metadataDocument.signingCertificates[0]!.thumbprint;
    const pinned = verifierWith(metadataSource(), { pinnedCertificateThumbprints: [thumbprint] });
    expect((await pinned.verify(requestFor(aliceResponse, aliceRequestId))).ok).toBe(true);
    const wrongPin = verifierWith(metadataSource(), {
      pinnedCertificateThumbprints: ['0'.repeat(64)],
    });
    expect(refusalCode(await wrongPin.verify(requestFor(aliceResponse, aliceRequestId)))).toBe(
      'E_SAML_METADATA_UNAVAILABLE',
    );
  });
});
