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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
      responseExtra: '<samlp:Extensions><x ID=""/></samlp:Extensions>',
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
    for (const [label, xml] of refusalCases) {
      expect(xml, label).not.toBe(assertionOnly);
      await verifyRefusal(verifier, encoded(xml), 'E_SAML_SIGNATURE_INVALID');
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
