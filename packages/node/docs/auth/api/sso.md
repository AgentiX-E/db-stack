# SSO / OIDC Verification, Claim Projection and Identity Audit (opt-in)

This page documents the SSO/OIDC product surface exported from
`@agentix-e/db-node/auth`: a fail-closed token verifier with a JWKS cache, a
canonical claim-to-subject projection, a typed audit identity block, the named
identity audit operations, and the shared conformance vectors. The companion
SAML 2.0 assertion verifier is documented on [SAML 2.0 Verification](saml.md);
both protocols produce the same `SsoPrincipal`, projection subject and audit
identity block.

It is opt-in and host-injected. The verifier performs no ambient I/O and reads
no wall clock: the JWKS source is a port (`JwksSource`), the clock is an
explicit `nowMs` argument to every verification, and the cache lifecycle is
bounded by an injected clock when a host wants deterministic tests. A host that
does not use SSO never calls any of this.

What belongs to the package and what belongs to the host IdP:

| Concern                                                                                                                                              | Owner                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Compact JWS parsing, algorithm allow-list, signature verification, `exp`/`nbf`/`iss`/`aud`/`sub` validation, JWKS TTL/rotation/single-flight/pinning | this package (`SsoVerifier`, `JwksCache`)                                   |
| Fetching the JWKS over HTTP                                                                                                                          | host adapter (`HttpJwksSource`), or a host-supplied `JwksSource`            |
| Login page, authorization code flow, PKCE, session cookies, revocation lists, MFA, consent                                                           | host IdP / application                                                      |
| Storing verified principals as policies and audit entries                                                                                            | host control plane using `principalToSubject` and the identity audit events |

The OIDC authorization-code/PKCE dance and session cookies are intentionally
not implemented: they are properties of a browser-facing IdP session, not of a
database middleware package. A host that completes those flows hands the
resulting ID/access token to `SsoVerifier`.

---

## Closed refusal taxonomy

`SsoFailureCode` is a closed union of twelve codes: `E_MALFORMED_TOKEN`,
`E_ALGORITHM_NOT_ALLOWED`, `E_UNKNOWN_KID`, `E_BAD_SIGNATURE`,
`E_TOKEN_EXPIRED`, `E_TOKEN_NOT_YET_VALID`, `E_ISSUER_MISMATCH`,
`E_AUDIENCE_MISMATCH`, `E_MISSING_SUBJECT`, `E_JWKS_UNAVAILABLE`,
`E_TOKEN_REVOKED` and `E_REVOCATION_UNAVAILABLE`. A caller branches on the
code, never on an error message.

`SsoVerificationError` carries `code`, a diagnostic `detail`, and a `SsoTokenShape`
(`segments`, `alg`, `kid`, `bytes`) computed before structural validation. The
shape is carryable metadata: it contains no token text, signature or claims.
`describeTokenShape` derives it from any input, including non-strings, and is
safe to call on malformed or hostile input.

```typescript
import { describeTokenShape, SsoVerificationError } from '@agentix-e/db-node/auth';

const shape = describeTokenShape('not-a-jws');
const error = new SsoVerificationError('E_MALFORMED_TOKEN', 'token is not a compact JWS', shape);
error.code; // 'E_MALFORMED_TOKEN'
error.shape; // { segments: 1, alg: null, kid: null, bytes: 9 }
```

---

## Verifier (`SsoVerifier`)

`SsoVerifier` accepts a `SsoVerifierOptions` object: the `jwks` source plus
optional `ttlMs`, `rotationGraceMs`, `now`, `pinnedThumbprints` forwarded to
its key cache, and an optional `revocation` hook (`SsoRevocationHook`).
`SSO_ALGORITHMS` is the fixed supported set — `RS256`, `ES256`
and `PS256` — and `SsoAlgorithm` names its members.

Every call to `verify` takes a `SsoVerifyRequest` and returns an
`SsoVerifyResult`, either `{ ok: true, principal }` or `{ ok: false, error }`.
The request's `algorithms` allow-list is mandatory: an absent, empty or
non-array value accepts nothing. `alg: none` and symmetric algorithms are never
in `SSO_ALGORITHMS`, so they are refused as `E_ALGORITHM_NOT_ALLOWED` even if a
caller lists them. `clockSkewSeconds` tolerates small clock differences for
`exp` and `nbf` (default 0; non-finite or negative values behave as 0).

Verification order is fail-closed at every step:

1. token and `nowMs` are validated; the compact JWS is parsed;
2. the header algorithm must be in both the request allow-list and
   `SSO_ALGORITHMS`;
3. the header must carry a non-empty `kid` resolved through `JwksCache`;
4. a key published with its own `alg` must name the same algorithm, and its
   `kty`/`crv` must fit the algorithm before any cryptographic work;
5. the signature is checked with `node:crypto` (RS256, PSS with 32-byte salt
   for PS256, IEEE P1363 for ES256);
6. `exp` must be a finite number; `exp`/`nbf`/`iss`/`aud`/`sub` are enforced,
   with `aud` accepted as a string or an array of strings;
7. when a `revocation` hook is configured it is consulted with an
   `SsoRevocationContext` (`principal` and the token) and must answer
   `SsoRevocationVerdict` `active`: `revoked` returns `E_TOKEN_REVOKED`, and
   `unavailable`, an unknown answer or a thrown/rejected hook fails closed as
   `E_REVOCATION_UNAVAILABLE` (the hook never runs when any earlier check
   failed).

On success the returned `SsoPrincipal` is deeply frozen: `principalId` is
`iss|sub`, `issuer`, `subject`, `audience` (string or frozen array), the full
`claims` object, `claimsDigest`, `verifiedWith` (`kid` and `alg`), and
`expiresAt` in epoch milliseconds. The digest is computed by `ssoClaimsDigest`
over the canonical JSON of the complete claim set under its own domain
separator, so reordering object members yields the same digest.

```typescript
import { HttpJwksSource, SSO_ALGORITHMS, SsoVerifier, type SsoVerifyResult } from '@agentix-e/db-node/auth';

const verifier = new SsoVerifier({
  jwks: new HttpJwksSource({ url: 'https://idp.example/.well-known/jwks.json', timeoutMs: 3_000 }),
  ttlMs: 300_000,
  rotationGraceMs: 300_000,
});

async function authenticate(token: string): Promise<SsoVerifyResult> {
  return verifier.verify({
    token,
    nowMs: Date.now(),
    expectedIssuer: 'https://idp.example',
    expectedAudience: 'db-stack',
    algorithms: [...SSO_ALGORITHMS],
    clockSkewSeconds: 30,
  });
}
```

A refusal returns the closed code with the request's token shape and never
echoes the token, its signature or its claims:

```typescript
import { SsoVerifier, StaticJwksSource, type SsoVerifyResult } from '@agentix-e/db-node/auth';

const verifier = new SsoVerifier({ jwks: new StaticJwksSource([]) });
const refusal: SsoVerifyResult = await verifier.verify({
  token: 'a.b.c',
  nowMs: 1_800_000_000_000,
  expectedIssuer: 'https://idp.example',
  expectedAudience: 'db-stack',
  algorithms: ['RS256'],
});
if (!refusal.ok) refusal.error.code; // the closed code to branch on
```

---

## JWKS sources, cache and thumbprints

`JwksSource` is the port: `fetchJwks(): Promise<SsoJwksDocument>`, where a
`SsoJwksDocument` is `{ keys: SsoJwk[] }` and `SsoJwk` carries public members
only (`kty`, optional `kid`, `alg`, `use`, `crv`, `n`, `e`, `x`, `y`, plus any
extra members preserved).

- `StaticJwksSource` publishes a frozen copy of keys supplied at construction
  (config-driven deployment or tests).
- `HttpJwksSource` fetches the document with a bounded timeout, optional
  `headers`, and an injectable `JwksFetch` implementation (default
  `globalThis.fetch`). `HttpJwksSourceOptions` carries `url`, `fetch`,
  `timeoutMs` (default 5 000) and `headers`. Non-2xx responses, non-JSON
  bodies, unreachable endpoints and invalid documents all raise
  `E_JWKS_UNAVAILABLE`.
- `validateJwksDocument` strictly validates the decoded JSON: an object with a
  `keys` array of objects carrying a non-empty string `kty`, and any of
  `kid`/`alg`/`use`/`crv`/`n`/`e`/`x`/`y` when present must be strings. The
  result is frozen; nothing is guessed.

`JwksCache` (configured by `JwksCacheOptions`) owns key lifecycle:

- keys are cached for `ttlMs` (default 300 000) and refreshed on expiry or on
  an unknown `kid`;
- concurrent refreshes are single-flight: one fetch serves every waiter;
- keys that leave the document are retired and still resolve for
  `rotationGraceMs` (default 300 000) with their original retirement time; a
  key re-added to the document returns to the active set;
- entries with `use` other than `sig` and entries without a `kid` are ignored;
- a refresh failure fails closed with `E_JWKS_UNAVAILABLE` instead of trusting
  a stale key past its TTL; the next call retries;
- optional `pinnedThumbprints` restricts the active set to keys whose
  thumbprint matches one of the pins.

`jwkThumbprint` computes the SHA-256 thumbprint over the canonical members of
an RSA (`e`, `kty`, `n`) or EC (`crv`, `kty`, `x`, `y`) JWK; a JWK lacking the
members its key type requires raises `E_JWKS_UNAVAILABLE`.
`matchesJwkThumbprint` compares a computed thumbprint with an expected one
using a constant-time comparison and returns `false` (never throws) for a
malformed JWK or a length mismatch.

```typescript
import {
  HttpJwksSource,
  JwksCache,
  describeTokenShape,
  jwkThumbprint,
  matchesJwkThumbprint,
  validateJwksDocument,
  type SsoJwk,
} from '@agentix-e/db-node/auth';

const document = validateJwksDocument({ keys: [] });
const source = new HttpJwksSource({ url: 'https://idp.example/.well-known/jwks.json' });
const cache = new JwksCache({ source, ttlMs: 60_000, rotationGraceMs: 120_000 });
const jwk: SsoJwk = { kty: 'RSA', n: 'base64url', e: 'AQAB', kid: 'k1', use: 'sig' };
const thumb = jwkThumbprint(jwk);
matchesJwkThumbprint(jwk, thumb); // true
document.keys.length; // 0
cache.constructor.name; // 'JwksCache'
describeTokenShape('a.b.c').segments; // 3
```

---

## Claim projection (`principalToSubject`)

`principalToSubject` turns a verified `SsoPrincipal` into an `SsoSubject`
(configured by `SsoClaimProjectionOptions`): type `principal`, `id` and
`principalId` equal to `iss|sub`, the `claimsDigest`, and:

- `attributes`: every claim not named by `reservedClaims` (default
  `RESERVED_CLAIMS`: `iss`, `aud`, `sub`, `exp`, `iat`, `nbf`, `jti`), copied
  verbatim with its original JSON type — numbers, booleans, arrays and nested
  objects are preserved, never stringified or dropped;
- `groups`: from the `groupsClaim` (default `groups`), accepting a non-empty
  string or filtering a string array;
- `roles`: from the `rolesClaim` (default `roles`) with the same normalisation;
- `tenant`: from the `tenantClaim` (default `tenant`) only when it is a
  non-empty string.

The projection is deterministic: equal claim sets with members in any order
produce equal subjects and equal digests. `SsoSubject` is structurally
assignable to the subject of a `DecisionRequest` evaluated by `DecisionEngine`.

```typescript
import { RESERVED_CLAIMS, principalToSubject, type SsoSubject } from '@agentix-e/db-node/auth';

const subject: SsoSubject = principalToSubject(caughtPrincipal);
subject.type; // 'principal'
subject.attributes; // every non-reserved claim, types preserved
subject.groups; // e.g. ['platform', 'secops']
subject.roles; // e.g. ['admin', 'auditor']
RESERVED_CLAIMS.includes('sub'); // true
```

(`caughtPrincipal` stands for the `principal` returned by a successful
`SsoVerifier.verify` call.)

---

## Typed audit identity block

The audit chain's frozen 13-element pre-image (`db-node/audit/chain/v1`) is
unchanged. The identity block lives inside `AuditEntry.details.identity`, which
the pre-image already covers as `details`: sealing, anchoring, projection and
cluster/federation carriage need no format change, trails without identities
stay byte-identical, and any edit to an identity field is reported by
`verifyTrail` as a `content` failure at that entry.

`AuditIdentityBlock` (layout `AUDIT_IDENTITY_VERSION`, currently 1) contains `version`,
`principalId`, `issuer`, `subject`, `audience` (string or string array),
`claims`, `claimsDigest`, `verifiedWith` (`kid`, `alg`), `verifiedAt` (epoch
milliseconds) and optional `redactedClaims`. It never contains a raw token,
token signature or ID token.

- `validateAuditIdentityBlock` validates an untrusted value strictly: unknown
  top-level fields (including `token`, `signature` or `idToken`) are refused by
  name with `AuditIdentityError` (`E_IDENTITY_BLOCK_INVALID`), as are an
  unknown version, missing or empty members, a malformed audience, a
  non-object `claims`, a digest that is not 64 lowercase hex characters, a
  non-finite `verifiedAt`, and malformed `redactedClaims`. The returned block
  is a deeply frozen copy.
- `identityBlockFromPrincipal` builds a block from a verified principal
  (`AuditIdentityOptions`: `verifiedAt` and optional `redactedClaims`).
  Redaction removes the named claims from the stored `claims` map while
  `claimsDigest` stays over the complete set, so PII minimisation does not
  change identity equivalence. Naming a claim that is not present, or an empty
  redaction name, raises `AuditIdentityError`.
- `withAuditIdentity` copies `details` and attaches a validated block under
  `identity`; `readAuditIdentity` returns the validated block for an audit
  entry, `null` when absent, and raises `AuditIdentityError` for a malformed
  block.

```typescript
import {
  SsoVerificationError,
  identityAttributeChangedEvent,
  identityAuthorizeEvent,
  identityBlockFromPrincipal,
  identityKeyRotatedEvent,
  identityVerifyFailureEvent,
  identityVerifySuccessEvent,
  readAuditIdentity,
  validateAuditIdentityBlock,
  withAuditIdentity,
  type AuditIdentityBlock,
  type IdentityAuditEvent,
} from '@agentix-e/db-node/auth';

const block: AuditIdentityBlock = identityBlockFromPrincipal(verifiedPrincipal, {
  verifiedAt: 1_800_000_000_000,
  redactedClaims: ['email'],
});
validateAuditIdentityBlock(block); // frozen copy
const details = withAuditIdentity({ source: 'gateway' }, block);
const success: IdentityAuditEvent = identityVerifySuccessEvent({
  principal: verifiedPrincipal,
  verifiedAt: 1_800_000_000_000,
  redactedClaims: ['email'],
});
const failure: IdentityAuditEvent = identityVerifyFailureEvent({
  error: new SsoVerificationError('E_BAD_SIGNATURE', 'token signature does not verify', {
    segments: 3,
    alg: 'RS256',
    kid: 'k1',
    bytes: 420,
  }),
});
void success;
void failure;
void identityAuthorizeEvent;
void identityAttributeChangedEvent;
void identityKeyRotatedEvent;
readAuditIdentity({ details }); // AuditIdentityBlock
```

---

## Named identity audit operations

`SSO_AUDIT_OPERATIONS` is the closed vocabulary of five operations, and
`SsoAuditOperation` names their union:

| Operation                    | Builder                         | Result / severity                                            | Details                                                                     |
| ---------------------------- | ------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `identity.verify.success`    | `identityVerifySuccessEvent`    | `success` / `info`                                           | `identity` block (actor defaults to the principal id, resource `sso:token`) |
| `identity.verify.failure`    | `identityVerifyFailureEvent`    | `failure` / `warning`                                        | only `code` and the non-secret `shape`                                      |
| `identity.authorize`         | `identityAuthorizeEvent`        | `success` / `info` for permit, `denied` / `warning` for deny | `decision`, `policyIds`, `claimsDigest`, optional `identity`                |
| `identity.attribute.changed` | `identityAttributeChangedEvent` | `success` / `info`                                           | `subject`, `source`, `priorDigest`, `nextDigest`, optional `identity`       |
| `identity.key.rotated`       | `identityKeyRotatedEvent`       | `success` / `info`                                           | `added`, `retired` key ids                                                  |

Every builder returns an `IdentityAuditEvent` compatible with
`WriteAuditEntryOptions` (an audit store's `write` input), with optional
`actor`, `resource` and `traceId` where noted by its input type
(`IdentityVerifySuccessInput`, `IdentityVerifyFailureInput`,
`IdentityAuthorizeAuditInput`, `IdentityAttributeChangedAuditInput`,
`IdentityKeyRotatedAuditInput`). Failure events deliberately carry no claim
set, token text or signature — only the closed refusal code and the token
shape — while `identity.authorize` and `identity.attribute.changed` may attach
a validated `AuditIdentityBlock`.

```typescript
import {
  SSO_AUDIT_OPERATIONS,
  SsoVerificationError,
  identityAuthorizeEvent,
  identityVerifyFailureEvent,
} from '@agentix-e/db-node/auth';

SSO_AUDIT_OPERATIONS.length; // 5
const denied = identityAuthorizeEvent({
  actor: 'https://idp.example|user-1',
  resource: 'novadb.table:orders',
  decision: 'deny',
  policyIds: ['p1'],
  claimsDigest: 'a'.repeat(64),
});
denied.result; // 'denied'
const failure = identityVerifyFailureEvent({
  error: new SsoVerificationError('E_TOKEN_EXPIRED', 'token has expired', {
    segments: 3,
    alg: 'RS256',
    kid: 'k1',
    bytes: 420,
  }),
});
failure.details; // { code: 'E_TOKEN_EXPIRED', shape: { ... } }
```

---

## Freshness, revocation and rotation semantics

- **Freshness** is the `exp`/`nbf` check plus the mandatory `nowMs` input;
  there is no hidden host clock to drift. The verifier is stateless with
  respect to identity: it caches only JWKS keys (bounded by `ttlMs` and the
  rotation grace window), so no decision outlives its token's `exp` and every
  request re-verifies the token, recomputes `claimsDigest` from the current
  claims and sees any attribute change on the next request.
- **Revocation** of a token before `exp` is not a JWKS concern: a host either
  keeps token lifetimes short or supplies the optional `revocation` hook for
  online introspection (RFC 7662-style) or a revocation list keyed by
  `principalId`/`jti`. The hook receives an `SsoRevocationContext` after the
  signature and claims have verified and answers `active`, `revoked` or
  `unavailable`; any failure fails closed as `E_REVOCATION_UNAVAILABLE`. A
  revocation decision can be recorded with the named audit operations, and
  `identity.attribute.changed` records drift between IdP assertions.
- **Key rotation**: publish the new key in the JWKS alongside the old one,
  wait at least one token lifetime, then remove the old key. Inside
  `JwksCache`, a removed key still verifies for `rotationGraceMs` (from its
  retirement fetch) so tokens signed just before removal remain valid; after
  the grace window `E_UNKNOWN_KID` is returned. A key re-published in the
  document returns to the active set. Key addition/removal should be audited
  with `identityKeyRotatedEvent`.

```typescript
import { SsoVerifier, type SsoRevocationHook } from '@agentix-e/db-node/auth';

const revocation: SsoRevocationHook = async (context) => {
  context.principal.claimsDigest;
  return 'active' as const;
};
const verifier = new SsoVerifier({
  jwks: new StaticJwksSource([]),
  revocation,
});
```

---

## Carriers, projection and the frozen preimage

`AuditEntry.details.identity` is ordinary `details` as far as every carrier is
concerned, so its preservation follows from the existing contracts rather than
from a parallel mechanism:

- **node**: `sealEntry` hashes the frozen 13-element pre-image
  (`db-node/audit/chain/v1`, unchanged) which includes `details`; `verifyTrail`
  reports any edit to the identity block (a claim, the digest, `subject`,
  `verifiedWith`, `audience`) as a `content` failure at that entry id. Trails
  without identities stay byte-identical.
- **cluster**: `AuditRegister` deep-copies `entry.details` into the DBAU
  envelope and `ClusterAuditTrail.append`/`range`/`verify` replicate and check
  the same sealed entry, so all replicas agree on the identity block byte for
  byte and a tampered envelope fails verification on every replica.
- **projection**: `projectAudit` takes a caller-supplied vocabulary
  (`{ id, operations?, results?, numericFields? }`) and counts only the labels
  declared there; the five identity audit operations fold into `operations.other`
  unless the caller declares them, and the vocabulary identity is part of the
  projection body and digest (layout version 2). The typed identity block itself
  stays in the entry and is read with `readAuditIdentity` from a trail query. The
  projection digest remains a pure function of the envelopes through the chosen
  LSN and the vocabulary.
- **federation**: the carriage `CarriedRecord` carries the sealed envelope
  (`entry`) inside the JSON carriage frame; `CarriageInbox` verifies and
  mirrors it, and the west mirror's exported entries verify with node
  `verifyTrail` with all claims intact. `federation` re-exports no SSO module:
  the identity block is consumed through `@agentix-e/db-node/auth` on the
  receiving side (or by any consumer holding the exported entry).

```typescript
import { verifyTrail } from '@agentix-e/db-node/audit';
import { readAuditIdentity } from '@agentix-e/db-node/auth';

const verification = verifyTrail(exportedEntries);
verification.ok; // true until an identity field is edited
const identity = exportedEntries.length > 0 ? readAuditIdentity(exportedEntries[0]!) : null;
identity?.claimsDigest; // digest of the complete claim set
```

---

## Real IdP interoperability evidence

The acceptance suite `e2e/tests/real-idp-oidc.test.ts` runs against **Keycloak 26.0.7**
(`quay.io/keycloak/keycloak:26.0.7`), an open-source IdP that speaks OIDC/OAuth 2.0 and
SAML 2.0 and can federate with Microsoft Entra ID. The GitHub Runner's `e2e-host-infra`
job imports `e2e/fixtures/keycloak/db-stack-realm.json` and runs the suite with
`DBSTACK_KEYCLOAK_URL` and `DBSTACK_REQUIRE_REAL_IDP=1`; a missing IdP makes the suite fail
rather than skip. The suite proves, through the real discovery document, token endpoint and
JWKS endpoint of that IdP:

| Criterion | Evidence                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| IDP-1     | Discovery names the issuer, authorization endpoint, token endpoint and JWKS; the JWKS carries a real RS256 signing key                                                               |
| IDP-2     | `HttpJwksSource` + `SsoVerifier` verify a Keycloak-issued access token and preserve every asserted claim, including custom attributes, numeric clearance, roles and groups           |
| IDP-3     | `principalToSubject` and `DecisionEngine` permit, deny and apply deny-overrides on the IdP's real claims                                                                             |
| IDP-4     | Real tokens and the real token endpoint fail closed: wrong audience, tampered payload, unknown `kid`, wrong issuer, expiry, `alg:none`, malformed input and HTTP 401 `invalid_grant` |
| IDP-5     | The ID token verifies; the audit identity block built from the real principal validates and contains no raw token or signature material                                              |
| IDP-6     | The JWKS cache refreshes against the real endpoint after its TTL                                                                                                                     |

The boundary table at the top of this page still holds for this page: it documents OIDC/OAuth
2.0 JWS token verification over a JWKS port. SAML 2.0 assertion consumption is implemented by
`SamlVerifier` and documented on [SAML 2.0 Verification](saml.md), with its own real-Keycloak
evidence suite (`e2e/tests/real-idp-saml.test.ts`, SIDP-1..SIDP-6). Neither verifier implements
the browser-facing authorization-code/PKCE or login-page flow; a host IdP or federating proxy
supplies those and hands the resulting token or SAML Response to the product verifier.

---

## Shared conformance vectors

`SSO_CONFORMANCE_FIXTURE` (shape `SsoConformanceFixture`, version
`SSO_CONFORMANCE_VERSION`, currently 1) and its `cases` array `SSO_CONFORMANCE_VECTORS`
(shape `SsoConformanceVector`) are data-only vectors signed with real RSA-2048
and P-256 keys. The fixture names the logical clock, expected issuer/audience,
allowed algorithms, the primary and rotated JWKS documents, the 14-claim
canonical identity, and 22 cases covering valid RS256/ES256/PS256 tokens, a
multi-audience array, skew tolerance, tampered payload/signature, `alg: none`
and symmetric algorithms, an algorithm outside the allow-list, unknown and
retired kids, a mismatched key type, expiry, not-yet-valid, wrong issuer,
wrong audience, missing subject, missing expiry and malformed base64/JSON.
Each case names the exact closed code a conforming verifier must return, so
the product verifier and an independent host-side oracle cannot drift apart
without failing the same vector. The e2e suite runs the same vectors through
both implementations and through the packed package in a child process.

```typescript
import {
  SSO_CONFORMANCE_FIXTURE,
  SSO_CONFORMANCE_VECTORS,
  SSO_CONFORMANCE_VERSION,
  SsoVerifier,
  StaticJwksSource,
  type SsoJwk,
} from '@agentix-e/db-node/auth';

SSO_CONFORMANCE_VERSION; // 1
SSO_CONFORMANCE_VECTORS.length; // 22
const vector = SSO_CONFORMANCE_VECTORS[0]!;
const jwks = vector.jwks === 'rotated' ? SSO_CONFORMANCE_FIXTURE.rotatedJwks : SSO_CONFORMANCE_FIXTURE.jwks;
const verifier = new SsoVerifier({ jwks: new StaticJwksSource(jwks.keys as unknown as readonly SsoJwk[]) });
const outcome = await verifier.verify({
  token: vector.token,
  nowMs: SSO_CONFORMANCE_FIXTURE.nowMs,
  expectedIssuer: SSO_CONFORMANCE_FIXTURE.expectedIssuer,
  expectedAudience: SSO_CONFORMANCE_FIXTURE.expectedAudience,
  algorithms: vector.algorithms ?? SSO_CONFORMANCE_FIXTURE.algorithms,
});
outcome.ok; // true for the first vector
```
