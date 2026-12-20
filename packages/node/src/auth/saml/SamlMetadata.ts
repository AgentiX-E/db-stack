/**
 * SAML 2.0 metadata: parsing, certificate trust anchors, HTTP source and cache.
 *
 * A SAML verifier trusts signing certificates it obtains from the IdP's
 * SAML metadata document. `SamlMetadataSource` is the port; `HttpSamlMetadataSource`
 * fetches the XML over HTTP; `parseSamlMetadataXml` validates the document
 * strictly and normalizes certificates; `SamlMetadataCache` owns TTL refresh,
 * single-flight, rotation grace and optional certificate thumbprint pinning.
 *
 * Every failure fails closed as `E_SAML_METADATA_UNAVAILABLE`; certificate
 * material is validated with `node:crypto`'s X509Certificate before it is
 * trusted, and an embedded certificate in an assertion's KeyInfo is never a
 * trust anchor.
 */

import { X509Certificate, createHash, timingSafeEqual } from 'node:crypto';

import { SamlVerificationError } from './SamlErrors.js';
import {
  childrenNamed,
  decodeStrictBase64,
  descendantsNamed,
  elementText,
  parseSamlXml,
  SamlXmlError,
} from './SamlXml.js';

const METADATA_NS = 'urn:oasis:names:tc:SAML:2.0:metadata';
const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';
const HTTP_REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const HTTP_POST_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST';

/** One trusted signing certificate published by the IdP metadata. */
export interface SamlSigningCertificate {
  /** Optional KeyName published next to the certificate, when present. */
  readonly keyName?: string;
  /** PEM encoding of the X.509 certificate. */
  readonly pem: string;
  /** SHA-256 hex thumbprint of the DER certificate (the verifier's `kid`). */
  readonly thumbprint: string;
}

/** Normalized SAML IdP metadata document. */
export interface SamlMetadataDocument {
  readonly entityId: string;
  /** HTTP-Redirect or HTTP-POST SingleSignOnService location, when published. */
  readonly singleSignOnUrl?: string;
  readonly signingCertificates: readonly SamlSigningCertificate[];
}

/** Port: where a verifier obtains the IdP metadata document. */
export interface SamlMetadataSource {
  fetchMetadata(): Promise<SamlMetadataDocument>;
}

/** The minimal fetch contract the HTTP adapter needs; defaults to globalThis.fetch. */
export type SamlMetadataFetch = (
  input: string,
  init: { signal: AbortSignal; headers?: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

function unavailable(detail: string): SamlVerificationError {
  return new SamlVerificationError('E_SAML_METADATA_UNAVAILABLE', detail);
}

function freezeCertificate(certificate: SamlSigningCertificate): SamlSigningCertificate {
  return Object.freeze({
    ...(certificate.keyName === undefined ? {} : { keyName: certificate.keyName }),
    pem: certificate.pem,
    thumbprint: certificate.thumbprint,
  });
}

function freezeMetadata(document: SamlMetadataDocument): SamlMetadataDocument {
  const certificates = Object.freeze(document.signingCertificates.map(freezeCertificate));
  return Object.freeze({
    entityId: document.entityId,
    ...(document.singleSignOnUrl === undefined ? {} : { singleSignOnUrl: document.singleSignOnUrl }),
    signingCertificates: certificates,
  });
}

/** Validate and freeze an already-parsed metadata document. */
export function validateSamlMetadataDocument(value: unknown): SamlMetadataDocument {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw unavailable('metadata document is not an object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record['entityId'] !== 'string' || record['entityId'].length === 0) {
    throw unavailable('metadata has no entityId');
  }
  if (record['singleSignOnUrl'] !== undefined && typeof record['singleSignOnUrl'] !== 'string') {
    throw unavailable('metadata singleSignOnUrl is not a string');
  }
  const certs = record['signingCertificates'];
  if (!Array.isArray(certs) || certs.length === 0) {
    throw unavailable('metadata has no signingCertificates array');
  }
  const normalized: SamlSigningCertificate[] = [];
  for (const entry of certs) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw unavailable('metadata certificate is not an object');
    }
    const cert = entry as Record<string, unknown>;
    if (typeof cert['pem'] !== 'string' || typeof cert['thumbprint'] !== 'string') {
      throw unavailable('metadata certificate is missing pem or thumbprint');
    }
    if (cert['keyName'] !== undefined && typeof cert['keyName'] !== 'string') {
      throw unavailable('metadata certificate keyName is not a string');
    }
    let parsed: X509Certificate;
    try {
      parsed = new X509Certificate(cert['pem']);
    } catch {
      throw unavailable('metadata certificate is not a valid X.509 certificate');
    }
    const thumbprint = createHash('sha256').update(parsed.raw).digest('hex');
    if (!thumbprintMatches(thumbprint, cert['thumbprint'])) {
      throw unavailable('metadata certificate thumbprint does not match its PEM');
    }
    normalized.push({
      ...(cert['keyName'] === undefined ? {} : { keyName: cert['keyName'] }),
      pem: parsed.toString(),
      thumbprint,
    });
  }
  return freezeMetadata({
    entityId: record['entityId'],
    ...(record['singleSignOnUrl'] === undefined ? {} : { singleSignOnUrl: record['singleSignOnUrl'] }),
    signingCertificates: normalized,
  });
}

function thumbprintMatches(computed: string, expected: string): boolean {
  const left = Buffer.from(computed, 'utf8');
  const right = Buffer.from(expected.toLowerCase(), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Parse an IdP metadata XML document into a frozen {@link SamlMetadataDocument}.
 *
 * Only signing certificates (`use="signing"` or no `use`) are accepted; the
 * document must carry at least one valid X.509 certificate. Encrypted or
 * malformed certificates, missing entityID and missing IDPSSODescriptor all
 * fail closed as `E_SAML_METADATA_UNAVAILABLE`.
 */
export function parseSamlMetadataXml(xml: string): SamlMetadataDocument {
  let document: Document;
  try {
    document = parseSamlXml(xml);
  } catch (error) {
    const refusal = error as SamlXmlError;
    throw unavailable(`metadata XML was refused: ${refusal.detail}`);
  }
  const root = document.documentElement;
  if (root === null || root.localName !== 'EntityDescriptor' || root.namespaceURI !== METADATA_NS) {
    throw unavailable('metadata root is not EntityDescriptor');
  }
  const entityId = root.getAttribute('entityID');
  if (entityId === null || entityId.length === 0) {
    throw unavailable('metadata EntityDescriptor has no entityID');
  }
  const idpDescriptors = descendantsNamed(root, 'IDPSSODescriptor', METADATA_NS);
  if (idpDescriptors.length === 0) {
    throw unavailable('metadata has no IDPSSODescriptor');
  }
  if (idpDescriptors.length > 1) {
    throw unavailable('metadata carries multiple IDPSSODescriptor elements');
  }
  const idp = idpDescriptors[0]!;

  let singleSignOnUrl: string | undefined;
  for (const service of childrenNamed(idp, 'SingleSignOnService', METADATA_NS)) {
    const binding = service.getAttribute('Binding');
    const location = service.getAttribute('Location');
    if (
      location !== null &&
      location.length > 0 &&
      (binding === HTTP_REDIRECT_BINDING || binding === HTTP_POST_BINDING)
    ) {
      singleSignOnUrl = location;
      if (binding === HTTP_REDIRECT_BINDING) break;
    }
  }

  const certificates: SamlSigningCertificate[] = [];
  const seenThumbprints = new Set<string>();
  for (const keyDescriptor of childrenNamed(idp, 'KeyDescriptor', METADATA_NS)) {
    const use = keyDescriptor.getAttribute('use');
    if (use !== null && use.length > 0 && use !== 'signing') continue;
    for (const keyInfo of childrenNamed(keyDescriptor, 'KeyInfo', DS_NS)) {
      const keyNames = childrenNamed(keyInfo, 'KeyName', DS_NS);
      const keyName = keyNames.length > 0 ? elementText(keyNames[0]!) : '';
      for (const x509Data of descendantsNamed(keyInfo, 'X509Data', DS_NS)) {
        for (const certElement of childrenNamed(x509Data, 'X509Certificate', DS_NS)) {
          const decoded = decodeStrictBase64(elementText(certElement));
          if (decoded === null) {
            throw unavailable('metadata X509Certificate is not valid base64');
          }
          let parsed: X509Certificate;
          try {
            parsed = new X509Certificate(decoded);
          } catch {
            throw unavailable('metadata X509Certificate is not a valid certificate');
          }
          const thumbprint = createHash('sha256').update(parsed.raw).digest('hex');
          if (seenThumbprints.has(thumbprint)) continue;
          seenThumbprints.add(thumbprint);
          certificates.push({
            ...(keyName.length > 0 ? { keyName } : {}),
            pem: parsed.toString(),
            thumbprint,
          });
        }
      }
    }
  }
  if (certificates.length === 0) {
    throw unavailable('metadata publishes no signing certificate');
  }
  return freezeMetadata({
    entityId,
    ...(singleSignOnUrl === undefined ? {} : { singleSignOnUrl }),
    signingCertificates: certificates,
  });
}

/** A static metadata source for a deployment that ships metadata in configuration. */
export class StaticSamlMetadataSource implements SamlMetadataSource {
  private readonly metadata: SamlMetadataDocument;

  constructor(document: SamlMetadataDocument) {
    this.metadata = validateSamlMetadataDocument(document);
  }

  async fetchMetadata(): Promise<SamlMetadataDocument> {
    return this.metadata;
  }
}

export interface HttpSamlMetadataSourceOptions {
  /** The metadata endpoint URL. */
  url: string;
  /** Injectable fetch implementation; absent uses `globalThis.fetch`. */
  fetch?: SamlMetadataFetch;
  /** Request timeout in milliseconds (default 5 000). */
  timeoutMs?: number;
  /** Extra request headers. */
  headers?: Record<string, string>;
}

/** HTTP adapter for an IdP metadata URL. Every failure maps to metadata unavailable. */
export class HttpSamlMetadataSource implements SamlMetadataSource {
  private readonly url: string;
  private readonly fetchImpl: SamlMetadataFetch;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string> | undefined;

  constructor(options: HttpSamlMetadataSourceOptions) {
    this.url = options.url;
    this.fetchImpl =
      options.fetch ??
      ((input, init) =>
        globalThis.fetch(input, {
          signal: init.signal,
          headers: init.headers,
        }) as unknown as ReturnType<SamlMetadataFetch>);
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.headers = options.headers;
  }

  async fetchMetadata(): Promise<SamlMetadataDocument> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let responseText: string;
    try {
      const response = await this.fetchImpl(this.url, {
        signal: controller.signal,
        headers: this.headers,
      });
      if (!response.ok) throw unavailable(`metadata endpoint answered HTTP ${response.status}`);
      responseText = await response.text();
    } catch (error) {
      clearTimeout(timer);
      if (error instanceof SamlVerificationError) throw error;
      throw unavailable('metadata endpoint could not be reached');
    }
    clearTimeout(timer);
    return parseSamlMetadataXml(responseText);
  }
}

export interface SamlMetadataCacheOptions {
  source: SamlMetadataSource;
  /** How long a fetched document is trusted before a refresh is required (default 300 000 ms). */
  ttlMs?: number;
  /** How long a certificate removed from metadata still verifies assertions (default 300 000 ms). */
  rotationGraceMs?: number;
  /** Clock source in epoch milliseconds (default Date.now). */
  now?: () => number;
  /** Optional certificate SHA-256 hex thumbprint allow-list. */
  pinnedThumbprints?: readonly string[];
}

interface CachedMetadata {
  readonly metadata: SamlMetadataDocument;
  readonly fetchedAt: number;
}

interface RetiredCertificate {
  readonly certificate: SamlSigningCertificate;
  readonly retiredAt: number;
}

/**
 * Caches metadata with TTL, certificate rotation grace and single-flight refresh.
 *
 * A refresh failure fails closed instead of serving an expired document. A
 * certificate removed by the IdP stays valid for `rotationGraceMs` so an
 * assertion signed just before rotation still verifies, and is refused after.
 */
export class SamlMetadataCache {
  private readonly source: SamlMetadataSource;
  private readonly ttlMs: number;
  private readonly rotationGraceMs: number;
  private readonly now: () => number;
  private readonly pinned: readonly string[] | undefined;
  private cached: CachedMetadata | undefined;
  private readonly retired = new Map<string, RetiredCertificate>();
  private inflight: Promise<SamlMetadataDocument> | undefined;

  constructor(options: SamlMetadataCacheOptions) {
    this.source = options.source;
    this.ttlMs = options.ttlMs ?? 300_000;
    this.rotationGraceMs = options.rotationGraceMs ?? 300_000;
    this.now = options.now ?? (() => Date.now());
    this.pinned = options.pinnedThumbprints;
  }

  /** Resolve the current trusted metadata, refreshing after its TTL. */
  async resolve(): Promise<SamlMetadataDocument> {
    const now = this.now();
    if (this.cached !== undefined && now - this.cached.fetchedAt < this.ttlMs) {
      return this.view(this.cached.metadata, now);
    }
    if (this.inflight !== undefined) return this.inflight;
    this.inflight = this.refresh(now);
    try {
      return await this.inflight;
    } finally {
      this.inflight = undefined;
    }
  }

  private async refresh(now: number): Promise<SamlMetadataDocument> {
    let fetched: SamlMetadataDocument;
    try {
      fetched = validateSamlMetadataDocument(await this.source.fetchMetadata());
    } catch (error) {
      if (error instanceof SamlVerificationError) throw error;
      throw unavailable('metadata source failed');
    }
    const previous = this.cached?.metadata;
    if (previous !== undefined) {
      const nextThumbprints = new Set(fetched.signingCertificates.map((cert) => cert.thumbprint));
      for (const certificate of previous.signingCertificates) {
        if (!nextThumbprints.has(certificate.thumbprint) && !this.retired.has(certificate.thumbprint)) {
          this.retired.set(certificate.thumbprint, { certificate, retiredAt: now });
        }
      }
      for (const thumbprint of [...this.retired.keys()]) {
        if (nextThumbprints.has(thumbprint)) this.retired.delete(thumbprint);
      }
    }
    this.cached = { metadata: fetched, fetchedAt: now };
    return this.view(fetched, now);
  }

  private view(metadata: SamlMetadataDocument, now: number): SamlMetadataDocument {
    const active = metadata.signingCertificates;
    let certificates: SamlSigningCertificate[] = [...active];
    for (const [thumbprint, entry] of [...this.retired.entries()]) {
      if (now - entry.retiredAt >= this.rotationGraceMs) {
        this.retired.delete(thumbprint);
        continue;
      }
      if (!certificates.some((certificate) => certificate.thumbprint === thumbprint)) {
        certificates.push(entry.certificate);
      }
    }
    if (this.pinned !== undefined) {
      const pinnedSet = new Set(this.pinned);
      certificates = certificates.filter((certificate) => pinnedSet.has(certificate.thumbprint));
      if (certificates.length === 0) {
        throw unavailable('no metadata certificate matches the pinned thumbprints');
      }
    }
    return {
      entityId: metadata.entityId,
      ...(metadata.singleSignOnUrl === undefined ? {} : { singleSignOnUrl: metadata.singleSignOnUrl }),
      signingCertificates: Object.freeze(certificates),
    };
  }
}
