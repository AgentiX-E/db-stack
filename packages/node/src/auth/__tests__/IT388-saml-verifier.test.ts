/**
 * IT-388 — product SAML 2.0 assertion verification surface.
 *
 * The verifier is exercised with real RSA keys and real XMLDSig signatures
 * produced by xml-crypto, against a metadata source that publishes the test
 * certificates, and against a real local HTTP metadata server. Every refusal
 * code is observed on both a valid-signature semantic variation and on
 * structural, cryptographic, XML-safety and metadata attacks.
 *
 * Acceptance criteria:
 *   AC-SAML-1  a valid Response signed on Assertion, Response or both verifies
 *              and yields a frozen principal compatible with projection/audit
 *   AC-SAML-2  conditions, audience, destination, recipient, InResponseTo,
 *              status, issuer, subject and replay are enforced with named codes
 *   AC-SAML-3  signature structure, algorithm allow-list, signed-element
 *              binding, XML safety and duplicate IDs fail closed
 *   AC-SAML-4  metadata parsing, HTTP source, cache TTL, rotation grace,
 *              pinning and failure handling fail closed
 *   AC-SAML-5  the principal drives DecisionEngine and the audit identity
 *              block without carrying assertion or signature material
 */

import { createHash, X509Certificate } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DecisionEngine,
  SAML_CLAIM_ALIASES,
  SAML_SIGNATURE_ALGORITHMS,
  SamlMetadataCache,
  SamlVerificationError,
  SamlVerifier,
  StaticSamlMetadataSource,
  HttpSamlMetadataSource,
  identityBlockFromPrincipal,
  identityVerifyFailureEvent,
  identityVerifySuccessEvent,
  parseSamlMetadataXml,
  principalToSubject,
  validateAuditIdentityBlock,
  type PolicySet,
  type SamlMetadataDocument,
  type SamlMetadataSource,
  type SamlReplayHook,
  type SamlVerifyRequest,
  type SamlVerifyResult,
  type SsoPrincipal,
} from '../index.js';
import {
  EXCLUSIVE_C14N,
  ENVELOPED_TRANSFORM,
  RSA_SHA1,
  RSA_SHA256,
  RSA_SHA512,
  SHA256_DIGEST,
  TEST_AUDIENCE,
  TEST_CERT_A,
  TEST_CERT_B,
  TEST_DESTINATION,
  TEST_IN_RESPONSE_TO,
  TEST_ISSUER,
  TEST_NOW_MS,
  TEST_RECIPIENT,
  buildMetadataXml,
  buildResponse,
  metadataFrom,
} from './samlTestKit.js';

const METADATA_A = metadataFrom([{ pem: TEST_CERT_A, keyName: 'key-a' }]);
const THUMBPRINT_A = METADATA_A.signingCertificates[0]!.thumbprint;
const METADATA_B = metadataFrom([{ pem: TEST_CERT_B, keyName: 'key-b' }]);
const THUMBPRINT_B = METADATA_B.signingCertificates[0]!.thumbprint;

function requestFor(samlResponse: string, overrides: Partial<SamlVerifyRequest> = {}): SamlVerifyRequest {
  return {
    samlResponse,
    nowMs: TEST_NOW_MS,
    expectedIssuer: TEST_ISSUER,
    expectedAudience: TEST_AUDIENCE,
    expectedRecipient: TEST_RECIPIENT,
    expectedDestination: TEST_DESTINATION,
    expectedInResponseTo: TEST_IN_RESPONSE_TO,
    algorithms: [...SAML_SIGNATURE_ALGORITHMS],
    ...overrides,
  };
}

function verifierFor(
  metadata: SamlMetadataDocument = METADATA_A,
  options: Partial<ConstructorParameters<typeof SamlVerifier>[0]> = {},
): SamlVerifier {
  return new SamlVerifier({ metadata: new StaticSamlMetadataSource(metadata), ...options });
}

function expectRefusal(result: SamlVerifyResult, code: string): SamlVerificationError {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error(`expected refusal ${code}`);
  expect(result.error).toBeInstanceOf(SamlVerificationError);
  expect(result.error.code).toBe(code);
  expect(result.error.name).toBe('SamlVerificationError');
  expect(result.error.message.startsWith(`${code}: `)).toBe(true);
  expect(result.error.detail.trim().length).toBeGreaterThan(0);
  return result.error;
}

async function verifyRefusal(
  verifier: SamlVerifier,
  samlResponse: string,
  code: string,
  overrides: Partial<SamlVerifyRequest> = {},
): Promise<SamlVerificationError> {
  const result = await verifier.verify(requestFor(samlResponse, overrides));
  return expectRefusal(result, code);
}

function encoded(xml: string): string {
  return Buffer.from(xml, 'utf8').toString('base64');
}

function removeOnce(xml: string, pattern: RegExp): string {
  const next = xml.replace(pattern, '');
  expect(next).not.toBe(xml);
  return next;
}

describe('SamlVerifier — accepted assertions', () => {
  const verifier = verifierFor();

  it('verifies a Response signed on both Assertion and Response and returns a frozen principal', async () => {
    const built = buildResponse();
    const result = await verifier.verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const principal = result.principal;
    expect(principal.issuer).toBe(TEST_ISSUER);
    expect(principal.subject).toBe('alice@example.test');
    expect(principal.principalId).toBe(`${TEST_ISSUER}|alice@example.test`);
    expect(principal.audience).toBe(TEST_AUDIENCE);
    expect(principal.verifiedWith).toEqual({ kid: THUMBPRINT_A, alg: 'RSA-SHA256' });
    expect(principal.expiresAt).toBe(TEST_NOW_MS + 60_000);
    expect(principal.claimsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(principal.claims['iss']).toBe(TEST_ISSUER);
    expect(principal.claims['sub']).toBe('alice@example.test');
    expect(principal.claims['aud']).toBe(TEST_AUDIENCE);
    expect(principal.claims['exp']).toBe(Math.floor((TEST_NOW_MS + 60_000) / 1000));
    expect(principal.claims['nbf']).toBe(Math.floor((TEST_NOW_MS - 60_000) / 1000));
    expect(principal.claims['iat']).toBe(Math.floor(TEST_NOW_MS / 1000));
    expect(principal.claims['nameIdFormat']).toBe('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress');
    expect(principal.claims['department']).toBe('finance');
    expect(principal.claims['clearance']).toBe('4');
    expect(principal.claims['tenant']).toBe('tenant-1');
    expect(principal.claims['roles']).toEqual(['reader', 'auditor']);
    expect(principal.claims['groups']).toBe('auditors');
    expect(principal.claims['email']).toBe('alice@example.test');
    expect(principal.claims['http://schemas.microsoft.com/identity/claims/tenantid']).toBe('tenant-1');
    expect(principal.claims['http://schemas.microsoft.com/ws/2008/06/identity/claims/role']).toEqual([
      'reader',
      'auditor',
    ]);
    expect(Object.isFrozen(principal)).toBe(true);
    expect(Object.isFrozen(principal.claims)).toBe(true);
    expect(Object.isFrozen(principal.claims['roles'])).toBe(true);
    expect(Object.isFrozen(principal.verifiedWith)).toBe(true);
    expect(SAML_CLAIM_ALIASES['http://schemas.microsoft.com/identity/claims/tenantid']).toBe('tenant');
  });

  it('accepts an assertion-only signature and a response-only signature', async () => {
    const assertionOnly = buildResponse({ signResponse: false });
    const first = await verifier.verify(requestFor(assertionOnly.base64));
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.principal.verifiedWith).toEqual({ kid: THUMBPRINT_A, alg: 'RSA-SHA256' });

    const responseOnly = buildResponse({ signAssertion: false });
    const second = await verifier.verify(requestFor(responseOnly.base64));
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.principal.verifiedWith.kid).toBe(THUMBPRINT_A);
  });

  it('reports the assertion certificate as primary when both halves use different trusted keys', async () => {
    const two = metadataFrom([{ pem: TEST_CERT_A }, { pem: TEST_CERT_B }]);
    const built = buildResponse({ signer: 'A', responseSigner: 'B' });
    const result = await verifierFor(two).verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.principal.verifiedWith).toEqual({ kid: THUMBPRINT_A, alg: 'RSA-SHA256' });
  });

  it('accepts a Response that publishes no Issuer while the Assertion still names one', async () => {
    const built = buildResponse({ responseIssuer: null });
    const result = await verifier.verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.principal.issuer).toBe(TEST_ISSUER);
  });

  it('accepts RSA-SHA512 with a SHA-512 digest', async () => {
    const built = buildResponse({
      signatureAlgorithm: RSA_SHA512,
      digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha512',
    });
    const result = await verifier.verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.principal.verifiedWith.alg).toBe('RSA-SHA512');
  });

  it('accepts multi-valued audiences and a matching AudienceRestriction among several', async () => {
    const multi = buildResponse({ audience: ['other-sp', TEST_AUDIENCE] });
    const first = await verifier.verify(requestFor(multi.base64));
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.principal.audience).toEqual(['other-sp', TEST_AUDIENCE]);
      expect(first.principal.claims['aud']).toEqual(['other-sp', TEST_AUDIENCE]);
      expect(Object.isFrozen(first.principal.audience)).toBe(true);
    }
    const restricted = buildResponse({
      audienceRestrictions: [['other-sp'], ['another-sp', TEST_AUDIENCE]],
    });
    const second = await verifier.verify(requestFor(restricted.base64));
    expect(second.ok).toBe(true);
  });

  it('accepts clock skew, ignores non-positive skew and applies the earliest expiry', async () => {
    const built = buildResponse();
    const afterExpiry = TEST_NOW_MS + 61_000;
    const withSkew = await verifier.verify(requestFor(built.base64, { nowMs: afterExpiry, clockSkewSeconds: 60 }));
    expect(withSkew.ok).toBe(true);
    await verifyRefusal(verifier, built.base64, 'E_SAML_EXPIRED', { nowMs: afterExpiry });
    await verifyRefusal(verifier, built.base64, 'E_SAML_EXPIRED', {
      nowMs: afterExpiry,
      clockSkewSeconds: -5,
    });
    await verifyRefusal(verifier, built.base64, 'E_SAML_EXPIRED', {
      nowMs: afterExpiry,
      clockSkewSeconds: Number.NaN,
    });

    const scdBound = buildResponse({ scdNotOnOrAfterMs: TEST_NOW_MS + 30_000 });
    const early = await verifier.verify(requestFor(scdBound.base64));
    expect(early.ok).toBe(true);
    if (early.ok) expect(early.principal.expiresAt).toBe(TEST_NOW_MS + 30_000);
    await verifyRefusal(verifier, scdBound.base64, 'E_SAML_EXPIRED', {
      nowMs: TEST_NOW_MS + 30_000,
    });
  });

  it('accepts an unsolicited assertion when no InResponseTo is expected', async () => {
    const built = buildResponse({ inResponseTo: null, responseInResponseTo: null, scdInResponseTo: null });
    const result = await verifier.verify(requestFor(built.base64, { expectedInResponseTo: undefined }));
    expect(result.ok).toBe(true);
    const withoutScdBefore = buildResponse({ scdNotBeforeMs: TEST_NOW_MS - 10_000 });
    expect((await verifier.verify(requestFor(withoutScdBefore.base64))).ok).toBe(true);
  });

  it('accepts an assertion without Attributes, NameID format, IssueInstant or SubjectConfirmationData NotBefore', async () => {
    const built = buildResponse({
      includeAttributeStatement: false,
      nameIdFormat: null,
      issueInstant: null,
      assertionIssueInstant: null,
      scdNotBeforeMs: null,
    });
    const result = await verifier.verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect('nameIdFormat' in result.principal.claims).toBe(false);
      expect('iat' in result.principal.claims).toBe(false);
      expect(Object.keys(result.principal.claims).sort()).toEqual(['aud', 'exp', 'iss', 'nbf', 'sub']);
    }
  });

  it('maps Entra claim URIs to canonical aliases without dropping raw attributes or reserved names', async () => {
    const built = buildResponse({
      attributes: [
        { name: 'http://schemas.microsoft.com/identity/claims/objectidentifier', values: ['oid-1'] },
        { name: 'http://schemas.microsoft.com/identity/claims/displayname', values: ['Alice Example'] },
        {
          name: 'http://schemas.microsoft.com/identity/claims/identityprovider',
          values: ['https://sts.windows.net/t1/'],
        },
        { name: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname', values: ['Alice'] },
        { name: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname', values: ['Example'] },
        { name: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/role', values: ['r1', 'r2'] },
        { name: 'http://schemas.xmlsoap.org/claims/Group', values: ['g1'] },
        { name: 'tenant', values: ['explicit-tenant'] },
        { name: 'http://schemas.microsoft.com/identity/claims/tenantid', values: ['alias-tenant'] },
        { name: 'sub', values: ['spoofed-subject'] },
        { name: 'exp', values: ['9999999999'] },
        { name: 'empty', values: [] },
        { name: 'single', values: ['one'] },
      ],
    });
    const result = await verifier.verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const claims = result.principal.claims;
    expect(claims['oid']).toBe('oid-1');
    expect(claims['name']).toBe('Alice Example');
    expect(claims['identityProvider']).toBe('https://sts.windows.net/t1/');
    expect(claims['givenName']).toBe('Alice');
    expect(claims['familyName']).toBe('Example');
    expect(claims['roles']).toEqual(['r1', 'r2']);
    expect(claims['groups']).toBe('g1');
    expect(claims['tenant']).toBe('explicit-tenant');
    expect(claims['sub']).toBe('alice@example.test');
    expect(claims['exp']).toBe(Math.floor((TEST_NOW_MS + 60_000) / 1000));
    expect(claims['empty']).toEqual([]);
    expect(Object.isFrozen(claims['empty'])).toBe(true);
    expect(claims['single']).toBe('one');
    expect(claims['http://schemas.microsoft.com/identity/claims/objectidentifier']).toBe('oid-1');
  });

  it('merges repeated Attribute names and ignores empty ID attributes in extensions', async () => {
    const built = buildResponse({
      attributes: [
        { name: 'duplicate', values: ['a'] },
        { name: 'duplicate', values: ['b', 'c'] },
        { name: 'duplicate', values: ['d'] },
      ],
      responseExtra: '<samlp:Extensions><x ID=""/><y ID=""/></samlp:Extensions>',
    });
    const result = await verifier.verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.principal.claims['duplicate']).toEqual(['a', 'b', 'c', 'd']);
  });

  it('tries every metadata certificate until one verifies', async () => {
    const two = metadataFrom([{ pem: TEST_CERT_A }, { pem: TEST_CERT_B }]);
    const built = buildResponse({ signer: 'B' });
    const result = await verifierFor(two).verify(requestFor(built.base64));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.principal.verifiedWith.kid).toBe(THUMBPRINT_B);
  });

  it('honours pinned certificate thumbprints', async () => {
    const two = metadataFrom([{ pem: TEST_CERT_A }, { pem: TEST_CERT_B }]);
    const built = buildResponse({ signer: 'B' });
    const allowed = await verifierFor(two, { pinnedCertificateThumbprints: [THUMBPRINT_B] }).verify(
      requestFor(built.base64),
    );
    expect(allowed.ok).toBe(true);
    await verifyRefusal(
      verifierFor(two, { pinnedCertificateThumbprints: [THUMBPRINT_A] }),
      built.base64,
      'E_SAML_SIGNATURE_INVALID',
    );
    await verifyRefusal(
      verifierFor(two, { pinnedCertificateThumbprints: ['0'.repeat(64)] }),
      built.base64,
      'E_SAML_METADATA_UNAVAILABLE',
    );
  });

  it('passes the replay guard context and fails closed on replay or unavailable guards', async () => {
    const built = buildResponse();
    const seen: Array<{ assertionId: string; responseId: string; subject: string }> = [];
    const fresh: SamlReplayHook = (context) => {
      seen.push({
        assertionId: context.assertionId,
        responseId: context.responseId,
        subject: context.principal.subject,
      });
      return 'fresh';
    };
    const accepted = await verifierFor(METADATA_A, { replay: fresh }).verify(requestFor(built.base64));
    expect(accepted.ok).toBe(true);
    expect(seen).toEqual([{ assertionId: '_assertion-1', responseId: '_response-1', subject: 'alice@example.test' }]);

    const replay: SamlReplayHook = () => 'replay';
    await verifyRefusal(verifierFor(METADATA_A, { replay }), built.base64, 'E_SAML_ASSERTION_REPLAYED');

    const unavailable: SamlReplayHook = () => 'unavailable';
    await verifyRefusal(verifierFor(METADATA_A, { replay: unavailable }), built.base64, 'E_SAML_REPLAY_UNAVAILABLE');

    const throwing: SamlReplayHook = () => {
      throw new Error('store down');
    };
    await verifyRefusal(verifierFor(METADATA_A, { replay: throwing }), built.base64, 'E_SAML_REPLAY_UNAVAILABLE');

    const asyncReplay: SamlReplayHook = () => Promise.resolve('fresh');
    expect((await verifierFor(METADATA_A, { replay: asyncReplay }).verify(requestFor(built.base64))).ok).toBe(true);
  });
});

describe('SamlVerifier — malformed input, XML safety and structure', () => {
  const verifier = verifierFor();

  it('refuses non-strings, non-finite clocks, bad base64, invalid UTF-8 and oversize responses', async () => {
    await verifyRefusal(verifier, 42 as unknown as string, 'E_SAML_MALFORMED');
    const built = buildResponse();
    await verifyRefusal(verifier, built.base64, 'E_SAML_MALFORMED', { nowMs: Number.POSITIVE_INFINITY });
    await verifyRefusal(verifier, 'not base64!', 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, 'abc', 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, '', 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, Buffer.from([0xff, 0xfe, 0xfd]).toString('base64'), 'E_SAML_MALFORMED');
    const tight = verifierFor(METADATA_A, { maxResponseBytes: 10 });
    await verifyRefusal(tight, built.base64, 'E_SAML_MALFORMED');
    const benign = encoded('<x/>');
    await verifyRefusal(verifier, benign, 'E_SAML_MALFORMED');
  });

  it('refuses DTD and entity declarations before parsing', async () => {
    const withDtd = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${buildResponse().xml}`;
    await verifyRefusal(verifier, encoded(withDtd), 'E_SAML_UNSAFE_XML');
    await verifyRefusal(verifier, encoded('<!ENTITY x "y"><Response/>'), 'E_SAML_UNSAFE_XML');
    await verifyRefusal(verifier, encoded('   '), 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, encoded('<samlp:Response'), 'E_SAML_MALFORMED');
  });

  it('refuses wrong root, wrong version, missing IDs, encrypted or multiple or nested assertions', async () => {
    await verifyRefusal(verifier, encoded('<foo/>'), 'E_SAML_MALFORMED');
    const built = buildResponse();
    const wrongNs = built.xml.replace('urn:oasis:names:tc:SAML:2.0:protocol', 'urn:example:wrong');
    await verifyRefusal(verifier, encoded(wrongNs), 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, encoded(buildResponse({ responseVersion: '1.1' }).xml), 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, encoded(buildResponse({ assertionVersion: '1.1' }).xml), 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, encoded(buildResponse({ responseId: '' }).xml), 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, encoded(buildResponse({ assertionId: '' }).xml), 'E_SAML_MALFORMED');
    const encrypted = built.xml.replace(
      '</samlp:Status>',
      '</samlp:Status><saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"/>',
    );
    await verifyRefusal(verifier, encoded(encrypted), 'E_SAML_MALFORMED');

    const unsigned = buildResponse({ signAssertion: false, signResponse: false });
    const assertionMatch = unsigned.xml.match(/<saml:Assertion[\s\S]*<\/saml:Assertion>/);
    expect(assertionMatch).not.toBeNull();
    const duplicated = unsigned.xml.replace('</samlp:Response>', `${assertionMatch![0]}</samlp:Response>`);
    await verifyRefusal(verifier, encoded(duplicated), 'E_SAML_MALFORMED');

    const nested = unsigned.xml
      .replace('<saml:Assertion', '<samlp:Extensions><saml:Assertion')
      .replace('</saml:Assertion>', '</saml:Assertion></samlp:Extensions>');
    await verifyRefusal(verifier, encoded(nested), 'E_SAML_MALFORMED');
  });

  it('refuses unsigned responses and ambiguous or misplaced signatures', async () => {
    const unsigned = buildResponse({ signAssertion: false, signResponse: false });
    await verifyRefusal(verifier, unsigned.base64, 'E_SAML_SIGNATURE_MISSING');

    const twoEmpty = buildResponse({
      signAssertion: false,
      signResponse: false,
      responseExtra:
        '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>',
    });
    await verifyRefusal(verifier, twoEmpty.base64, 'E_SAML_SIGNATURE_INVALID');

    const signed = buildResponse();
    const hidden = signed.xml.replace(
      '<saml:AttributeStatement>',
      '<saml:AttributeStatement><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>',
    );
    await verifyRefusal(verifier, encoded(hidden), 'E_SAML_SIGNATURE_INVALID');

    const duplicateIds = signed.xml.replace('ID="_response-1"', 'ID="_assertion-1"');
    await verifyRefusal(verifier, encoded(duplicateIds), 'E_SAML_SIGNATURE_INVALID');
  });

  it('refuses a tampered signed assertion and an untrusted signer', async () => {
    const built = buildResponse();
    const tampered = built.xml.replace('finance', 'sales');
    const tamperedBase64 = encoded(tampered);
    const error = await verifyRefusal(verifier, tamperedBase64, 'E_SAML_SIGNATURE_INVALID');
    expect(error.shape).toEqual({
      bytes: Buffer.byteLength(tamperedBase64, 'utf8'),
      root: 'Response',
      assertions: 1,
      signatures: 2,
    });
    expect(JSON.stringify(error)).not.toContain('finance');
    expect(JSON.stringify(error)).not.toContain('<saml');

    const untrusted = buildResponse({ signer: 'B' });
    await verifyRefusal(verifier, untrusted.base64, 'E_SAML_SIGNATURE_INVALID');
  });

  it('refuses algorithms outside the allow-list or the product allow-list', async () => {
    const built = buildResponse();
    await verifyRefusal(verifier, built.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED', { algorithms: [] });
    await verifyRefusal(verifier, built.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED', {
      algorithms: [RSA_SHA512],
    });
    const sha1 = buildResponse({ signatureAlgorithm: RSA_SHA1 });
    await verifyRefusal(verifier, sha1.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED', {
      algorithms: [RSA_SHA1],
    });
    const digestSha1 = buildResponse({ digestAlgorithm: 'http://www.w3.org/2000/09/xmldsig#sha1' });
    await verifyRefusal(verifier, digestSha1.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED');
    const inclusive = buildResponse({ c14n: 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315' });
    await verifyRefusal(verifier, inclusive.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED');
    const badTransform = built.xml.replace(ENVELOPED_TRANSFORM, 'http://www.w3.org/TR/1999/REC-xpath-19991116');
    await verifyRefusal(verifier, encoded(badTransform), 'E_SAML_ALGORITHM_NOT_ALLOWED');
    const missingSignatureAlgorithm = built.xml.replace(/(<(?:\w+:)?SignatureMethod) Algorithm="[^"]*"/, '$1');
    await verifyRefusal(verifier, encoded(missingSignatureAlgorithm), 'E_SAML_ALGORITHM_NOT_ALLOWED');
    const missingTransformAlgorithm = built.xml.replace(/(<(?:\w+:)?Transform) Algorithm="[^"]*"/, '$1');
    await verifyRefusal(verifier, encoded(missingTransformAlgorithm), 'E_SAML_ALGORITHM_NOT_ALLOWED');
    const missingDigestAlgorithm = built.xml.replace(/(<(?:\w+:)?DigestMethod) Algorithm="[^"]*"/, '$1');
    await verifyRefusal(verifier, encoded(missingDigestAlgorithm), 'E_SAML_ALGORITHM_NOT_ALLOWED');
    await verifyRefusal(verifier, built.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED', {
      algorithms: undefined as unknown as string[],
    });
    for (const [response, code, detail, overrides] of [
      [
        built.base64,
        'E_SAML_ALGORITHM_NOT_ALLOWED',
        `signature algorithm ${RSA_SHA256} is not allowed`,
        { algorithms: [] },
      ],
      [
        built.base64,
        'E_SAML_ALGORITHM_NOT_ALLOWED',
        `signature algorithm ${RSA_SHA256} is not allowed`,
        { algorithms: [RSA_SHA512] },
      ],
      [
        sha1.base64,
        'E_SAML_ALGORITHM_NOT_ALLOWED',
        `signature algorithm ${RSA_SHA1} is not allowed`,
        { algorithms: [RSA_SHA1] },
      ],
      [digestSha1.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED', 'DigestMethod is not allowed', {}],
      [inclusive.base64, 'E_SAML_ALGORITHM_NOT_ALLOWED', 'CanonicalizationMethod is not exclusive C14N', {}],
      [encoded(badTransform), 'E_SAML_ALGORITHM_NOT_ALLOWED', 'Reference uses a transform that is not allowed', {}],
      [
        encoded(missingSignatureAlgorithm),
        'E_SAML_ALGORITHM_NOT_ALLOWED',
        'signature algorithm none is not allowed',
        {},
      ],
      [
        encoded(missingTransformAlgorithm),
        'E_SAML_ALGORITHM_NOT_ALLOWED',
        'Reference uses a transform that is not allowed',
        {},
      ],
      [encoded(missingDigestAlgorithm), 'E_SAML_ALGORITHM_NOT_ALLOWED', 'DigestMethod is not allowed', {}],
      [
        built.base64,
        'E_SAML_ALGORITHM_NOT_ALLOWED',
        `signature algorithm ${RSA_SHA256} is not allowed`,
        { algorithms: undefined as unknown as string[] },
      ],
    ] as Array<[string, string, string, Partial<SamlVerifyRequest>]>) {
      const error = await verifyRefusal(verifier, response, code, overrides);
      expect(error.detail).toBe(detail);
    }
  });

  it('refuses structural signature defects and reference-binding violations', async () => {
    const assertionOnly = buildResponse({ signResponse: false }).xml;
    const refusalCases: Array<[string, string]> = [
      ['missing SignedInfo', removeOnce(assertionOnly, /<(?:\w+:)?SignedInfo>[\s\S]*?<\/(?:\w+:)?SignedInfo>/)],
      [
        'duplicate SignedInfo',
        (() => {
          const block = assertionOnly.match(/<(?:\w+:)?SignedInfo>[\s\S]*?<\/(?:\w+:)?SignedInfo>/)?.[0] ?? '';
          return assertionOnly.replace(block, `${block}${block}`);
        })(),
      ],
      [
        'missing SignatureValue',
        removeOnce(assertionOnly, /<(?:\w+:)?SignatureValue>[\s\S]*?<\/(?:\w+:)?SignatureValue>/),
      ],
      [
        'duplicate SignatureValue',
        (() => {
          const block = assertionOnly.match(/<(?:\w+:)?SignatureValue>[\s\S]*?<\/(?:\w+:)?SignatureValue>/)?.[0] ?? '';
          return assertionOnly.replace(block, `${block}${block}`);
        })(),
      ],
      ['missing CanonicalizationMethod', removeOnce(assertionOnly, /<(?:\w+:)?CanonicalizationMethod[^>]*\/>/)],
      ['missing SignatureMethod', removeOnce(assertionOnly, /<(?:\w+:)?SignatureMethod[^>]*\/>/)],
      [
        'duplicate SignatureMethod',
        (() => {
          const block = assertionOnly.match(/<(?:\w+:)?SignatureMethod[^>]*\/>/)?.[0] ?? '';
          return assertionOnly.replace(block, `${block}${block}`);
        })(),
      ],
      ['missing Transforms', removeOnce(assertionOnly, /<(?:\w+:)?Transforms>[\s\S]*?<\/(?:\w+:)?Transforms>/)],
      [
        'duplicate Transforms',
        (() => {
          const block = assertionOnly.match(/<(?:\w+:)?Transforms>[\s\S]*?<\/(?:\w+:)?Transforms>/)?.[0] ?? '';
          return assertionOnly.replace(block, `${block}${block}`);
        })(),
      ],
      [
        'duplicate enveloped transform',
        assertionOnly.replace(
          `<Transform Algorithm="${ENVELOPED_TRANSFORM}"/>`,
          `<Transform Algorithm="${ENVELOPED_TRANSFORM}"/><Transform Algorithm="${ENVELOPED_TRANSFORM}"/>`,
        ),
      ],
      [
        'missing enveloped transform',
        assertionOnly.replace(/<(?:\w+:)?Transform Algorithm="[^"]*enveloped-signature"\/>/, ''),
      ],
      ['missing DigestMethod', removeOnce(assertionOnly, /<(?:\w+:)?DigestMethod[^>]*\/>/)],
      [
        'duplicate DigestMethod',
        (() => {
          const block = assertionOnly.match(/<(?:\w+:)?DigestMethod[^>]*\/>/)?.[0] ?? '';
          return assertionOnly.replace(block, `${block}${block}`);
        })(),
      ],
      ['missing DigestValue', removeOnce(assertionOnly, /<(?:\w+:)?DigestValue>[\s\S]*?<\/(?:\w+:)?DigestValue>/)],
      [
        'empty DigestValue',
        assertionOnly.replace(/<(?:\w+:)?DigestValue>[\s\S]*?<\/(?:\w+:)?DigestValue>/, '<DigestValue> </DigestValue>'),
      ],
      ['wrong reference URI', assertionOnly.replace('URI="#_assertion-1"', 'URI="#_assertion-2"')],
      [
        'duplicate reference',
        (() => {
          const block = assertionOnly.match(/<(?:\w+:)?Reference[\s\S]*?<\/(?:\w+:)?Reference>/)?.[0] ?? '';
          return assertionOnly.replace(block, `${block}${block}`);
        })(),
      ],
      ['missing reference', removeOnce(assertionOnly, /<(?:\w+:)?Reference[\s\S]*?<\/(?:\w+:)?Reference>/)],
      ['missing Reference URI', assertionOnly.replace(/ URI="#_assertion-1"/, '')],
    ];
    const detailByCase: Record<string, string> = {
      'missing SignedInfo': 'Signature carries no single SignedInfo',
      'duplicate SignedInfo': 'Signature carries no single SignedInfo',
      'missing SignatureValue': 'Signature carries no single SignatureValue',
      'duplicate SignatureValue': 'Signature carries no single SignatureValue',
      'missing CanonicalizationMethod': 'SignedInfo carries no single CanonicalizationMethod',
      'missing SignatureMethod': 'SignedInfo carries no single SignatureMethod',
      'duplicate SignatureMethod': 'SignedInfo carries no single SignatureMethod',
      'missing Transforms': 'Reference does not declare the enveloped-signature transform',
      'duplicate Transforms': 'Reference carries multiple Transforms',
      'duplicate enveloped transform': 'Reference repeats the enveloped-signature transform',
      'missing enveloped transform': 'Reference does not declare the enveloped-signature transform',
      'missing DigestMethod': 'Reference carries no single DigestMethod',
      'duplicate DigestMethod': 'Reference carries no single DigestMethod',
      'missing DigestValue': 'Reference carries no single DigestValue',
      'empty DigestValue': 'Reference carries no single DigestValue',
      'wrong reference URI': 'Reference URI does not name the signed element',
      'duplicate reference': 'SignedInfo must carry exactly one Reference',
      'missing reference': 'SignedInfo must carry exactly one Reference',
      'missing Reference URI': 'Reference URI does not name the signed element',
    };
    for (const [label, xml] of refusalCases) {
      expect(xml, label).not.toBe(assertionOnly);
      const error = await verifyRefusal(verifier, encoded(xml), 'E_SAML_SIGNATURE_INVALID');
      expect(error.detail, label).toBe(detailByCase[label]!);
    }
  });
});

describe('SamlVerifier — profile refusals with valid signatures', () => {
  const verifier = verifierFor();

  it('enforces status, issuer and destination', async () => {
    await verifyRefusal(
      verifier,
      buildResponse({ status: 'urn:oasis:names:tc:SAML:2.0:status:Responder' }).base64,
      'E_SAML_STATUS_FAILURE',
    );
    await verifyRefusal(verifier, buildResponse({ status: null }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ statusCodePresent: false }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ statusValuePresent: false }).base64, 'E_SAML_MALFORMED');

    await verifyRefusal(
      verifier,
      buildResponse({ assertionIssuer: 'https://evil.example' }).base64,
      'E_SAML_ISSUER_MISMATCH',
    );
    await verifyRefusal(
      verifier,
      buildResponse({ responseIssuer: 'https://evil.example' }).base64,
      'E_SAML_ISSUER_MISMATCH',
    );
    await verifyRefusal(verifier, buildResponse().base64, 'E_SAML_ISSUER_MISMATCH', {
      expectedIssuer: 'https://other-issuer.example',
    });
    await verifyRefusal(verifier, buildResponse({ assertionIssuer: null }).base64, 'E_SAML_MALFORMED');
    const twoIssuers = buildResponse({
      responseExtra: '<saml:Issuer>https://idp.example.test</saml:Issuer>',
    });
    await verifyRefusal(verifier, twoIssuers.base64, 'E_SAML_MALFORMED');

    await verifyRefusal(
      verifier,
      buildResponse({ destination: 'https://evil.example/acs' }).base64,
      'E_SAML_DESTINATION_MISMATCH',
    );
    await verifyRefusal(verifier, buildResponse({ destination: null }).base64, 'E_SAML_DESTINATION_MISMATCH');
  });

  it('enforces recipient and InResponseTo bindings', async () => {
    await verifyRefusal(
      verifier,
      buildResponse({ recipient: 'https://evil.example/acs' }).base64,
      'E_SAML_RECIPIENT_MISMATCH',
    );
    await verifyRefusal(
      verifier,
      buildResponse({ scdInResponseTo: '_other-request' }).base64,
      'E_SAML_IN_RESPONSE_TO_MISMATCH',
    );
    await verifyRefusal(
      verifier,
      buildResponse({ responseInResponseTo: '_other-request' }).base64,
      'E_SAML_IN_RESPONSE_TO_MISMATCH',
    );
    const noResponseInResponseTo = buildResponse({ responseInResponseTo: null });
    expect((await verifier.verify(requestFor(noResponseInResponseTo.base64))).ok).toBe(true);
    await verifyRefusal(verifier, buildResponse({ scdInResponseTo: null }).base64, 'E_SAML_IN_RESPONSE_TO_MISMATCH');
  });

  it('enforces Conditions and SubjectConfirmationData time windows', async () => {
    await verifyRefusal(verifier, buildResponse().base64, 'E_SAML_NOT_YET_VALID', {
      nowMs: TEST_NOW_MS - 61_000,
    });
    await verifyRefusal(
      verifier,
      buildResponse({ scdNotBeforeMs: TEST_NOW_MS + 30_000 }).base64,
      'E_SAML_NOT_YET_VALID',
    );
    await verifyRefusal(verifier, buildResponse({ conditionsPresent: false }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ notBeforeMs: null }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ notOnOrAfterMs: null }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ scdNotOnOrAfterMs: null }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(
      verifier,
      buildResponse({ scdNotBeforeMs: TEST_NOW_MS - 10_000, notBeforeMs: null }).base64,
      'E_SAML_MALFORMED',
    );
    await verifyRefusal(verifier, buildResponse({ issueInstant: 'not-a-date' }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(
      verifier,
      buildResponse({ assertionIssueInstant: '2026-12-20T12:00:00+08:00' }).base64,
      'E_SAML_MALFORMED',
    );
    await verifyRefusal(verifier, buildResponse({ scdNotBeforeInstant: 'not-a-date' }).base64, 'E_SAML_MALFORMED');
  });

  it('enforces audience restrictions', async () => {
    await verifyRefusal(
      verifier,
      buildResponse({ audience: 'https://other-sp.example' }).base64,
      'E_SAML_AUDIENCE_MISMATCH',
    );
    await verifyRefusal(
      verifier,
      buildResponse({ audienceRestrictionPresent: false }).base64,
      'E_SAML_AUDIENCE_MISMATCH',
    );
    await verifyRefusal(verifier, buildResponse({ audience: [] }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ audience: [''] }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(
      verifier,
      buildResponse({ audienceRestrictions: [['a'], ['b']] }).base64,
      'E_SAML_AUDIENCE_MISMATCH',
    );
  });

  it('enforces subject, NameID and bearer SubjectConfirmation', async () => {
    await verifyRefusal(verifier, buildResponse({ subjectPresent: false }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ nameIdPresent: false }).base64, 'E_SAML_MISSING_SUBJECT');
    await verifyRefusal(verifier, buildResponse({ subject: '   ' }).base64, 'E_SAML_MISSING_SUBJECT');
    await verifyRefusal(
      verifier,
      buildResponse({ subjectExtra: '<saml:NameID>second@example.test</saml:NameID>' }).base64,
      'E_SAML_MALFORMED',
    );
    await verifyRefusal(verifier, buildResponse({ bearerConfirmationCount: 0 }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(verifier, buildResponse({ bearerConfirmationCount: 2 }).base64, 'E_SAML_MALFORMED');
    await verifyRefusal(
      verifier,
      buildResponse({ confirmationMethod: 'urn:oasis:names:tc:SAML:2.0:cm:holder-of-key' }).base64,
      'E_SAML_MALFORMED',
    );
    await verifyRefusal(verifier, buildResponse({ subjectConfirmationDataPresent: false }).base64, 'E_SAML_MALFORMED');
  });

  it('refuses an Attribute without a Name', async () => {
    const built = buildResponse({
      attributeStatementExtra: '<saml:Attribute><saml:AttributeValue>x</saml:AttributeValue></saml:Attribute>',
    });
    await verifyRefusal(verifier, built.base64, 'E_SAML_MALFORMED');
  });
});

describe('SAML verifier — pinned refusal details and boundary windows', () => {
  const verifier = verifierFor();

  async function expectDetail(
    target: SamlVerifier,
    samlResponse: string,
    code: string,
    detail: string,
    overrides: Partial<SamlVerifyRequest> = {},
  ): Promise<SamlVerificationError> {
    const error = await verifyRefusal(target, samlResponse, code, overrides);
    expect(error.detail).toBe(detail);
    return error;
  }

  it('pins response, XML, structure and signature-presence refusal details', async () => {
    const built = buildResponse();
    await expectDetail(verifier, 42 as unknown as string, 'E_SAML_MALFORMED', 'SAMLResponse is not a string');
    await expectDetail(verifier, built.base64, 'E_SAML_MALFORMED', 'nowMs is not a finite epoch millisecond value', {
      nowMs: Number.POSITIVE_INFINITY,
    });
    await expectDetail(verifier, 'not base64!', 'E_SAML_MALFORMED', 'SAMLResponse is not standard base64');
    await expectDetail(
      verifierFor(METADATA_A, { maxResponseBytes: 10 }),
      built.base64,
      'E_SAML_MALFORMED',
      'SAMLResponse exceeds the configured byte limit',
    );
    await expectDetail(
      verifier,
      Buffer.from([0xff, 0xfe, 0xfd]).toString('base64'),
      'E_SAML_MALFORMED',
      'SAMLResponse is not valid UTF-8',
    );
    await expectDetail(
      verifier,
      encoded('<!-- comment only -->'),
      'E_SAML_MALFORMED',
      'SAML Response carries no document element',
    );
    await expectDetail(verifier, encoded('   '), 'E_SAML_MALFORMED', 'XML document is empty');
    await expectDetail(verifier, encoded('<'), 'E_SAML_MALFORMED', 'XML is not well formed');
    await expectDetail(
      verifier,
      encoded(`<!DOCTYPE x>${built.xml}`),
      'E_SAML_UNSAFE_XML',
      'XML contains a document type or entity declaration',
    );
    await expectDetail(verifier, encoded('<foo/>'), 'E_SAML_MALFORMED', 'root element is not samlp:Response');
    const wrongNs = built.xml.replace('urn:oasis:names:tc:SAML:2.0:protocol', 'urn:example:wrong');
    await expectDetail(verifier, encoded(wrongNs), 'E_SAML_MALFORMED', 'root element is not samlp:Response');
    await expectDetail(
      verifier,
      encoded('<samlp:Status xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"/>'),
      'E_SAML_MALFORMED',
      'root element is not samlp:Response',
    );
    await expectDetail(
      verifier,
      encoded(buildResponse({ responseVersion: '1.1' }).xml),
      'E_SAML_MALFORMED',
      'Response Version is not 2.0',
    );
    const encrypted = built.xml.replace(
      '</samlp:Status>',
      '</samlp:Status><saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"/>',
    );
    await expectDetail(verifier, encoded(encrypted), 'E_SAML_MALFORMED', 'encrypted assertions are not supported');
    const unsigned = buildResponse({ signAssertion: false, signResponse: false });
    const noAssertion = unsigned.xml.replace(/<saml:Assertion[\s\S]*<\/saml:Assertion>/, '');
    await expectDetail(
      verifier,
      encoded(noAssertion),
      'E_SAML_MALFORMED',
      'SAML Response must carry exactly one Assertion',
    );
    const assertionMatch = unsigned.xml.match(/<saml:Assertion[\s\S]*<\/saml:Assertion>/)!;
    const duplicated = unsigned.xml.replace('</samlp:Response>', `${assertionMatch[0]}</samlp:Response>`);
    await expectDetail(
      verifier,
      encoded(duplicated),
      'E_SAML_MALFORMED',
      'SAML Response must carry exactly one Assertion',
    );
    const nested = unsigned.xml
      .replace('<saml:Assertion', '<samlp:Extensions><saml:Assertion')
      .replace('</saml:Assertion>', '</saml:Assertion></samlp:Extensions>');
    await expectDetail(verifier, encoded(nested), 'E_SAML_MALFORMED', 'Assertion is not a direct child of Response');
    await expectDetail(
      verifier,
      encoded(buildResponse({ assertionVersion: '1.1' }).xml),
      'E_SAML_MALFORMED',
      'Assertion Version is not 2.0',
    );
    await expectDetail(
      verifier,
      encoded(buildResponse({ responseId: '' }).xml),
      'E_SAML_MALFORMED',
      'Response carries no ID',
    );
    await expectDetail(
      verifier,
      encoded(buildResponse({ assertionId: '' }).xml),
      'E_SAML_MALFORMED',
      'Assertion carries no ID',
    );
    const twoEmpty = buildResponse({
      signAssertion: false,
      signResponse: false,
      responseExtra:
        '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>',
    });
    await expectDetail(
      verifier,
      twoEmpty.base64,
      'E_SAML_SIGNATURE_INVALID',
      'Signature elements are duplicated or outside Response and Assertion',
    );
    const twoOnAssertion = buildResponse({
      assertionExtra: '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>',
    });
    await expectDetail(
      verifier,
      twoOnAssertion.base64,
      'E_SAML_SIGNATURE_INVALID',
      'Signature elements are duplicated or outside Response and Assertion',
    );
    const hidden = built.xml.replace(
      '<saml:AttributeStatement>',
      '<saml:AttributeStatement><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>',
    );
    await expectDetail(
      verifier,
      encoded(hidden),
      'E_SAML_SIGNATURE_INVALID',
      'Signature elements are duplicated or outside Response and Assertion',
    );
    await expectDetail(
      verifier,
      unsigned.base64,
      'E_SAML_SIGNATURE_MISSING',
      'SAML Response and Assertion are unsigned',
    );
    const duplicateIds = built.xml.replace('ID="_response-1"', 'ID="_assertion-1"');
    await expectDetail(
      verifier,
      encoded(duplicateIds),
      'E_SAML_SIGNATURE_INVALID',
      'duplicate ID value _assertion-1 in SAML document',
    );
    await expectDetail(
      verifier,
      buildResponse({ responseExtra: '<x ID="dup"/><x ID="dup"/>' }).base64,
      'E_SAML_SIGNATURE_INVALID',
      'duplicate ID value dup in SAML document',
    );
    await expectDetail(
      verifier,
      buildResponse({ responseExtra: '<x Id="dup"/><x Id="dup"/>' }).base64,
      'E_SAML_SIGNATURE_INVALID',
      'duplicate ID value dup in SAML document',
    );
    await expectDetail(
      verifier,
      buildResponse({ responseExtra: '<x id="dup"/><x id="dup"/>' }).base64,
      'E_SAML_SIGNATURE_INVALID',
      'duplicate ID value dup in SAML document',
    );
    await expectDetail(
      verifier,
      buildResponse({
        responseExtra: '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>',
      }).base64,
      'E_SAML_SIGNATURE_INVALID',
      'Signature elements are duplicated or outside Response and Assertion',
    );
  });

  it('pins status, issuer, destination and instant refusal details', async () => {
    await expectDetail(
      verifier,
      buildResponse({ status: null }).base64,
      'E_SAML_MALFORMED',
      'Response carries no single Status',
    );
    await expectDetail(
      verifier,
      buildResponse({ responseExtra: '<samlp:Status/>' }).base64,
      'E_SAML_MALFORMED',
      'Response carries no single Status',
    );
    await expectDetail(
      verifier,
      buildResponse({ statusCodePresent: false }).base64,
      'E_SAML_MALFORMED',
      'Status carries no single StatusCode',
    );
    await expectDetail(
      verifier,
      buildResponse({ statusValuePresent: false }).base64,
      'E_SAML_MALFORMED',
      'StatusCode carries no Value',
    );
    await expectDetail(
      verifier,
      buildResponse({ status: 'urn:oasis:names:tc:SAML:2.0:status:Responder' }).base64,
      'E_SAML_STATUS_FAILURE',
      'SAML status is not Success',
    );
    await expectDetail(
      verifier,
      buildResponse({ responseExtra: '<saml:Issuer>https://idp.example.test</saml:Issuer>' }).base64,
      'E_SAML_MALFORMED',
      'Response carries multiple Issuer elements',
    );
    await expectDetail(
      verifier,
      buildResponse({ responseIssuer: 'https://evil.example' }).base64,
      'E_SAML_ISSUER_MISMATCH',
      'Response issuer does not match',
    );
    await expectDetail(
      verifier,
      buildResponse({ assertionIssuer: null }).base64,
      'E_SAML_MALFORMED',
      'Assertion carries no single Issuer',
    );
    await expectDetail(
      verifier,
      buildResponse({ assertionIssuer: 'https://evil.example' }).base64,
      'E_SAML_ISSUER_MISMATCH',
      'Assertion issuer does not match',
    );
    await expectDetail(
      verifier,
      buildResponse({ destination: 'https://evil.example/acs' }).base64,
      'E_SAML_DESTINATION_MISMATCH',
      'Response destination does not match',
    );
    await expectDetail(
      verifier,
      buildResponse({ responseInResponseTo: '_other' }).base64,
      'E_SAML_IN_RESPONSE_TO_MISMATCH',
      'Response InResponseTo does not match',
    );
    await expectDetail(
      verifier,
      buildResponse({ issueInstant: 'not-a-date' }).base64,
      'E_SAML_MALFORMED',
      'Response IssueInstant is not a valid SAML instant',
    );
    await expectDetail(
      verifier,
      buildResponse({ assertionIssueInstant: 'not-a-date' }).base64,
      'E_SAML_MALFORMED',
      'Assertion IssueInstant is not a valid SAML instant',
    );
    await expectDetail(
      verifier,
      buildResponse({ conditionsPresent: false }).base64,
      'E_SAML_MALFORMED',
      'Assertion carries no single Conditions element',
    );
    await expectDetail(
      verifier,
      buildResponse({ assertionExtra: '<saml:Conditions/>' }).base64,
      'E_SAML_MALFORMED',
      'Assertion carries no single Conditions element',
    );
    await expectDetail(
      verifier,
      buildResponse({ notBeforeMs: null }).base64,
      'E_SAML_MALFORMED',
      'Conditions must carry NotBefore and NotOnOrAfter',
    );
    await expectDetail(
      verifier,
      buildResponse({ notOnOrAfterMs: null }).base64,
      'E_SAML_MALFORMED',
      'Conditions must carry NotBefore and NotOnOrAfter',
    );
    await expectDetail(verifier, buildResponse().base64, 'E_SAML_NOT_YET_VALID', 'Assertion is not valid yet', {
      nowMs: TEST_NOW_MS - 61_000,
    });
    await expectDetail(
      verifier,
      buildResponse({ notOnOrAfterMs: TEST_NOW_MS + 30_000 }).base64,
      'E_SAML_EXPIRED',
      'Assertion has expired',
      { nowMs: TEST_NOW_MS + 30_000 },
    );
    await expectDetail(verifier, buildResponse().base64, 'E_SAML_EXPIRED', 'Assertion has expired', {
      nowMs: TEST_NOW_MS + 60_000,
    });
    await expectDetail(
      verifier,
      buildResponse({ audienceRestrictionPresent: false }).base64,
      'E_SAML_AUDIENCE_MISMATCH',
      'Assertion carries no AudienceRestriction',
    );
    await expectDetail(
      verifier,
      buildResponse({ audience: [] }).base64,
      'E_SAML_MALFORMED',
      'AudienceRestriction carries no Audience',
    );
    await expectDetail(
      verifier,
      buildResponse({ audience: [''] }).base64,
      'E_SAML_MALFORMED',
      'Audience element is empty',
    );
    await expectDetail(
      verifier,
      buildResponse({ audience: 'https://other.example' }).base64,
      'E_SAML_AUDIENCE_MISMATCH',
      'Assertion audience does not match',
    );
  });

  it('pins subject, attribute, replay and metadata refusal details', async () => {
    await expectDetail(
      verifier,
      buildResponse({ subjectPresent: false }).base64,
      'E_SAML_MALFORMED',
      'Assertion carries no single Subject',
    );
    await expectDetail(
      verifier,
      buildResponse({ assertionExtra: '<saml:Subject/>' }).base64,
      'E_SAML_MALFORMED',
      'Assertion carries no single Subject',
    );
    await expectDetail(
      verifier,
      buildResponse({ nameIdPresent: false }).base64,
      'E_SAML_MISSING_SUBJECT',
      'Subject carries no NameID',
    );
    await expectDetail(
      verifier,
      buildResponse({ subjectExtra: '<saml:NameID>second@example.test</saml:NameID>' }).base64,
      'E_SAML_MALFORMED',
      'Subject carries multiple NameID elements',
    );
    await expectDetail(verifier, buildResponse({ subject: '   ' }).base64, 'E_SAML_MISSING_SUBJECT', 'NameID is empty');
    await expectDetail(
      verifier,
      buildResponse({ bearerConfirmationCount: 0 }).base64,
      'E_SAML_MALFORMED',
      'Subject must carry exactly one bearer SubjectConfirmation',
    );
    await expectDetail(
      verifier,
      buildResponse({ confirmationMethod: 'urn:oasis:names:tc:SAML:2.0:cm:holder-of-key' }).base64,
      'E_SAML_MALFORMED',
      'Subject must carry exactly one bearer SubjectConfirmation',
    );
    await expectDetail(
      verifier,
      buildResponse({ subjectConfirmationDataPresent: false }).base64,
      'E_SAML_MALFORMED',
      'SubjectConfirmation carries no SubjectConfirmationData',
    );
    await expectDetail(
      verifier,
      buildResponse({ recipient: 'https://evil.example/acs' }).base64,
      'E_SAML_RECIPIENT_MISMATCH',
      'SubjectConfirmationData recipient does not match',
    );
    await expectDetail(
      verifier,
      buildResponse({ scdNotOnOrAfterMs: null }).base64,
      'E_SAML_MALFORMED',
      'SubjectConfirmationData must carry NotOnOrAfter',
    );
    await expectDetail(
      verifier,
      buildResponse({ scdNotBeforeInstant: 'not-a-date' }).base64,
      'E_SAML_MALFORMED',
      'SubjectConfirmationData NotBefore is not a valid instant',
    );
    await expectDetail(
      verifier,
      buildResponse({ scdNotBeforeMs: TEST_NOW_MS + 30_000 }).base64,
      'E_SAML_NOT_YET_VALID',
      'SubjectConfirmationData is not valid yet',
    );
    await expectDetail(
      verifier,
      buildResponse({ scdNotOnOrAfterMs: TEST_NOW_MS + 30_000 }).base64,
      'E_SAML_EXPIRED',
      'SubjectConfirmationData has expired',
      { nowMs: TEST_NOW_MS + 30_000 },
    );
    await expectDetail(
      verifier,
      buildResponse({ scdInResponseTo: '_other' }).base64,
      'E_SAML_IN_RESPONSE_TO_MISMATCH',
      'SubjectConfirmationData InResponseTo does not match',
    );
    await expectDetail(
      verifier,
      buildResponse({
        attributeStatementExtra: '<saml:Attribute><saml:AttributeValue>x</saml:AttributeValue></saml:Attribute>',
      }).base64,
      'E_SAML_MALFORMED',
      'Attribute carries no Name',
    );
    const built = buildResponse();
    await expectDetail(
      verifierFor(METADATA_A, { replay: () => 'replay' }),
      built.base64,
      'E_SAML_ASSERTION_REPLAYED',
      'assertion has already been consumed',
    );
    await expectDetail(
      verifierFor(METADATA_A, { replay: () => 'unavailable' }),
      built.base64,
      'E_SAML_REPLAY_UNAVAILABLE',
      'replay check is unavailable',
    );
    await expectDetail(
      verifierFor(METADATA_A, {
        replay: () => {
          throw new Error('store down');
        },
      }),
      built.base64,
      'E_SAML_REPLAY_UNAVAILABLE',
      'replay check is unavailable',
    );
    const failingMetadata = new SamlVerifier({
      metadata: {
        async fetchMetadata() {
          throw new Error('metadata down');
        },
      },
    });
    await expectDetail(failingMetadata, built.base64, 'E_SAML_METADATA_UNAVAILABLE', 'metadata source failed');
    await expectDetail(
      verifierFor(METADATA_A, { pinnedCertificateThumbprints: ['0'.repeat(64)] }),
      built.base64,
      'E_SAML_METADATA_UNAVAILABLE',
      'no metadata certificate matches the pinned thumbprints',
    );
  });

  it('pins boundary windows, skew arithmetic and duplicate-ID acceptance', async () => {
    const built = buildResponse();
    const decoded = Buffer.from(built.base64, 'base64');
    const exact = verifierFor(METADATA_A, { maxResponseBytes: decoded.length });
    expect((await exact.verify(requestFor(built.base64))).ok).toBe(true);

    const conditionsBoundary = buildResponse({ scdNotBeforeMs: null });
    expect((await verifier.verify(requestFor(conditionsBoundary.base64, { nowMs: TEST_NOW_MS - 60_000 }))).ok).toBe(
      true,
    );
    expect(
      (
        await verifier.verify(
          requestFor(buildResponse({ notBeforeMs: TEST_NOW_MS + 5_000 }).base64, {
            clockSkewSeconds: 10,
          }),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifier.verify(
          requestFor(buildResponse({ scdNotBeforeMs: TEST_NOW_MS + 5_000 }).base64, {
            clockSkewSeconds: 10,
          }),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifier.verify(
          requestFor(buildResponse({ scdNotBeforeMs: TEST_NOW_MS - 10_000 }).base64, {
            nowMs: TEST_NOW_MS - 10_000,
          }),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifier.verify(
          requestFor(
            buildResponse({
              scdNotOnOrAfterMs: TEST_NOW_MS + 30_000,
              notOnOrAfterMs: TEST_NOW_MS + 60_000,
            }).base64,
            { nowMs: TEST_NOW_MS + 35_000, clockSkewSeconds: 10 },
          ),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifier.verify(
          requestFor(buildResponse({ scdInResponseTo: null, responseInResponseTo: TEST_IN_RESPONSE_TO }).base64, {
            expectedInResponseTo: undefined,
          }),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifier.verify(
          requestFor(buildResponse().base64, {
            nowMs: TEST_NOW_MS,
            expectedInResponseTo: undefined,
          }),
        )
      ).ok,
    ).toBe(true);
    const withResponseInResponseOnly = buildResponse({ scdInResponseTo: null });
    expect(
      (
        await verifier.verify(
          requestFor(withResponseInResponseOnly.base64, {
            expectedInResponseTo: undefined,
          }),
        )
      ).ok,
    ).toBe(true);
    expect((await verifier.verify(requestFor(buildResponse({ issueInstant: null }).base64))).ok).toBe(true);
    const sameElementIds = buildResponse({ responseExtra: '<x ID="same" Id="same"/>' });
    expect((await verifier.verify(requestFor(sameElementIds.base64))).ok).toBe(true);
    const reserved = buildResponse({
      attributes: [
        { name: 'jti', values: ['attacker'] },
        { name: 'iss', values: ['https://evil.example'] },
        { name: 'aud', values: ['https://evil.example'] },
      ],
    });
    const reservedResult = await verifier.verify(requestFor(reserved.base64));
    expect(reservedResult.ok).toBe(true);
    if (reservedResult.ok) {
      expect('jti' in reservedResult.principal.claims).toBe(false);
      expect(reservedResult.principal.claims['iss']).toBe(TEST_ISSUER);
      expect(reservedResult.principal.claims['aud']).toBe(TEST_AUDIENCE);
    }
  });

  it('pins the signature verification fallback detail', async () => {
    const tampered = buildResponse().xml.replace('finance', 'sales');
    await expectDetail(
      verifier,
      encoded(tampered),
      'E_SAML_SIGNATURE_INVALID',
      'signature does not verify against any trusted metadata certificate',
    );
    await expectDetail(
      verifier,
      buildResponse({ signer: 'B' }).base64,
      'E_SAML_SIGNATURE_INVALID',
      'signature does not verify against any trusted metadata certificate',
    );
  });
});

describe('SAML metadata parsing, HTTP source and cache', () => {
  it('parses metadata and normalizes the certificate thumbprint', () => {
    const document = parseSamlMetadataXml(buildMetadataXml([{ pem: TEST_CERT_A, keyName: 'key-a' }]));
    expect(document.entityId).toBe(TEST_ISSUER);
    expect(document.singleSignOnUrl).toBe(`${TEST_ISSUER}/sso`);
    expect(document.signingCertificates).toHaveLength(1);
    const certificate = document.signingCertificates[0]!;
    const parsed = new X509Certificate(TEST_CERT_A);
    expect(certificate.keyName).toBe('key-a');
    expect(certificate.pem).toBe(parsed.toString());
    expect(certificate.thumbprint).toBe(createHash('sha256').update(parsed.raw).digest('hex'));
    expect(Object.isFrozen(document)).toBe(true);
    expect(Object.isFrozen(document.signingCertificates)).toBe(true);
    expect(Object.isFrozen(certificate)).toBe(true);
  });

  it('prefers HTTP-Redirect SSO, ignores non-signing descriptors and de-duplicates certificates', () => {
    const redirect = `${TEST_ISSUER}/sso-redirect`;
    const xml = buildMetadataXml(
      [
        { pem: TEST_CERT_A, use: 'encryption' },
        { pem: TEST_CERT_A, use: 'signing' },
        { pem: TEST_CERT_A, use: 'signing' },
      ],
      { ssoUrl: redirect },
    ).replace(
      `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${redirect}"/>`,
      `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${TEST_ISSUER}/post"/><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${redirect}"/>`,
    );
    const document = parseSamlMetadataXml(xml);
    expect(document.singleSignOnUrl).toBe(redirect);
    expect(document.signingCertificates).toHaveLength(1);
    expect(document.signingCertificates[0]!.keyName).toBeUndefined();

    const postOnly = parseSamlMetadataXml(
      buildMetadataXml([{ pem: TEST_CERT_A }], { binding: 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST' }),
    );
    expect(postOnly.singleSignOnUrl).toBe(`${TEST_ISSUER}/sso`);
    const noBinding = parseSamlMetadataXml(buildMetadataXml([{ pem: TEST_CERT_A }], { binding: 'urn:example:other' }));
    expect(noBinding.singleSignOnUrl).toBeUndefined();
  });

  it('refuses malformed or untrustworthy metadata', () => {
    const invalid: Array<[string, string]> = [
      ['not XML', '<md:EntityDescriptor'],
      ['DTD', `<!DOCTYPE x>${buildMetadataXml()}`],
      ['wrong root', '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID=""/>'],
      ['wrong namespace', '<EntityDescriptor entityID="https://idp"/>'],
      [
        'missing entityID',
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata"><md:IDPSSODescriptor/></md:EntityDescriptor>',
      ],
      [
        'no IDPSSODescriptor',
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp"/>',
      ],
      [
        'two IDPSSODescriptor',
        buildMetadataXml().replace('</md:EntityDescriptor>', '<md:IDPSSODescriptor/></md:EntityDescriptor>'),
      ],
      ['no signing certificate', buildMetadataXml().replace(/<md:KeyDescriptor[\s\S]*?<\/md:KeyDescriptor>/, '')],
      [
        'invalid base64 certificate',
        buildMetadataXml().replace(
          /<ds:X509Certificate>[^<]*<\/ds:X509Certificate>/,
          '<ds:X509Certificate>!!!</ds:X509Certificate>',
        ),
      ],
      [
        'invalid certificate bytes',
        buildMetadataXml().replace(
          /<ds:X509Certificate>[^<]*<\/ds:X509Certificate>/,
          '<ds:X509Certificate>AAAA</ds:X509Certificate>',
        ),
      ],
    ];
    for (const [label, xml] of invalid) {
      expect(() => parseSamlMetadataXml(xml), label).toThrowError(SamlVerificationError);
      try {
        parseSamlMetadataXml(xml);
      } catch (error) {
        expect((error as SamlVerificationError).code, label).toBe('E_SAML_METADATA_UNAVAILABLE');
        expect((error as SamlVerificationError).detail.trim().length, label).toBeGreaterThan(0);
      }
    }
  });

  it('validates a static metadata document strictly', () => {
    const valid = metadataFrom();
    const base = {
      entityId: valid.entityId,
      singleSignOnUrl: valid.singleSignOnUrl,
      signingCertificates: valid.signingCertificates,
    };
    expect(() => new StaticSamlMetadataSource(base)).not.toThrow();
    expect(
      () =>
        new StaticSamlMetadataSource({
          entityId: valid.entityId,
          signingCertificates: valid.signingCertificates,
        }),
    ).not.toThrow();
    expect(
      () =>
        new StaticSamlMetadataSource({
          entityId: valid.entityId,
          singleSignOnUrl: undefined,
          signingCertificates: [{ pem: TEST_CERT_A, thumbprint: THUMBPRINT_A.toUpperCase() }],
        }),
    ).not.toThrow();
    expect(
      () =>
        new StaticSamlMetadataSource({
          ...base,
          signingCertificates: [{ pem: TEST_CERT_A, thumbprint: 'abc' }],
        }),
    ).toThrowError(SamlVerificationError);
    expect(() => new StaticSamlMetadataSource({ ...base, entityId: '' })).toThrowError(SamlVerificationError);
    expect(() => new StaticSamlMetadataSource({ ...base, singleSignOnUrl: 42 as unknown as string })).toThrowError(
      SamlVerificationError,
    );
    expect(() => new StaticSamlMetadataSource({ ...base, signingCertificates: [] })).toThrowError(
      SamlVerificationError,
    );
    expect(() => new StaticSamlMetadataSource({ ...base, signingCertificates: 'x' as unknown as [] })).toThrowError(
      SamlVerificationError,
    );
    expect(() => new StaticSamlMetadataSource(null as unknown as SamlMetadataDocument)).toThrowError(
      SamlVerificationError,
    );
    expect(
      () =>
        new StaticSamlMetadataSource({
          ...base,
          signingCertificates: [null as unknown as (typeof base.signingCertificates)[number]],
        }),
    ).toThrowError(SamlVerificationError);
    expect(
      () =>
        new StaticSamlMetadataSource({
          ...base,
          signingCertificates: [{ pem: 42 as unknown as string, thumbprint: THUMBPRINT_A }],
        }),
    ).toThrowError(SamlVerificationError);
    expect(
      () =>
        new StaticSamlMetadataSource({
          ...base,
          signingCertificates: [{ pem: 'not a cert', thumbprint: THUMBPRINT_A }],
        }),
    ).toThrowError(SamlVerificationError);
    expect(
      () =>
        new StaticSamlMetadataSource({
          ...base,
          signingCertificates: [{ pem: TEST_CERT_A, thumbprint: '0'.repeat(64) }],
        }),
    ).toThrowError(SamlVerificationError);
    expect(
      () =>
        new StaticSamlMetadataSource({
          ...base,
          signingCertificates: [{ pem: TEST_CERT_A, thumbprint: THUMBPRINT_A, keyName: 42 as unknown as string }],
        }),
    ).toThrowError(SamlVerificationError);
  });

  let server: Server;
  let baseUrl: string;
  let sawHeader = '';

  beforeAll(async () => {
    server = createServer((request, response) => {
      sawHeader = String(request.headers['x-test-header'] ?? '');
      if (request.url === '/metadata') {
        response.writeHead(200, { 'content-type': 'application/xml' });
        response.end(buildMetadataXml());
        return;
      }
      if (request.url === '/bad') {
        response.writeHead(200, { 'content-type': 'application/xml' });
        response.end('<not-metadata/>');
        return;
      }
      if (request.url === '/slow') {
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/xml' });
          response.end(buildMetadataXml());
        }, 200);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('fetches metadata over real HTTP and fails closed on HTTP, XML and timeout errors', async () => {
    const source = new HttpSamlMetadataSource({
      url: `${baseUrl}/metadata`,
      timeoutMs: 2_000,
      headers: { 'x-test-header': 'saml' },
    });
    const document = await source.fetchMetadata();
    expect(document.entityId).toBe(TEST_ISSUER);
    expect(sawHeader).toBe('saml');

    await expect(
      new HttpSamlMetadataSource({ url: `${baseUrl}/missing`, timeoutMs: 2_000 }).fetchMetadata(),
    ).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
    await expect(
      new HttpSamlMetadataSource({ url: `${baseUrl}/bad`, timeoutMs: 2_000 }).fetchMetadata(),
    ).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
    await expect(
      new HttpSamlMetadataSource({ url: `${baseUrl}/slow`, timeoutMs: 40 }).fetchMetadata(),
    ).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
    await expect(
      new HttpSamlMetadataSource({ url: 'http://127.0.0.1:1/missing', timeoutMs: 200 }).fetchMetadata(),
    ).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
    await expect(
      new HttpSamlMetadataSource({
        url: `${baseUrl}/metadata`,
        fetch: async () => {
          throw new Error('network down');
        },
      }).fetchMetadata(),
    ).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
    await expect(
      new HttpSamlMetadataSource({
        url: `${baseUrl}/metadata`,
        fetch: async () => ({ ok: true, status: 200, text: async () => buildMetadataXml() }),
      }).fetchMetadata(),
    ).resolves.toMatchObject({ entityId: TEST_ISSUER });
  });

  it('caches metadata with TTL, single-flight refresh, rotation grace and re-addition', async () => {
    let now = 0;
    let fetches = 0;
    const sequence = [METADATA_A, METADATA_B, METADATA_B, metadataFrom([{ pem: TEST_CERT_A }, { pem: TEST_CERT_B }])];
    const source: SamlMetadataSource = {
      async fetchMetadata() {
        fetches += 1;
        return sequence[Math.min(fetches - 1, sequence.length - 1)]!;
      },
    };
    const cache = new SamlMetadataCache({ source, ttlMs: 100, rotationGraceMs: 1_000, now: () => now });
    const first = await cache.resolve();
    expect(first.signingCertificates[0]!.thumbprint).toBe(THUMBPRINT_A);
    expect(fetches).toBe(1);
    await cache.resolve();
    expect(fetches).toBe(1);

    now = 100;
    const rotated = await cache.resolve();
    expect(fetches).toBe(2);
    expect(rotated.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);
    expect(rotated.signingCertificates[0]!.thumbprint).toBe(THUMBPRINT_B);

    now = 1_100;
    const afterGrace = await cache.resolve();
    expect(afterGrace.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B]);

    now = 1_200;
    const readded = await cache.resolve();
    expect(readded.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_A, THUMBPRINT_B]);
  });

  it('restores a certificate re-published within the grace window and views metadata without SSO', async () => {
    let now = 0;
    let fetches = 0;
    const sequence = [METADATA_A, METADATA_B, METADATA_A];
    const source: SamlMetadataSource = {
      async fetchMetadata() {
        fetches += 1;
        return sequence[Math.min(fetches - 1, sequence.length - 1)]!;
      },
    };
    const cache = new SamlMetadataCache({ source, ttlMs: 100, rotationGraceMs: 1_000, now: () => now });
    expect((await cache.resolve()).signingCertificates[0]!.thumbprint).toBe(THUMBPRINT_A);
    now = 100;
    expect((await cache.resolve()).signingCertificates.map((cert) => cert.thumbprint)).toEqual([
      THUMBPRINT_B,
      THUMBPRINT_A,
    ]);
    now = 200;
    expect((await cache.resolve()).signingCertificates.map((cert) => cert.thumbprint)).toEqual([
      THUMBPRINT_A,
      THUMBPRINT_B,
    ]);

    const withoutSso: SamlMetadataDocument = {
      entityId: TEST_ISSUER,
      signingCertificates: METADATA_A.signingCertificates,
    };
    const plain = new SamlMetadataCache({
      source: {
        async fetchMetadata() {
          return withoutSso;
        },
      },
      now: () => 0,
    });
    const document = await plain.resolve();
    expect(document.entityId).toBe(TEST_ISSUER);
    expect('singleSignOnUrl' in document).toBe(false);
  });

  it('shares one in-flight refresh and fails closed when the source fails', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowSource: SamlMetadataSource = {
      async fetchMetadata() {
        calls += 1;
        await gate;
        return METADATA_A;
      },
    };
    const cache = new SamlMetadataCache({ source: slowSource, now: () => 0 });
    const pending = [cache.resolve(), cache.resolve(), cache.resolve()];
    release?.();
    const results = await Promise.all(pending);
    expect(calls).toBe(1);
    expect(results.every((entry) => entry.entityId === TEST_ISSUER)).toBe(true);

    let failCalls = 0;
    const failing: SamlMetadataSource = {
      async fetchMetadata() {
        failCalls += 1;
        if (failCalls === 1) return METADATA_A;
        throw new Error('source failure');
      },
    };
    let now = 0;
    const flaky = new SamlMetadataCache({ source: failing, ttlMs: 10, now: () => now });
    expect((await flaky.resolve()).entityId).toBe(TEST_ISSUER);
    now = 20;
    await expect(flaky.resolve()).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
    now = 30;
    await expect(flaky.resolve()).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
    expect(failCalls).toBe(3);

    const badSource: SamlMetadataSource = {
      async fetchMetadata() {
        return { entityId: '', signingCertificates: [] };
      },
    };
    const strict = new SamlMetadataCache({ source: badSource });
    await expect(strict.resolve()).rejects.toMatchObject({ code: 'E_SAML_METADATA_UNAVAILABLE' });
  });

  it('verifies against refreshed metadata and rejects after the rotation grace expires', async () => {
    let cacheNow = 0;
    const source: SamlMetadataSource = {
      async fetchMetadata() {
        return cacheNow < 100 ? METADATA_A : METADATA_B;
      },
    };
    const verifier = new SamlVerifier({
      metadata: source,
      ttlMs: 100,
      rotationGraceMs: 500,
      now: () => cacheNow,
    });
    const signedA = buildResponse();
    expect((await verifier.verify(requestFor(signedA.base64))).ok).toBe(true);
    cacheNow = 100;
    const signedB = buildResponse({ signer: 'B' });
    expect((await verifier.verify(requestFor(signedB.base64))).ok).toBe(true);
    expect((await verifier.verify(requestFor(signedA.base64))).ok).toBe(true);
    cacheNow = 700;
    await verifyRefusal(verifier, signedA.base64, 'E_SAML_SIGNATURE_INVALID');
    expect((await verifier.verify(requestFor(signedB.base64))).ok).toBe(true);
  });

  it('pins HTTP metadata failure details', async () => {
    const cases: Array<[HttpSamlMetadataSource, string]> = [
      [
        new HttpSamlMetadataSource({ url: `${baseUrl}/missing`, timeoutMs: 2_000 }),
        'metadata endpoint answered HTTP 404',
      ],
      [
        new HttpSamlMetadataSource({ url: `${baseUrl}/bad`, timeoutMs: 2_000 }),
        'metadata root is not EntityDescriptor',
      ],
      [new HttpSamlMetadataSource({ url: `${baseUrl}/slow`, timeoutMs: 40 }), 'metadata endpoint could not be reached'],
      [
        new HttpSamlMetadataSource({ url: 'http://127.0.0.1:1/missing', timeoutMs: 200 }),
        'metadata endpoint could not be reached',
      ],
      [
        new HttpSamlMetadataSource({
          url: `${baseUrl}/metadata`,
          fetch: async () => ({ ok: false, status: 503, text: async () => 'down' }),
        }),
        'metadata endpoint answered HTTP 503',
      ],
    ];
    for (const [source, detail] of cases) {
      await expect(source.fetchMetadata()).rejects.toMatchObject({
        code: 'E_SAML_METADATA_UNAVAILABLE',
        detail,
      });
    }
  });
});

describe('SAML metadata diagnostics, cache boundaries and timer cleanup', () => {
  function metadataRefusal(run: () => unknown): SamlVerificationError {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(SamlVerificationError);
      const refusal = error as SamlVerificationError;
      expect(refusal.code).toBe('E_SAML_METADATA_UNAVAILABLE');
      return refusal;
    }
    throw new Error('expected a metadata refusal');
  }

  it('pins the exact XML refusal detail for every malformed metadata document', () => {
    const certElement = /<ds:X509Certificate>[^<]*<\/ds:X509Certificate>/;
    const cases: Array<[string, string]> = [
      [
        `<!DOCTYPE x>${buildMetadataXml()}`,
        'metadata XML was refused: XML contains a document type or entity declaration',
      ],
      ['<', 'metadata XML was refused: XML is not well formed'],
      ['<!-- comment only -->', 'metadata root is not EntityDescriptor'],
      [
        buildMetadataXml()
          .replace('<md:EntityDescriptor', '<md:EntitiesDescriptor')
          .replace('</md:EntityDescriptor>', '</md:EntitiesDescriptor>'),
        'metadata root is not EntityDescriptor',
      ],
      [
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata"><md:IDPSSODescriptor/></md:EntityDescriptor>',
        'metadata EntityDescriptor has no entityID',
      ],
      [
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp"/>',
        'metadata has no IDPSSODescriptor',
      ],
      [
        buildMetadataXml().replace('</md:EntityDescriptor>', '<md:IDPSSODescriptor/></md:EntityDescriptor>'),
        'metadata carries multiple IDPSSODescriptor elements',
      ],
      [
        buildMetadataXml().replace(/<md:KeyDescriptor[\s\S]*?<\/md:KeyDescriptor>/, ''),
        'metadata publishes no signing certificate',
      ],
      [
        buildMetadataXml().replace(certElement, '<ds:X509Certificate>!!!</ds:X509Certificate>'),
        'metadata X509Certificate is not valid base64',
      ],
      [
        buildMetadataXml().replace(certElement, '<ds:X509Certificate>AAAA</ds:X509Certificate>'),
        'metadata X509Certificate is not a valid certificate',
      ],
    ];
    for (const [xml, detail] of cases) {
      expect(metadataRefusal(() => parseSamlMetadataXml(xml)).detail, xml).toBe(detail);
    }
  });

  it('pins the exact validation refusal detail for every malformed metadata document shape', async () => {
    const valid = metadataFrom();
    const base = {
      entityId: valid.entityId,
      singleSignOnUrl: valid.singleSignOnUrl,
      signingCertificates: valid.signingCertificates,
    };
    const cert = { pem: TEST_CERT_A, thumbprint: THUMBPRINT_A };
    const invalid: Array<[unknown, string]> = [
      [null, 'metadata document is not an object'],
      ['x', 'metadata document is not an object'],
      [[], 'metadata document is not an object'],
      [{ ...base, entityId: '' }, 'metadata has no entityId'],
      [{ ...base, entityId: 5 }, 'metadata has no entityId'],
      [{ ...base, singleSignOnUrl: 42 }, 'metadata singleSignOnUrl is not a string'],
      [{ ...base, signingCertificates: [] }, 'metadata has no signingCertificates array'],
      [{ ...base, signingCertificates: 'x' }, 'metadata has no signingCertificates array'],
      [{ ...base, signingCertificates: [null] }, 'metadata certificate is not an object'],
      [{ ...base, signingCertificates: ['x'] }, 'metadata certificate is not an object'],
      [{ ...base, signingCertificates: [[]] }, 'metadata certificate is not an object'],
      [{ ...base, signingCertificates: [{ pem: TEST_CERT_A }] }, 'metadata certificate is missing pem or thumbprint'],
      [
        { ...base, signingCertificates: [{ pem: 42, thumbprint: THUMBPRINT_A }] },
        'metadata certificate is missing pem or thumbprint',
      ],
      [
        { ...base, signingCertificates: [{ pem: TEST_CERT_A, thumbprint: 42 }] },
        'metadata certificate is missing pem or thumbprint',
      ],
      [{ ...base, signingCertificates: [{ ...cert, keyName: 42 }] }, 'metadata certificate keyName is not a string'],
      [
        { ...base, signingCertificates: [{ pem: 'not a cert', thumbprint: THUMBPRINT_A }] },
        'metadata certificate is not a valid X.509 certificate',
      ],
      [
        { ...base, signingCertificates: [{ pem: TEST_CERT_A, thumbprint: '0'.repeat(64) }] },
        'metadata certificate thumbprint does not match its PEM',
      ],
    ];
    for (const [value, detail] of invalid) {
      const refusal = metadataRefusal(() => new StaticSamlMetadataSource(value as unknown as SamlMetadataDocument));
      expect(refusal.detail, detail).toBe(detail);
    }
    const withKey = await new StaticSamlMetadataSource({
      entityId: valid.entityId,
      singleSignOnUrl: 'https://idp.example.test/sso',
      signingCertificates: [{ ...cert, keyName: 'key-a' }],
    }).fetchMetadata();
    expect('singleSignOnUrl' in withKey).toBe(true);
    expect(withKey.singleSignOnUrl).toBe('https://idp.example.test/sso');
    expect(withKey.entityId).toBe(valid.entityId);
    expect(withKey.signingCertificates[0]!.keyName).toBe('key-a');
    expect(Object.isFrozen(withKey.signingCertificates[0])).toBe(true);
    expect(Object.isFrozen(withKey)).toBe(true);
    const withoutKey = await new StaticSamlMetadataSource({
      entityId: valid.entityId,
      signingCertificates: [cert],
    }).fetchMetadata();
    expect('keyName' in withoutKey.signingCertificates[0]!).toBe(false);
    expect('singleSignOnUrl' in withoutKey).toBe(false);
    const emptyUrl = await new StaticSamlMetadataSource({
      entityId: valid.entityId,
      singleSignOnUrl: '',
      signingCertificates: [cert],
    }).fetchMetadata();
    expect(emptyUrl.singleSignOnUrl).toBe('');
  });

  it('keeps optional metadata fields absent, accepts explicit signing uses and prefers redirect', async () => {
    const withoutKey = metadataFrom([{ pem: TEST_CERT_A }]);
    expect('keyName' in withoutKey.signingCertificates[0]!).toBe(false);
    expect('singleSignOnUrl' in metadataFrom([{ pem: TEST_CERT_A }], { ssoUrl: '' })).toBe(false);
    expect(parseSamlMetadataXml(buildMetadataXml([{ pem: TEST_CERT_A, use: '' }])).signingCertificates).toHaveLength(1);
    expect(
      parseSamlMetadataXml(buildMetadataXml([{ pem: TEST_CERT_A, use: 'signing' }])).signingCertificates,
    ).toHaveLength(1);
    const redirect = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
    const post = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST';
    const redirectFirst = buildMetadataXml([{ pem: TEST_CERT_A }]).replace(
      /<md:SingleSignOnService[^>]*\/>/,
      `<md:SingleSignOnService Binding="${redirect}" Location="${TEST_ISSUER}/first-redirect"/><md:SingleSignOnService Binding="${post}" Location="${TEST_ISSUER}/later-post"/>`,
    );
    expect(parseSamlMetadataXml(redirectFirst).singleSignOnUrl).toBe(`${TEST_ISSUER}/first-redirect`);
    const missingLocation = buildMetadataXml([{ pem: TEST_CERT_A }]).replace(
      /<md:SingleSignOnService[^>]*\/>/,
      `<md:SingleSignOnService Binding="${redirect}"/>`,
    );
    expect('singleSignOnUrl' in parseSamlMetadataXml(missingLocation)).toBe(false);
    const source = new StaticSamlMetadataSource(metadataFrom());
    expect(await source.fetchMetadata()).toBe(await source.fetchMetadata());
  });

  it('clears the timeout timer on both success and failure', async () => {
    vi.useFakeTimers();
    try {
      let okSignal: AbortSignal | undefined;
      const ok = new HttpSamlMetadataSource({
        url: 'http://metadata.invalid/doc',
        timeoutMs: 50,
        fetch: async (_input, init) => {
          okSignal = init.signal;
          return { ok: true, status: 200, text: async () => buildMetadataXml() };
        },
      });
      await expect(ok.fetchMetadata()).resolves.toMatchObject({ entityId: TEST_ISSUER });
      expect(okSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(okSignal?.aborted).toBe(false);

      let failSignal: AbortSignal | undefined;
      const failing = new HttpSamlMetadataSource({
        url: 'http://metadata.invalid/doc',
        timeoutMs: 50,
        fetch: async (_input, init) => {
          failSignal = init.signal;
          throw new Error('down');
        },
      });
      await expect(failing.fetchMetadata()).rejects.toMatchObject({
        detail: 'metadata endpoint could not be reached',
      });
      expect(failSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(failSignal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses Date.now by default and compares TTL and grace with nonzero clocks', async () => {
    let defaultFetches = 0;
    const defaultNowCache = new SamlMetadataCache({
      source: {
        async fetchMetadata() {
          defaultFetches += 1;
          return METADATA_A;
        },
      },
    });
    await defaultNowCache.resolve();
    await defaultNowCache.resolve();
    expect(defaultFetches).toBe(1);

    let now = 1_000;
    let fetches = 0;
    const source: SamlMetadataSource = {
      async fetchMetadata() {
        fetches += 1;
        return fetches === 1 ? METADATA_A : METADATA_B;
      },
    };
    const cache = new SamlMetadataCache({ source, ttlMs: 100, now: () => now });
    await cache.resolve();
    await cache.resolve();
    expect(fetches).toBe(1);
    now = 1_099;
    await cache.resolve();
    expect(fetches).toBe(1);
    now = 1_100;
    const refreshed = await cache.resolve();
    expect(fetches).toBe(2);
    expect(refreshed.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);
  });

  it('keeps a rotated certificate inside grace with a nonzero clock', async () => {
    let now = 10_000;
    let fetches = 0;
    const source: SamlMetadataSource = {
      async fetchMetadata() {
        fetches += 1;
        return fetches === 1 ? METADATA_A : METADATA_B;
      },
    };
    const cache = new SamlMetadataCache({ source, ttlMs: 100, rotationGraceMs: 1_000, now: () => now });
    await cache.resolve();
    now = 10_100;
    const rotated = await cache.resolve();
    expect(rotated.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);
    now = 10_200;
    const afterRefresh = await cache.resolve();
    expect(afterRefresh.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);
  });

  it('drops retirement state on re-addition and reports retired certificates in removal order', async () => {
    const metadataAB = metadataFrom([{ pem: TEST_CERT_A }, { pem: TEST_CERT_B }]);
    const metadataBA = metadataFrom([{ pem: TEST_CERT_B }, { pem: TEST_CERT_A }]);
    const metadataB = METADATA_B;
    const metadataA = metadataFrom([{ pem: TEST_CERT_A }]);
    const metadataC = metadataFrom([{ pem: TEST_CERT_B, keyName: 'key-b' }]);

    let now = 0;
    let fetches = 0;
    const sequence = [metadataAB, metadataBA, METADATA_B];
    const source: SamlMetadataSource = {
      async fetchMetadata() {
        fetches += 1;
        return sequence[Math.min(fetches - 1, sequence.length - 1)]!;
      },
    };
    const cache = new SamlMetadataCache({ source, ttlMs: 10, rotationGraceMs: 500, now: () => now });
    await cache.resolve();
    now = 10;
    await cache.resolve();
    now = 20;
    const removed = await cache.resolve();
    expect(removed.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);

    let reintroducedNow = 0;
    let reintroducedFetches = 0;
    const reintroducedSequence = [metadataA, metadataB, metadataA, metadataB, metadataB];
    const reintroduced = new SamlMetadataCache({
      source: {
        async fetchMetadata() {
          reintroducedFetches += 1;
          return reintroducedSequence[Math.min(reintroducedFetches - 1, reintroducedSequence.length - 1)]!;
        },
      },
      ttlMs: 10,
      rotationGraceMs: 500,
      now: () => reintroducedNow,
    });
    await reintroduced.resolve();
    reintroducedNow = 10;
    await reintroduced.resolve();
    reintroducedNow = 20;
    await reintroduced.resolve();
    reintroducedNow = 30;
    await reintroduced.resolve();
    reintroducedNow = 520;
    const late = await reintroduced.resolve();
    expect(late.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);

    let staleNow = 0;
    let staleFetches = 0;
    const staleSequence = [metadataAB, METADATA_B, metadataA, metadataC];
    const stale = new SamlMetadataCache({
      source: {
        async fetchMetadata() {
          staleFetches += 1;
          return staleSequence[Math.min(staleFetches - 1, staleSequence.length - 1)]!;
        },
      },
      ttlMs: 10,
      rotationGraceMs: 1_000,
      now: () => staleNow,
    });
    await stale.resolve();
    staleNow = 10;
    await stale.resolve();
    staleNow = 20;
    await stale.resolve();
    staleNow = 30;
    const final = await stale.resolve();
    expect(final.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);
  });

  it('pins cache source and pinning refusal details', async () => {
    const badSource: SamlMetadataSource = {
      async fetchMetadata() {
        return { entityId: '', signingCertificates: [] };
      },
    };
    const strict = new SamlMetadataCache({ source: badSource });
    await expect(strict.resolve()).rejects.toMatchObject({
      code: 'E_SAML_METADATA_UNAVAILABLE',
      detail: 'metadata has no entityId',
    });
    const failing: SamlMetadataSource = {
      async fetchMetadata() {
        throw new Error('source down');
      },
    };
    const failingCache = new SamlMetadataCache({ source: failing });
    await expect(failingCache.resolve()).rejects.toMatchObject({
      code: 'E_SAML_METADATA_UNAVAILABLE',
      detail: 'metadata source failed',
    });
    const pinned = new SamlMetadataCache({
      source: {
        async fetchMetadata() {
          return METADATA_A;
        },
      },
      pinnedThumbprints: ['0'.repeat(64)],
    });
    await expect(pinned.resolve()).rejects.toMatchObject({
      code: 'E_SAML_METADATA_UNAVAILABLE',
      detail: 'no metadata certificate matches the pinned thumbprints',
    });
    const pinnedMatch = new SamlMetadataCache({
      source: {
        async fetchMetadata() {
          return metadataFrom([{ pem: TEST_CERT_A }, { pem: TEST_CERT_B }]);
        },
      },
      pinnedThumbprints: [THUMBPRINT_B],
    });
    const pinnedResult = await pinnedMatch.resolve();
    expect(pinnedResult.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B]);
  });

  it('pins the metadata namespace, key use filtering and optional sign-on URL propagation', async () => {
    const wrongNamespace =
      '<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata:wrong" entityID="https://idp"><IDPSSODescriptor/></EntityDescriptor>';
    expect(metadataRefusal(() => parseSamlMetadataXml(wrongNamespace)).detail).toBe(
      'metadata root is not EntityDescriptor',
    );

    const encryptionOnly = buildMetadataXml([{ pem: TEST_CERT_A, use: 'encryption' }]);
    expect(metadataRefusal(() => parseSamlMetadataXml(encryptionOnly)).detail).toBe(
      'metadata publishes no signing certificate',
    );
    const unrelatedUse = buildMetadataXml([{ pem: TEST_CERT_A, use: 'saml:encryption' }]);
    expect(metadataRefusal(() => parseSamlMetadataXml(unrelatedUse)).detail).toBe(
      'metadata publishes no signing certificate',
    );
    const mixedUse = buildMetadataXml([
      { pem: TEST_CERT_B, use: 'encryption' },
      { pem: TEST_CERT_A, use: 'signing' },
    ]);
    expect(parseSamlMetadataXml(mixedUse).signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_A]);

    const withUrl = new SamlMetadataCache({ source: new StaticSamlMetadataSource(METADATA_A) });
    const resolvedWithUrl = await withUrl.resolve();
    expect(resolvedWithUrl.singleSignOnUrl).toBe(METADATA_A.singleSignOnUrl);
    const withoutUrlMetadata = metadataFrom([{ pem: TEST_CERT_A }], { ssoUrl: '' });
    const withoutUrl = new SamlMetadataCache({ source: new StaticSamlMetadataSource(withoutUrlMetadata) });
    const resolvedWithoutUrl = await withoutUrl.resolve();
    expect('singleSignOnUrl' in resolvedWithoutUrl).toBe(false);
  });

  it('tracks only retired certificates and clears the entry on re-addition and expiry', async () => {
    let now = 0;
    let fetches = 0;
    const sequence = [METADATA_A, METADATA_B, METADATA_A, METADATA_A];
    const cache = new SamlMetadataCache({
      source: {
        async fetchMetadata() {
          fetches += 1;
          return sequence[Math.min(fetches - 1, sequence.length - 1)]!;
        },
      },
      ttlMs: 10,
      rotationGraceMs: 500,
      now: () => now,
    });
    const retiredKeys = (): string[] => [...(Reflect.get(cache, 'retired') as Map<string, unknown>).keys()];

    const first = await cache.resolve();
    expect(first.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_A]);
    expect(retiredKeys()).toEqual([]);

    now = 10;
    const rotated = await cache.resolve();
    expect(rotated.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_B, THUMBPRINT_A]);
    expect(retiredKeys()).toEqual([THUMBPRINT_A]);

    // A reappears: its retirement is dropped before B is retired, so only B is tracked.
    now = 20;
    const readded = await cache.resolve();
    expect(readded.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_A, THUMBPRINT_B]);
    expect(retiredKeys()).toEqual([THUMBPRINT_B]);

    // B's grace expires 500 ms after it was retired; the expired entry is deleted.
    now = 520;
    const expired = await cache.resolve();
    expect(expired.signingCertificates.map((cert) => cert.thumbprint)).toEqual([THUMBPRINT_A]);
    expect(retiredKeys()).toEqual([]);
  });
});

describe('SAML principal integration — projection, policy and audit', () => {
  it('projects claims, authorizes through DecisionEngine and audits without assertion material', async () => {
    const verifier = verifierFor();
    const aliceBuild = buildResponse();
    const aliceResult = await verifier.verify(requestFor(aliceBuild.base64));
    if (!aliceResult.ok) throw new Error(aliceResult.error.message);
    const alice = aliceResult.principal;

    const bobBuild = buildResponse({
      subject: 'bob@example.test',
      attributes: [
        { name: 'department', values: ['sales'] },
        { name: 'clearance', values: ['1'] },
        { name: 'http://schemas.microsoft.com/identity/claims/tenantid', values: ['tenant-2'] },
        { name: 'http://schemas.microsoft.com/ws/2008/06/identity/claims/role', values: ['reader'] },
      ],
    });
    const bobResult = await verifier.verify(requestFor(bobBuild.base64));
    if (!bobResult.ok) throw new Error(bobResult.error.message);
    const bob = bobResult.principal;

    const aliceSubject = principalToSubject(alice);
    const bobSubject = principalToSubject(bob);
    expect(aliceSubject.tenant).toBe('tenant-1');
    expect(aliceSubject.groups).toEqual(['auditors']);
    expect(aliceSubject.roles).toEqual(['reader', 'auditor']);
    expect(aliceSubject.attributes['department']).toBe('finance');
    expect(aliceSubject.attributes['email']).toBe('alice@example.test');
    expect(bobSubject.tenant).toBe('tenant-2');
    expect(bobSubject.roles).toEqual(['reader']);

    const engine = new DecisionEngine();
    const policy: PolicySet = {
      id: 'saml-ledger-read',
      rules: [
        {
          effect: 'permit',
          subjectMatch: { type: 'principal' },
          actionMatch: 'ledger.entry:read',
          subjectCondition: {
            all: [
              { eq: ['subject.department', 'finance'] },
              { eq: ['subject.tenant', 'tenant-1'] },
              { in: ['subject.groups', ['auditors']] },
              { in: ['subject.roles', ['auditor']] },
            ],
          },
        },
      ],
    };
    const compiled = engine.compilePolicySet(policy);
    const resource = { type: 'ledger.entry', id: 'entry-1', attributes: {} };
    const aliceDecision = engine.evaluate(
      { subject: aliceSubject, resource, action: 'ledger.entry:read', context: { purpose: 'audit' } },
      compiled,
    );
    const bobDecision = engine.evaluate(
      { subject: bobSubject, resource, action: 'ledger.entry:read', context: { purpose: 'audit' } },
      compiled,
    );
    expect(aliceDecision.decision).toBe('permit');
    expect(bobDecision.decision).toBe('deny');

    const block = identityBlockFromPrincipal(alice, { verifiedAt: TEST_NOW_MS });
    const validated = validateAuditIdentityBlock(block);
    expect(validated.issuer).toBe(TEST_ISSUER);
    expect(validated.subject).toBe('alice@example.test');
    expect(validated.verifiedWith.kid).toBe(THUMBPRINT_A);
    expect(validated.verifiedWith.alg).toBe('RSA-SHA256');
    const serialized = JSON.stringify(validated);
    expect(serialized).not.toContain(aliceBuild.base64);
    expect(serialized).not.toContain('<saml');
    expect(serialized).not.toContain('<ds:Signature');
    const event = identityVerifySuccessEvent({ principal: alice, verifiedAt: TEST_NOW_MS });
    expect(event.operation).toBe('identity.verify.success');
    expect(JSON.stringify(event)).not.toContain(aliceBuild.base64);

    const failed = await verifier.verify(
      requestFor(buildResponse({ signAssertion: false, signResponse: false }).base64),
    );
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error('expected refusal');
    const failureEvent = identityVerifyFailureEvent({ error: failed.error });
    expect(failureEvent.operation).toBe('identity.verify.failure');
    expect(failureEvent.result).toBe('failure');
    expect(failureEvent.details).toEqual({
      code: 'E_SAML_SIGNATURE_MISSING',
      shape: {
        bytes: Buffer.byteLength(buildResponse({ signAssertion: false, signResponse: false }).base64, 'utf8'),
        root: 'Response',
        assertions: 1,
        signatures: 0,
      },
    });
    expect(JSON.stringify(failureEvent)).not.toContain('alice@example.test');
    expect(JSON.stringify(failureEvent)).not.toContain('finance');
  });
});
