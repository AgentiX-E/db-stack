/**
 * Product SAML 2.0 assertion verifier.
 *
 * Verifies a base64-encoded SAML Response against IdP metadata certificates:
 * strict base64/XML parsing (DTD and entity declarations refused), namespace
 * checks, exactly one Assertion, an XMLDSig signature on the Response or the
 * Assertion whose single Reference covers that signed element, an algorithm
 * allow-list, the SAML status, issuer, destination, recipient, InResponseTo,
 * audience, conditions and bearer SubjectConfirmation window, and the NameID.
 *
 * On success the returned {@link SsoPrincipal} is structurally identical to
 * the OIDC verifier's principal, so claim projection, policy decisions and the
 * audit identity block work unchanged across both protocols. SAML attribute
 * values are strings or frozen string arrays; well-known Microsoft Entra ID
 * claim URIs are additionally projected onto canonical short claim names via
 * {@link SAML_CLAIM_ALIASES} without removing the raw attribute.
 *
 * No ambient network I/O and no wall clock: metadata comes through a port and
 * `nowMs` is a required input on every call.
 */

import { SignedXml } from 'xml-crypto';

import { ssoClaimsDigest } from '../sso/SsoVerifier.js';
import type { SsoPrincipal } from '../sso/SsoVerifier.js';
import { SamlVerificationError, type SamlFailureCode, type SamlResponseShape } from './SamlErrors.js';
import {
  SamlMetadataCache,
  type SamlMetadataDocument,
  type SamlMetadataSource,
  type SamlSigningCertificate,
} from './SamlMetadata.js';
import {
  childrenNamed,
  decodeStrictBase64,
  descendantsNamed,
  elementChildren,
  elementText,
  onlyChildNamed,
  parseSamlInstant,
  parseSamlXml,
  SamlXmlError,
} from './SamlXml.js';
import { TextDecoder } from 'node:util';

const PROTOCOL_NS = 'urn:oasis:names:tc:SAML:2.0:protocol';
const ASSERTION_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';
const STATUS_SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';
const BEARER_METHOD = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const EXCLUSIVE_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const ENVELOPED_SIGNATURE = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const MAX_RESPONSE_BYTES_DEFAULT = 1_048_576;

/** XMLDSig signature algorithm URIs the verifier can check (no SHA-1, no HMAC). */
export const SAML_SIGNATURE_ALGORITHMS = [
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512',
] as const;

const SIGNATURE_ALGORITHM_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': 'RSA-SHA256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': 'RSA-SHA512',
});

const DIGEST_ALGORITHMS = new Set([
  'http://www.w3.org/2001/04/xmlenc#sha256',
  'http://www.w3.org/2001/04/xmlenc#sha512',
]);

const RESERVED_SAML_CLAIMS = new Set(['iss', 'aud', 'sub', 'exp', 'nbf', 'iat', 'jti']);

/**
 * Well-known SAML attribute names (including Microsoft Entra ID claim URIs)
 * mapped to canonical short claim names. Raw attributes are always preserved;
 * an alias is added only when it does not collide with a reserved or already
 * asserted claim.
 */
export const SAML_CLAIM_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress': 'email',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name': 'name',
  'http://schemas.microsoft.com/identity/claims/displayname': 'name',
  'http://schemas.microsoft.com/identity/claims/objectidentifier': 'oid',
  'http://schemas.microsoft.com/identity/claims/identityprovider': 'identityProvider',
  'http://schemas.microsoft.com/identity/claims/tenantid': 'tenant',
  'http://schemas.microsoft.com/ws/2008/06/identity/claims/role': 'roles',
  'http://schemas.microsoft.com/ws/2008/06/identity/claims/groups': 'groups',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/role': 'roles',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/groups': 'groups',
  'http://schemas.xmlsoap.org/claims/Group': 'groups',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname': 'givenName',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname': 'familyName',
});

export interface SamlVerifyRequest {
  /** Base64-encoded SAML Response XML, as posted by the host IdP. */
  samlResponse: string;
  /** Logical clock in epoch milliseconds. */
  nowMs: number;
  expectedIssuer: string;
  expectedAudience: string;
  expectedRecipient: string;
  expectedDestination: string;
  /** When supplied, bound against SubjectConfirmationData (and Response InResponseTo if present). */
  expectedInResponseTo?: string;
  /** Mandatory XMLDSig SignatureMethod URI allow-list; an empty list accepts nothing. */
  algorithms: readonly string[];
  /** Clock skew tolerated for NotBefore/NotOnOrAfter, in seconds (default 0). */
  clockSkewSeconds?: number;
}

/** Outcome of a verification: a frozen principal or a named refusal. */
export type SamlVerifyResult =
  | { readonly ok: true; readonly principal: SsoPrincipal }
  | { readonly ok: false; readonly error: SamlVerificationError };

/** Replay-check verdict for a verified assertion. */
export type SamlReplayVerdict = 'fresh' | 'replay' | 'unavailable';

/** Context handed to an optional replay guard after signature and conditions verify. */
export interface SamlReplayContext {
  readonly principal: SsoPrincipal;
  readonly assertionId: string;
  readonly responseId: string;
}

/**
 * Optional host port for assertion replay protection (for example a bounded
 * assertion-id store). A hook that throws, rejects or returns anything other
 * than `fresh`/`replay` fails closed as `E_SAML_REPLAY_UNAVAILABLE`.
 */
export type SamlReplayHook = (context: SamlReplayContext) => SamlReplayVerdict | Promise<SamlReplayVerdict>;

export interface SamlVerifierOptions {
  /** Where IdP metadata and signing certificates come from. */
  metadata: SamlMetadataSource;
  /** Metadata cache TTL in milliseconds (default 300 000). */
  ttlMs?: number;
  /** Grace window for certificates retired from metadata, in milliseconds. */
  rotationGraceMs?: number;
  /** Clock for cache TTL/grace; `nowMs` of a request remains explicit. */
  now?: () => number;
  /** Optional pinned certificate SHA-256 hex thumbprints. */
  pinnedCertificateThumbprints?: readonly string[];
  /** Maximum decoded response size in bytes (default 1 048 576). */
  maxResponseBytes?: number;
  /** Optional assertion replay guard consulted after verification. */
  replay?: SamlReplayHook;
}

interface ShapeDraft {
  bytes: number;
  root: string | null;
  assertions: number;
  signatures: number;
}

function snapshotShape(shape: ShapeDraft): SamlResponseShape {
  return Object.freeze({
    bytes: shape.bytes,
    root: shape.root,
    assertions: shape.assertions,
    signatures: shape.signatures,
  });
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function mergeAttributeValues(
  existing: string | readonly string[] | undefined,
  values: string[],
): string | readonly string[] {
  if (existing === undefined) {
    return values.length === 1 ? values[0]! : Object.freeze([...values]);
  }
  const prior = Array.isArray(existing) ? [...existing] : [existing as string];
  return Object.freeze([...prior, ...values]);
}

function findDuplicateId(root: Element): string | null {
  const ids = new Map<string, Element>();
  const visit = (element: Element): string | null => {
    for (const name of ['ID', 'Id', 'id']) {
      if (!element.hasAttribute(name)) continue;
      const value = element.getAttribute(name) as string;
      if (value.length === 0) continue;
      const prior = ids.get(value);
      if (prior !== undefined && prior !== element) return value;
      ids.set(value, element);
    }
    for (const child of elementChildren(element)) {
      const duplicate = visit(child);
      if (duplicate !== null) return duplicate;
    }
    return null;
  };
  return visit(root);
}

function attributeText(element: Element, name: string): string {
  return element.getAttribute(name) as string;
}

interface SignatureVerdict {
  readonly ok: true;
  readonly certificate: SamlSigningCertificate;
  readonly alg: string;
}

interface SignatureRefusal {
  readonly ok: false;
  readonly code: SamlFailureCode;
  readonly detail: string;
}

/**
 * Verifies SAML 2.0 Responses against IdP metadata.
 *
 * One instance owns one metadata cache; call `verify` for every response.
 * The verifier remembers no authorization decision and no identity.
 */
export class SamlVerifier {
  private readonly cache: SamlMetadataCache;
  private readonly maxResponseBytes: number;
  private readonly replay: SamlReplayHook | undefined;

  constructor(options: SamlVerifierOptions) {
    this.cache = new SamlMetadataCache({
      source: options.metadata,
      ttlMs: options.ttlMs,
      rotationGraceMs: options.rotationGraceMs,
      now: options.now,
      pinnedThumbprints: options.pinnedCertificateThumbprints,
    });
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES_DEFAULT;
    this.replay = options.replay;
  }

  async verify(request: SamlVerifyRequest): Promise<SamlVerifyResult> {
    const raw = request.samlResponse;
    const shape: ShapeDraft = {
      bytes: typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : 0,
      root: null,
      assertions: 0,
      signatures: 0,
    };
    const refuse = (code: SamlFailureCode, detail: string): SamlVerifyResult => ({
      ok: false,
      error: new SamlVerificationError(code, detail, snapshotShape(shape)),
    });

    if (typeof raw !== 'string') return refuse('E_SAML_MALFORMED', 'SAMLResponse is not a string');
    if (!Number.isFinite(request.nowMs)) {
      return refuse('E_SAML_MALFORMED', 'nowMs is not a finite epoch millisecond value');
    }
    const decoded = decodeStrictBase64(raw);
    if (decoded === null) return refuse('E_SAML_MALFORMED', 'SAMLResponse is not standard base64');
    if (decoded.length > this.maxResponseBytes) {
      return refuse('E_SAML_MALFORMED', 'SAMLResponse exceeds the configured byte limit');
    }
    let xml: string;
    try {
      xml = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
    } catch {
      return refuse('E_SAML_MALFORMED', 'SAMLResponse is not valid UTF-8');
    }
    let document: Document;
    try {
      document = parseSamlXml(xml);
    } catch (error) {
      const refusal = error as SamlXmlError;
      return refuse(refusal.problem === 'unsafe' ? 'E_SAML_UNSAFE_XML' : 'E_SAML_MALFORMED', refusal.detail);
    }
    const root = document.documentElement;
    shape.root = root.localName;
    if (root.localName !== 'Response' || root.namespaceURI !== PROTOCOL_NS) {
      return refuse('E_SAML_MALFORMED', 'root element is not samlp:Response');
    }
    if (root.getAttribute('Version') !== '2.0') {
      return refuse('E_SAML_MALFORMED', 'Response Version is not 2.0');
    }

    const encrypted = descendantsNamed(root, 'EncryptedAssertion', ASSERTION_NS);
    if (encrypted.length > 0) {
      return refuse('E_SAML_MALFORMED', 'encrypted assertions are not supported');
    }
    const assertions = descendantsNamed(root, 'Assertion', ASSERTION_NS);
    shape.assertions = assertions.length;
    if (assertions.length !== 1) {
      return refuse('E_SAML_MALFORMED', 'SAML Response must carry exactly one Assertion');
    }
    const assertion = assertions[0]!;
    if (assertion.parentNode !== root) {
      return refuse('E_SAML_MALFORMED', 'Assertion is not a direct child of Response');
    }
    if (assertion.getAttribute('Version') !== '2.0') {
      return refuse('E_SAML_MALFORMED', 'Assertion Version is not 2.0');
    }
    const responseId = root.getAttribute('ID');
    const assertionId = assertion.getAttribute('ID');
    if (responseId === null || responseId.length === 0) {
      return refuse('E_SAML_MALFORMED', 'Response carries no ID');
    }
    if (assertionId === null || assertionId.length === 0) {
      return refuse('E_SAML_MALFORMED', 'Assertion carries no ID');
    }

    const signatures = descendantsNamed(root, 'Signature', DS_NS);
    shape.signatures = signatures.length;
    const responseSignatures = childrenNamed(root, 'Signature', DS_NS);
    const assertionSignatures = childrenNamed(assertion, 'Signature', DS_NS);
    if (
      responseSignatures.length > 1 ||
      assertionSignatures.length > 1 ||
      signatures.length !== responseSignatures.length + assertionSignatures.length
    ) {
      return refuse('E_SAML_SIGNATURE_INVALID', 'Signature elements are duplicated or outside Response and Assertion');
    }
    if (signatures.length === 0) {
      return refuse('E_SAML_SIGNATURE_MISSING', 'SAML Response and Assertion are unsigned');
    }
    const duplicateId = findDuplicateId(root);
    if (duplicateId !== null) {
      return refuse('E_SAML_SIGNATURE_INVALID', `duplicate ID value ${duplicateId} in SAML document`);
    }

    let metadata: SamlMetadataDocument;
    try {
      metadata = await this.cache.resolve();
    } catch (error) {
      const failure = error as SamlVerificationError;
      return refuse('E_SAML_METADATA_UNAVAILABLE', failure.detail);
    }

    const verifiedSignatures: Array<SignatureVerdict & { readonly parent: 'response' | 'assertion' }> = [];
    for (const signature of responseSignatures) {
      const verdict = this.verifyOneSignature(
        signature,
        responseId,
        request.algorithms,
        metadata.signingCertificates,
        xml,
      );
      if (!verdict.ok) return refuse(verdict.code, verdict.detail);
      verifiedSignatures.push({ ...verdict, parent: 'response' });
    }
    for (const signature of assertionSignatures) {
      const verdict = this.verifyOneSignature(
        signature,
        assertionId,
        request.algorithms,
        metadata.signingCertificates,
        xml,
      );
      if (!verdict.ok) return refuse(verdict.code, verdict.detail);
      verifiedSignatures.push({ ...verdict, parent: 'assertion' });
    }
    const primary = verifiedSignatures.find((entry) => entry.parent === 'assertion') ?? verifiedSignatures[0]!;

    const statusElements = childrenNamed(root, 'Status', PROTOCOL_NS);
    if (statusElements.length !== 1) return refuse('E_SAML_MALFORMED', 'Response carries no single Status');
    const statusCodes = childrenNamed(statusElements[0]!, 'StatusCode', PROTOCOL_NS);
    if (statusCodes.length !== 1) return refuse('E_SAML_MALFORMED', 'Status carries no single StatusCode');
    const statusValue = statusCodes[0]!.getAttribute('Value');
    if (statusValue === null || statusValue.length === 0) {
      return refuse('E_SAML_MALFORMED', 'StatusCode carries no Value');
    }
    if (statusValue !== STATUS_SUCCESS) {
      return refuse('E_SAML_STATUS_FAILURE', 'SAML status is not Success');
    }

    const responseIssuers = childrenNamed(root, 'Issuer', ASSERTION_NS);
    if (responseIssuers.length > 1) return refuse('E_SAML_MALFORMED', 'Response carries multiple Issuer elements');
    if (responseIssuers.length === 1 && elementText(responseIssuers[0]!) !== request.expectedIssuer) {
      return refuse('E_SAML_ISSUER_MISMATCH', 'Response issuer does not match');
    }
    const assertionIssuers = childrenNamed(assertion, 'Issuer', ASSERTION_NS);
    if (assertionIssuers.length !== 1) {
      return refuse('E_SAML_MALFORMED', 'Assertion carries no single Issuer');
    }
    if (elementText(assertionIssuers[0]!) !== request.expectedIssuer) {
      return refuse('E_SAML_ISSUER_MISMATCH', 'Assertion issuer does not match');
    }
    if (root.getAttribute('Destination') !== request.expectedDestination) {
      return refuse('E_SAML_DESTINATION_MISMATCH', 'Response destination does not match');
    }
    if (request.expectedInResponseTo !== undefined) {
      const responseInResponseTo = root.getAttribute('InResponseTo');
      if (
        responseInResponseTo !== null &&
        responseInResponseTo.length > 0 &&
        responseInResponseTo !== request.expectedInResponseTo
      ) {
        return refuse('E_SAML_IN_RESPONSE_TO_MISMATCH', 'Response InResponseTo does not match');
      }
    }

    const responseIssueInstantRaw = root.getAttribute('IssueInstant');
    if (
      responseIssueInstantRaw !== null &&
      responseIssueInstantRaw.length > 0 &&
      parseSamlInstant(responseIssueInstantRaw) === null
    ) {
      return refuse('E_SAML_MALFORMED', 'Response IssueInstant is not a valid SAML instant');
    }

    const issueInstantRaw = assertion.getAttribute('IssueInstant');
    let issueInstantMs: number | null = null;
    if (issueInstantRaw !== null && issueInstantRaw.length > 0) {
      issueInstantMs = parseSamlInstant(issueInstantRaw);
      if (issueInstantMs === null) {
        return refuse('E_SAML_MALFORMED', 'Assertion IssueInstant is not a valid SAML instant');
      }
    }

    const skewSeconds =
      Number.isFinite(request.clockSkewSeconds) && (request.clockSkewSeconds as number) > 0
        ? (request.clockSkewSeconds as number)
        : 0;
    const skewMs = skewSeconds * 1000;

    const conditionsElements = childrenNamed(assertion, 'Conditions', ASSERTION_NS);
    if (conditionsElements.length !== 1) {
      return refuse('E_SAML_MALFORMED', 'Assertion carries no single Conditions element');
    }
    const conditions = conditionsElements[0]!;
    const notBeforeMs = parseSamlInstant(conditions.getAttribute('NotBefore'));
    const conditionsExpiryMs = parseSamlInstant(conditions.getAttribute('NotOnOrAfter'));
    if (notBeforeMs === null || conditionsExpiryMs === null) {
      return refuse('E_SAML_MALFORMED', 'Conditions must carry NotBefore and NotOnOrAfter');
    }
    if (request.nowMs + skewMs < notBeforeMs) {
      return refuse('E_SAML_NOT_YET_VALID', 'Assertion is not valid yet');
    }
    if (request.nowMs >= conditionsExpiryMs + skewMs) {
      return refuse('E_SAML_EXPIRED', 'Assertion has expired');
    }

    const restrictions = childrenNamed(conditions, 'AudienceRestriction', ASSERTION_NS);
    if (restrictions.length === 0) {
      return refuse('E_SAML_AUDIENCE_MISMATCH', 'Assertion carries no AudienceRestriction');
    }
    const audienceValues: string[] = [];
    let audienceMatched = false;
    for (const restriction of restrictions) {
      const audienceElements = childrenNamed(restriction, 'Audience', ASSERTION_NS);
      if (audienceElements.length === 0) {
        return refuse('E_SAML_MALFORMED', 'AudienceRestriction carries no Audience');
      }
      for (const audienceElement of audienceElements) {
        const value = elementText(audienceElement);
        if (value.length === 0) return refuse('E_SAML_MALFORMED', 'Audience element is empty');
        audienceValues.push(value);
        if (value === request.expectedAudience) audienceMatched = true;
      }
    }
    if (!audienceMatched) {
      return refuse('E_SAML_AUDIENCE_MISMATCH', 'Assertion audience does not match');
    }

    const subjects = childrenNamed(assertion, 'Subject', ASSERTION_NS);
    if (subjects.length !== 1) return refuse('E_SAML_MALFORMED', 'Assertion carries no single Subject');
    const subject = subjects[0]!;
    const nameIds = childrenNamed(subject, 'NameID', ASSERTION_NS);
    if (nameIds.length === 0) return refuse('E_SAML_MISSING_SUBJECT', 'Subject carries no NameID');
    if (nameIds.length !== 1) return refuse('E_SAML_MALFORMED', 'Subject carries multiple NameID elements');
    const nameId = nameIds[0]!;
    const subjectValue = elementText(nameId);
    if (subjectValue.length === 0) return refuse('E_SAML_MISSING_SUBJECT', 'NameID is empty');
    const nameIdFormat = attributeText(nameId, 'Format');

    const confirmations = childrenNamed(subject, 'SubjectConfirmation', ASSERTION_NS).filter(
      (confirmation) => confirmation.getAttribute('Method') === BEARER_METHOD,
    );
    if (confirmations.length !== 1) {
      return refuse('E_SAML_MALFORMED', 'Subject must carry exactly one bearer SubjectConfirmation');
    }
    const confirmationData = onlyChildNamed(confirmations[0]!, 'SubjectConfirmationData', ASSERTION_NS);
    if (confirmationData === null) {
      return refuse('E_SAML_MALFORMED', 'SubjectConfirmation carries no SubjectConfirmationData');
    }
    if (confirmationData.getAttribute('Recipient') !== request.expectedRecipient) {
      return refuse('E_SAML_RECIPIENT_MISMATCH', 'SubjectConfirmationData recipient does not match');
    }
    const confirmationExpiryMs = parseSamlInstant(confirmationData.getAttribute('NotOnOrAfter'));
    if (confirmationExpiryMs === null) {
      return refuse('E_SAML_MALFORMED', 'SubjectConfirmationData must carry NotOnOrAfter');
    }
    const confirmationNotBeforeRaw = confirmationData.getAttribute('NotBefore');
    if (confirmationNotBeforeRaw !== null && confirmationNotBeforeRaw.length > 0) {
      const confirmationNotBeforeMs = parseSamlInstant(confirmationNotBeforeRaw);
      if (confirmationNotBeforeMs === null) {
        return refuse('E_SAML_MALFORMED', 'SubjectConfirmationData NotBefore is not a valid instant');
      }
      if (request.nowMs + skewMs < confirmationNotBeforeMs) {
        return refuse('E_SAML_NOT_YET_VALID', 'SubjectConfirmationData is not valid yet');
      }
    }
    if (request.nowMs >= confirmationExpiryMs + skewMs) {
      return refuse('E_SAML_EXPIRED', 'SubjectConfirmationData has expired');
    }
    if (request.expectedInResponseTo !== undefined) {
      if (confirmationData.getAttribute('InResponseTo') !== request.expectedInResponseTo) {
        return refuse('E_SAML_IN_RESPONSE_TO_MISMATCH', 'SubjectConfirmationData InResponseTo does not match');
      }
    }

    const attributes: Record<string, string | readonly string[]> = {};
    for (const statement of childrenNamed(assertion, 'AttributeStatement', ASSERTION_NS)) {
      for (const attribute of childrenNamed(statement, 'Attribute', ASSERTION_NS)) {
        const name = attribute.getAttribute('Name');
        if (name === null || name.length === 0) {
          return refuse('E_SAML_MALFORMED', 'Attribute carries no Name');
        }
        const values: string[] = [];
        for (const value of childrenNamed(attribute, 'AttributeValue', ASSERTION_NS)) {
          values.push(elementText(value));
        }
        attributes[name] = mergeAttributeValues(attributes[name], values);
      }
    }

    const claims: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(attributes)) {
      if (!RESERVED_SAML_CLAIMS.has(name)) claims[name] = value;
    }
    for (const [rawName, alias] of Object.entries(SAML_CLAIM_ALIASES)) {
      if (
        Object.prototype.hasOwnProperty.call(attributes, rawName) &&
        !RESERVED_SAML_CLAIMS.has(alias) &&
        !Object.prototype.hasOwnProperty.call(claims, alias)
      ) {
        claims[alias] = attributes[rawName];
      }
    }
    const uniqueAudiences = [...new Set(audienceValues)];
    const audienceClaim: string | string[] = uniqueAudiences.length === 1 ? uniqueAudiences[0]! : uniqueAudiences;
    const expiresAt = Math.min(conditionsExpiryMs, confirmationExpiryMs);
    claims['iss'] = request.expectedIssuer;
    claims['sub'] = subjectValue;
    claims['aud'] = audienceClaim;
    claims['exp'] = Math.floor(expiresAt / 1000);
    claims['nbf'] = Math.floor(notBeforeMs / 1000);
    if (issueInstantMs !== null) claims['iat'] = Math.floor(issueInstantMs / 1000);
    if (nameIdFormat.length > 0) claims['nameIdFormat'] = nameIdFormat;

    const frozenClaims = deepFreeze(JSON.parse(JSON.stringify(claims)) as Record<string, unknown>);
    const frozenAudience: string | readonly string[] = Array.isArray(frozenClaims['aud'])
      ? Object.freeze([...(frozenClaims['aud'] as string[])])
      : (frozenClaims['aud'] as string);
    const principal: SsoPrincipal = deepFreeze({
      principalId: `${request.expectedIssuer}|${subjectValue}`,
      issuer: request.expectedIssuer,
      subject: subjectValue,
      audience: frozenAudience,
      claims: frozenClaims,
      claimsDigest: ssoClaimsDigest(frozenClaims),
      verifiedWith: { kid: primary.certificate.thumbprint, alg: primary.alg },
      expiresAt,
    });

    if (this.replay !== undefined) {
      let verdict: SamlReplayVerdict;
      try {
        verdict = await this.replay({ principal, assertionId, responseId });
      } catch {
        return refuse('E_SAML_REPLAY_UNAVAILABLE', 'replay check is unavailable');
      }
      if (verdict === 'replay') {
        return refuse('E_SAML_ASSERTION_REPLAYED', 'assertion has already been consumed');
      }
      if (verdict !== 'fresh') {
        return refuse('E_SAML_REPLAY_UNAVAILABLE', 'replay check is unavailable');
      }
    }
    return { ok: true, principal };
  }

  private verifyOneSignature(
    signature: Element,
    parentId: string,
    algorithms: readonly string[],
    certificates: readonly SamlSigningCertificate[],
    xml: string,
  ): SignatureVerdict | SignatureRefusal {
    const invalid = (detail: string): SignatureRefusal => ({
      ok: false,
      code: 'E_SAML_SIGNATURE_INVALID',
      detail,
    });
    const signedInfos = childrenNamed(signature, 'SignedInfo', DS_NS);
    if (signedInfos.length !== 1) return invalid('Signature carries no single SignedInfo');
    const signedInfo = signedInfos[0]!;
    if (childrenNamed(signature, 'SignatureValue', DS_NS).length !== 1) {
      return invalid('Signature carries no single SignatureValue');
    }
    const canonicalizationMethods = childrenNamed(signedInfo, 'CanonicalizationMethod', DS_NS);
    if (canonicalizationMethods.length !== 1) {
      return invalid('SignedInfo carries no single CanonicalizationMethod');
    }
    if (canonicalizationMethods[0]!.getAttribute('Algorithm') !== EXCLUSIVE_C14N) {
      return {
        ok: false,
        code: 'E_SAML_ALGORITHM_NOT_ALLOWED',
        detail: 'CanonicalizationMethod is not exclusive C14N',
      };
    }
    const signatureMethods = childrenNamed(signedInfo, 'SignatureMethod', DS_NS);
    if (signatureMethods.length !== 1) {
      return invalid('SignedInfo carries no single SignatureMethod');
    }
    const signatureAlgorithm = attributeText(signatureMethods[0]!, 'Algorithm');
    const allowed = Array.isArray(algorithms) ? algorithms : [];
    if (
      !allowed.includes(signatureAlgorithm) ||
      !(SAML_SIGNATURE_ALGORITHMS as readonly string[]).includes(signatureAlgorithm)
    ) {
      return {
        ok: false,
        code: 'E_SAML_ALGORITHM_NOT_ALLOWED',
        detail: `signature algorithm ${signatureAlgorithm || 'none'} is not allowed`,
      };
    }
    const algorithmName = SIGNATURE_ALGORITHM_NAMES[signatureAlgorithm]!;

    const references = childrenNamed(signedInfo, 'Reference', DS_NS);
    if (references.length !== 1) return invalid('SignedInfo must carry exactly one Reference');
    const reference = references[0]!;
    if (reference.getAttribute('URI') !== `#${parentId}`) {
      return invalid('Reference URI does not name the signed element');
    }
    const transformContainers = childrenNamed(reference, 'Transforms', DS_NS);
    if (transformContainers.length > 1) return invalid('Reference carries multiple Transforms');
    const transforms =
      transformContainers.length === 1 ? childrenNamed(transformContainers[0]!, 'Transform', DS_NS) : [];
    let hasEnveloped = false;
    for (const transform of transforms) {
      const algorithm = attributeText(transform, 'Algorithm');
      if (algorithm === ENVELOPED_SIGNATURE) {
        if (hasEnveloped) return invalid('Reference repeats the enveloped-signature transform');
        hasEnveloped = true;
        continue;
      }
      if (algorithm === EXCLUSIVE_C14N) continue;
      return {
        ok: false,
        code: 'E_SAML_ALGORITHM_NOT_ALLOWED',
        detail: 'Reference uses a transform that is not allowed',
      };
    }
    if (!hasEnveloped) return invalid('Reference does not declare the enveloped-signature transform');

    const digestMethods = childrenNamed(reference, 'DigestMethod', DS_NS);
    if (digestMethods.length !== 1) return invalid('Reference carries no single DigestMethod');
    if (!DIGEST_ALGORITHMS.has(attributeText(digestMethods[0]!, 'Algorithm'))) {
      return {
        ok: false,
        code: 'E_SAML_ALGORITHM_NOT_ALLOWED',
        detail: 'DigestMethod is not allowed',
      };
    }
    const digestValues = childrenNamed(reference, 'DigestValue', DS_NS);
    if (digestValues.length !== 1 || elementText(digestValues[0]!).length === 0) {
      return invalid('Reference carries no single DigestValue');
    }

    for (const certificate of certificates) {
      try {
        const verifier = new SignedXml({ publicCert: certificate.pem });
        verifier.loadSignature(signature as unknown as Parameters<SignedXml['loadSignature']>[0]);
        if (verifier.checkSignature(xml) === true) {
          return { ok: true, certificate, alg: algorithmName };
        }
      } catch {
        // Try the next trusted certificate; a malformed signature or digest fails closed.
      }
    }
    return invalid('signature does not verify against any trusted metadata certificate');
  }
}
