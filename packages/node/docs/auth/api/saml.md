# SAML 2.0 Assertion Verification (opt-in)

This page documents the SAML 2.0 product surface exported from
`@agentix-e/db-node/auth`: a fail-closed XMLDSig assertion verifier, IdP metadata
sources and a metadata cache with TTL, rotation grace and certificate pinning,
the closed refusal taxonomy, Microsoft Entra ID claim aliases and an optional
replay-protection port.

It is opt-in and host-injected. The verifier performs no ambient I/O and reads
no wall clock: IdP metadata comes through a `SamlMetadataSource` port, the clock
is an explicit `nowMs` argument on every verification, and the metadata cache
lifecycle is bounded by an injected clock when a host wants deterministic tests.
A host that does not use SAML never calls any of this.

What belongs to the package and what belongs to the host IdP:

| Concern                                                                                                                                                           | Owner                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| SAML Response base64/XML parsing, DTD and entity refusal, XMLDSig verification, signature placement and Reference binding, profile conditions and claim extraction | this package (`SamlVerifier`)                                                               |
| IdP metadata parsing, certificate trust anchor validation, HTTP fetch, TTL / rotation grace / single-flight / pinning                                             | this package (`parseSamlMetadataXml`, `HttpSamlMetadataSource`, `StaticSamlMetadataSource`, `SamlMetadataCache`) |
| HTTP-Redirect AuthnRequest creation, login page, IdP session cookies, MFA, consent, Single Logout                                                               | host application / IdP browser flow                                                         |
| Assertion replay storage                                                                                                                                          | host port (`SamlReplayHook`), consulted by this package after verification                    |
| Storing verified principals as policies and audit entries                                                                                                         | host control plane using `principalToSubject`, `DecisionEngine` and the identity audit events |

The browser-facing SSO flow is intentionally not implemented: it is a property
of an IdP session, not of a database middleware package. The host completes the
HTTP-Redirect / HTTP-POST exchange with the IdP and hands the posted
base64-encoded SAML Response to `SamlVerifier`.

---

## Closed refusal taxonomy

`SamlFailureCode` is a closed union of seventeen codes: `E_SAML_MALFORMED`,
`E_SAML_UNSAFE_XML`, `E_SAML_SIGNATURE_MISSING`, `E_SAML_ALGORITHM_NOT_ALLOWED`,
`E_SAML_SIGNATURE_INVALID`, `E_SAML_STATUS_FAILURE`, `E_SAML_ISSUER_MISMATCH`,
`E_SAML_AUDIENCE_MISMATCH`, `E_SAML_DESTINATION_MISMATCH`,
`E_SAML_RECIPIENT_MISMATCH`, `E_SAML_IN_RESPONSE_TO_MISMATCH`,
`E_SAML_NOT_YET_VALID`, `E_SAML_EXPIRED`, `E_SAML_MISSING_SUBJECT`,
`E_SAML_METADATA_UNAVAILABLE`, `E_SAML_ASSERTION_REPLAYED` and
`E_SAML_REPLAY_UNAVAILABLE`. A caller branches on the code, never on an error
message.

`SamlVerificationError` carries `code`, a diagnostic `detail`, and a
`SamlResponseShape` (`bytes`, `root`, `assertions`, `signatures`). The shape is
carryable metadata derived before structural validation: it never contains the
response text, assertion XML, a signature value or claim material.

```typescript
import { SamlVerificationError } from '@agentix-e/db-node/auth';

const error = new SamlVerificationError('E_SAML_MALFORMED', 'response is not standard base64');
error.code; // 'E_SAML_MALFORMED'
error.shape; // { bytes: 0, root: null, assertions: 0, signatures: 0 }
```

`identityVerifyFailureEvent` accepts a `SamlVerificationError` and emits the
same `identity.verify.failure` audit record as the OIDC verifier: the closed
code plus the non-secret response shape, with no assertion or signature text.

---

## Verifier (`SamlVerifier`)

`SamlVerifier` accepts a `SamlVerifierOptions` object: the `metadata` source plus
optional `ttlMs`, `rotationGraceMs`, `now`, `pinnedCertificateThumbprints`
forwarded to its metadata cache, `maxResponseBytes` (default 1 MiB) and an
optional `replay` hook (`SamlReplayHook`).

Every call to `verify` takes a `SamlVerifyRequest` and returns a
`SamlVerifyResult`, either `{ ok: true, principal }` or `{ ok: false, error }`.
`SAML_SIGNATURE_ALGORITHMS` is the fixed supported set — RSA-SHA256 and
RSA-SHA512 XMLDSig SignatureMethod URIs. The request's `algorithms` allow-list
is mandatory: an absent, empty or non-array value accepts nothing, and SHA-1 or
symmetric algorithms are never in the product set. `clockSkewSeconds` tolerates
small clock differences for `Conditions` and `SubjectConfirmationData` windows
(default 0; non-finite or negative values behave as 0).

Verification order is fail-closed at every step:

1. request and `nowMs` are validated; strict standard base64 is decoded and
   bounded by `maxResponseBytes`; UTF-8 is decoded fatally;
2. XML is parsed with a hard refusal of `<!DOCTYPE` and `<!ENTITY` before the
   parser sees it (`E_SAML_UNSAFE_XML`);
3. the root must be `samlp:Response` Version 2.0; `EncryptedAssertion` is
   refused; the document must carry exactly one `saml:Assertion` Version 2.0 as
   a direct child of the Response, with non-empty `ID`s and no duplicate `ID`,
   `Id` or `id` values in the document;
4. at least one XMLDSig `Signature` must be on the Response and/or the
   Assertion itself, at most one on each; signatures anywhere else are refused;
5. the IdP metadata is resolved through the cache (`E_SAML_METADATA_UNAVAILABLE`
   on any metadata failure) and one of its signing certificates must verify the
   signature;
6. each signature's `SignedInfo` must carry a single `CanonicalizationMethod`
   naming exclusive C14N, a single `SignatureMethod` inside both the request
   allow-list and `SAML_SIGNATURE_ALGORITHMS`, a single `Reference` whose `URI`
   names the signed element (`#<parent ID>`), an allowed transform set with
   exactly one `enveloped-signature` transform, a single SHA-256 or SHA-512
   `DigestMethod` and a non-empty `DigestValue`; this signature-wrapping
   binding plus the duplicate-ID check prevents a signed assertion from being
   swapped or re-wrapped;
7. `Status` must be structurally valid and its `StatusCode` must be `Success`;
8. Response `Issuer` (when present) and Assertion `Issuer` must equal
   `expectedIssuer`; `Destination` must equal `expectedDestination`; when
   `expectedInResponseTo` is supplied, a present Response `InResponseTo` must
   match;
9. `Conditions` must be present with `NotBefore` and `NotOnOrAfter`; every
   `AudienceRestriction` must carry at least one non-empty `Audience`, and at
   least one `Audience` must equal `expectedAudience`;
10. `Subject` must carry exactly one non-empty `NameID` and exactly one bearer
    `SubjectConfirmation` with `SubjectConfirmationData` whose `Recipient`
    equals `expectedRecipient`, whose `NotOnOrAfter` is present and in the
    future (within skew), whose optional `NotBefore` is in the past (within
    skew) and whose optional `InResponseTo` matches `expectedInResponseTo`;
11. `AttributeStatement` attributes are collected; an attribute without a
    `Name` is refused;
12. when a `replay` hook is configured it is consulted with a
    `SamlReplayContext` (`principal`, `assertionId`, `responseId`) and must
    answer `SamlReplayVerdict` `fresh`: `replay` returns
    `E_SAML_ASSERTION_REPLAYED`, and `unavailable`, an unknown answer or a
    thrown/rejected hook fails closed as `E_SAML_REPLAY_UNAVAILABLE`.

On success the returned `SsoPrincipal` is structurally identical to the OIDC
verifier's principal: `principalId` is `iss|sub`, `issuer`, `subject`,
`audience`, the frozen `claims` object, `claimsDigest` computed by
`ssoClaimsDigest`, `verifiedWith` (`kid` is the SHA-256 hex thumbprint of the
metadata signing certificate, `alg` is `RSA-SHA256` or `RSA-SHA512`) and
`expiresAt` in epoch milliseconds (the earlier of the Conditions and
SubjectConfirmationData expiries). Claim projection, `DecisionEngine` and the
audit identity block therefore work unchanged across OIDC and SAML.

```typescript
import {
  HttpSamlMetadataSource,
  SAML_SIGNATURE_ALGORITHMS,
  SamlVerifier,
  type SamlVerifyResult,
} from '@agentix-e/db-node/auth';

const verifier = new SamlVerifier({
  metadata: new HttpSamlMetadataSource({
    url: 'https://idp.example.test/realms/db-stack/protocol/saml/descriptor',
    timeoutMs: 3_000,
  }),
  ttlMs: 300_000,
  rotationGraceMs: 300_000,
});

async function authenticate(samlResponse: string, requestId: string): Promise<SamlVerifyResult> {
  return verifier.verify({
    samlResponse,
    nowMs: Date.now(),
    expectedIssuer: 'https://idp.example.test/realms/db-stack',
    expectedAudience: 'https://db-stack.test/saml',
    expectedRecipient: 'https://db-stack.test/acs',
    expectedDestination: 'https://db-stack.test/acs',
    expectedInResponseTo: requestId,
    algorithms: [...SAML_SIGNATURE_ALGORITHMS],
    clockSkewSeconds: 30,
  });
}
```

A refusal returns the closed code with the response shape and never echoes the
response, its signature or its claims:

```typescript
import {
  HttpSamlMetadataSource,
  SAML_SIGNATURE_ALGORITHMS,
  SamlVerifier,
} from '@agentix-e/db-node/auth';

const verifier = new SamlVerifier({
  metadata: new HttpSamlMetadataSource({ url: 'https://idp.example.test/descriptor' }),
});

const result = await verifier.verify({
  samlResponse: 'not-base64',
  nowMs: Date.now(),
  expectedIssuer: 'https://idp.example.test',
  expectedAudience: 'https://db-stack.test/saml',
  expectedRecipient: 'https://db-stack.test/acs',
  expectedDestination: 'https://db-stack.test/acs',
  algorithms: [...SAML_SIGNATURE_ALGORITHMS],
});
if (!result.ok) {
  result.error.code; // 'E_SAML_MALFORMED'
  result.error.shape.bytes; // UTF-8 byte length of the submitted response
}
```

---

## Entra-compatible claim aliases

SAML attribute names are preserved verbatim in `principal.claims`. Well-known
Microsoft Entra ID claim URIs and common SAML attribute names are additionally
projected onto canonical short names through `SAML_CLAIM_ALIASES`, covering
`email`, `name`, `oid`, `identityProvider`, `tenant`, `roles`, `groups`,
`givenName` and `familyName`. An alias never overwrites a reserved SAML claim
(`iss`, `aud`, `sub`, `exp`, `nbf`, `iat`, `jti`) or an attribute already
asserted under that name, so a spoofed `sub` or `exp` attribute cannot displace
the verified values.

```typescript
import { SAML_CLAIM_ALIASES } from '@agentix-e/db-node/auth';

SAML_CLAIM_ALIASES['http://schemas.microsoft.com/identity/claims/tenantid']; // 'tenant'
SAML_CLAIM_ALIASES['http://schemas.microsoft.com/ws/2008/06/identity/claims/role']; // 'roles'
```

---

## Metadata (`parseSamlMetadataXml`, `SamlMetadataCache`)

`parseSamlMetadataXml` turns an IdP metadata XML document into a frozen
`SamlMetadataDocument`: the `entityId`, an optional `singleSignOnUrl` preferring
HTTP-Redirect over HTTP-POST, and the deduplicated `signingCertificates`.
Certificates are strict standard base64, validated with `node:crypto`'s
`X509Certificate`, and each `SamlSigningCertificate` carries its PEM, optional
`KeyName` and SHA-256 DER thumbprint. Only `use="signing"` (or `use` omitted)
key descriptors are accepted; malformed or empty metadata fails closed as
`E_SAML_METADATA_UNAVAILABLE`.

The metadata document is the only trust anchor. A certificate embedded in an
assertion's `KeyInfo` is never treated as trusted.

`StaticSamlMetadataSource` wraps a pre-validated document for deployments that
ship metadata in configuration. `HttpSamlMetadataSource` fetches the metadata
URL with an injectable `SamlMetadataFetch` (defaulting to `globalThis.fetch`),
an optional timeout (default 5 000 ms) and optional headers; every HTTP,
network, timeout and parse failure maps to `E_SAML_METADATA_UNAVAILABLE`.

`SamlMetadataCache` caches the document for `ttlMs` (default 300 000 ms),
shares one in-flight refresh across concurrent callers, keeps certificates
removed by the IdP valid for `rotationGraceMs` (default 300 000 ms) so an
assertion signed just before rotation still verifies, and restores a
certificate republished within that window. When `pinnedCertificateThumbprints`
is configured, only listed certificates verify; if none remains, resolution
fails closed. A refresh failure fails closed instead of serving an expired
document.

```typescript
import {
  SamlMetadataCache,
  StaticSamlMetadataSource,
  parseSamlMetadataXml,
} from '@agentix-e/db-node/auth';

const document = parseSamlMetadataXml(metadataXml);
const source = new StaticSamlMetadataSource(document);
const cache = new SamlMetadataCache({
  source,
  ttlMs: 300_000,
  rotationGraceMs: 300_000,
  pinnedThumbprints: [document.signingCertificates[0]?.thumbprint ?? ''],
});
const resolved = await cache.resolve();
resolved.signingCertificates.length;
```

---

## Replay protection

SAML Responses are bearer assertions and can be replayed within their validity
window. The verifier does not mandate a storage backend; a host supplies a
`SamlReplayHook` that records `assertionId` (keyed in `SamlReplayContext`) and
returns `fresh`, `replay` or `unavailable`. The hook runs only after every
cryptographic and profile check has passed, so rejected responses never consume
replay state.

```typescript
import {
  HttpSamlMetadataSource,
  SamlVerifier,
  type SamlReplayHook,
} from '@agentix-e/db-node/auth';

const replay: SamlReplayHook = async (context) => {
  const alreadySeen = await replayStore.has(context.assertionId);
  if (alreadySeen) return 'replay';
  await replayStore.remember(context.assertionId, context.principal.expiresAt);
  return 'fresh';
};

const verifier = new SamlVerifier({
  metadata: new HttpSamlMetadataSource({ url: 'https://idp.example.test/descriptor' }),
  replay,
});
```

---

## Real IdP interoperability evidence

The acceptance suite `e2e/tests/real-idp-saml.test.ts` drives a real **Keycloak
26.0.7** (`quay.io/keycloak/keycloak:26.0.7`) through the complete browser SSO
flow: it encodes an HTTP-Redirect AuthnRequest, fetches the Keycloak login page,
posts credentials through the real login form and captures the signed Http-Post
SAMLResponse. The GitHub Runner's `e2e-host-infra` job imports
`e2e/fixtures/keycloak/db-stack-realm.json` and runs the suite with
`DBSTACK_KEYCLOAK_URL` and `DBSTACK_REQUIRE_REAL_IDP=1`; a missing IdP makes the
suite fail rather than skip. Keycloak's realm fixture configures a SAML 2.0
client with exclusive-C14N RSA-SHA256 signing and Entra-style URI attribute
mappers for email, tenant, roles and groups.

| Criterion | Evidence                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SIDP-1    | Real metadata names the IdP entity, HTTP-Redirect SSO binding and signing certificate; `parseSamlMetadataXml` and `HttpSamlMetadataSource` accept it                          |
| SIDP-2    | `SamlVerifier` accepts a fresh Keycloak-signed Response, preserves raw Entra URI attributes and canonical aliases, and reports the metadata certificate thumbprint as the `kid` |
| SIDP-3    | `principalToSubject` and `DecisionEngine` permit, deny and apply deny-overrides on the IdP's real assertions                                                                   |
| SIDP-4    | Real signed assertions fail closed: tampering, stripped signatures, wrong audience/issuer/destination/recipient/InResponseTo, expiry, not-yet-valid, algorithm allow-list, replay, unavailable replay store and unavailable metadata, while Keycloak rejects bad credentials |
| SIDP-5    | The audit identity block and events built from the real principal validate without carrying assertion, signature or certificate material                                       |
| SIDP-6    | The metadata cache refreshes against the real descriptor endpoint after its TTL and enforces pinned thumbprints                                                               |
