/**
 * JWKS sources, rotation cache and thumbprints (issue #19, R1/R6).
 *
 * The verifier core performs no network I/O: it reads keys through the
 * {@link JwksSource} port. {@link HttpJwksSource} is the host adapter that
 * fetches a JWKS document over HTTP; tests inject a real local server or a
 * static source. {@link JwksCache} owns the lifecycle a verifier needs to
 * survive rotation without trusting a first-use key:
 *
 *   - keys are cached for a TTL and refreshed on expiry or on an unknown `kid`;
 *   - concurrent refreshes are single-flight;
 *   - a key removed from the document is retained for an explicit grace window
 *     (a token signed before retirement still verifies inside it) and refused
 *     after it;
 *   - a failed refresh fails closed (`E_JWKS_UNAVAILABLE`) instead of reusing
 *     a stale key beyond its TTL;
 *   - optional pinned thumbprints are compared in constant time.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

import { SsoVerificationError } from './SsoErrors.js';

/** One JSON Web Key as a JWKS document publishes it. Public members only. */
export interface SsoJwk {
  readonly kty: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly crv?: string;
  readonly n?: string;
  readonly e?: string;
  readonly x?: string;
  readonly y?: string;
  readonly [member: string]: unknown;
}

/** A JWKS document. */
export interface SsoJwksDocument {
  readonly keys: readonly SsoJwk[];
}

/** Port: where a verifier obtains the current JWKS document. */
export interface JwksSource {
  fetchJwks(): Promise<SsoJwksDocument>;
}

/** Infrastructure failure while fetching or reading a JWKS document. */
function unavailable(detail: string): SsoVerificationError {
  return new SsoVerificationError('E_JWKS_UNAVAILABLE', detail);
}

/** The canonical members a JWK thumbprint is computed over (RFC 7638 style). */
function thumbprintMembers(jwk: SsoJwk): Record<string, string> | null {
  if (jwk.kty === 'RSA') {
    if (typeof jwk.e !== 'string' || typeof jwk.n !== 'string') return null;
    return { e: jwk.e, kty: 'RSA', n: jwk.n };
  }
  if (jwk.kty === 'EC') {
    if (typeof jwk.crv !== 'string' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return null;
    return { crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y };
  }
  return null;
}

/**
 * SHA-256 thumbprint over a JWK's required public members, sorted by name.
 * Constant-time comparison is done by {@link matchesJwkThumbprint}.
 */
export function jwkThumbprint(jwk: SsoJwk): string {
  const members = thumbprintMembers(jwk);
  if (members === null) {
    throw new SsoVerificationError('E_JWKS_UNAVAILABLE', 'JWK has no canonical thumbprint members');
  }
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(members).sort()) sorted[key] = members[key]!;
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

/** Compare a JWK thumbprint with an expected one without a timing side channel. */
export function matchesJwkThumbprint(jwk: SsoJwk, expected: string): boolean {
  let computed: string;
  try {
    computed = jwkThumbprint(jwk);
  } catch {
    return false;
  }
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** A static JWKS source, for a deployment that ships keys with its config or a test. */
export class StaticJwksSource implements JwksSource {
  private readonly keys: readonly SsoJwk[];

  constructor(keys: readonly SsoJwk[]) {
    this.keys = Object.freeze(keys.map((key) => Object.freeze({ ...key })));
  }

  async fetchJwks(): Promise<SsoJwksDocument> {
    return { keys: this.keys };
  }
}

/** The minimal fetch contract the HTTP adapter needs; defaults to globalThis.fetch. */
export type JwksFetch = (
  input: string,
  init: { signal: AbortSignal; headers?: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface HttpJwksSourceOptions {
  /** The JWKS endpoint URL. */
  url: string;
  /** Injectable fetch implementation; absent uses `globalThis.fetch`. */
  fetch?: JwksFetch;
  /** Request timeout in milliseconds (default 5 000). */
  timeoutMs?: number;
  /** Extra request headers. */
  headers?: Record<string, string>;
}

/**
 * Validate a decoded JWKS document strictly. A document that is not an object
 * with a `keys` array of objects carrying a string `kty` is refused as
 * unavailable rather than guessed at.
 */
export function validateJwksDocument(value: unknown): SsoJwksDocument {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw unavailable('JWKS document is not an object');
  }
  const keys = (value as Record<string, unknown>)['keys'];
  if (!Array.isArray(keys)) throw unavailable('JWKS document has no keys array');
  const out: SsoJwk[] = [];
  for (const key of keys) {
    if (key === null || typeof key !== 'object' || Array.isArray(key)) {
      throw unavailable('JWKS key is not an object');
    }
    const record = key as Record<string, unknown>;
    if (typeof record['kty'] !== 'string' || record['kty'].length === 0) {
      throw unavailable('JWKS key has no kty');
    }
    for (const field of ['kid', 'alg', 'use', 'crv', 'n', 'e', 'x', 'y'] as const) {
      if (record[field] !== undefined && typeof record[field] !== 'string') {
        throw unavailable(`JWKS key field ${field} is not a string`);
      }
    }
    out.push(Object.freeze({ ...(record as SsoJwk) }));
  }
  return Object.freeze({ keys: Object.freeze(out) });
}

/** Fetch a JWKS document over HTTP with a bounded timeout, failing closed on every error. */
export class HttpJwksSource implements JwksSource {
  private readonly url: string;
  private readonly fetchImpl: JwksFetch;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string> | undefined;

  constructor(options: HttpJwksSourceOptions) {
    this.url = options.url;
    this.fetchImpl =
      options.fetch ??
      ((input, init) =>
        globalThis.fetch(input, { signal: init.signal, headers: init.headers }) as unknown as ReturnType<JwksFetch>);
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.headers = options.headers;
  }

  async fetchJwks(): Promise<SsoJwksDocument> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref();
    try {
      const response = await this.fetchImpl(this.url, {
        signal: controller.signal,
        ...(this.headers === undefined ? {} : { headers: this.headers }),
      });
      if (!response.ok) throw unavailable(`JWKS endpoint answered HTTP ${response.status}`);
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw unavailable('JWKS endpoint did not return JSON');
      }
      return validateJwksDocument(parsed);
    } catch (error) {
      if (error instanceof SsoVerificationError) throw error;
      throw unavailable('JWKS endpoint could not be reached');
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface JwksCacheOptions {
  source: JwksSource;
  /** How long a fetched document is trusted before a refresh is required (default 300 000 ms). */
  ttlMs?: number;
  /** How long a key removed from the document still verifies tokens (default 300 000 ms). */
  rotationGraceMs?: number;
  /** Clock source in epoch milliseconds (default Date.now). */
  now?: () => number;
  /** Optional JWK thumbprint allow-list, compared in constant time. */
  pinnedThumbprints?: readonly string[];
}

interface RetiredKey {
  readonly jwk: SsoJwk;
  readonly retiredAt: number;
}

/**
 * Resolves a `kid` to a signing key with TTL, rotation grace, single-flight
 * refresh and fail-closed unavailability.
 */
export class JwksCache {
  private readonly source: JwksSource;
  private readonly ttlMs: number;
  private readonly rotationGraceMs: number;
  private readonly now: () => number;
  private readonly pins: readonly string[];
  private active = new Map<string, SsoJwk>();
  private retired = new Map<string, RetiredKey>();
  private fetchedAt: number | null = null;
  private inflight: Promise<void> | null = null;

  constructor(options: JwksCacheOptions) {
    this.source = options.source;
    this.ttlMs = options.ttlMs ?? 300_000;
    this.rotationGraceMs = options.rotationGraceMs ?? 300_000;
    this.now = options.now ?? (() => Date.now());
    this.pins = options.pinnedThumbprints ?? [];
  }

  /** Resolve a signing key, refreshing on expiry or an unknown kid. */
  async resolve(kid: string): Promise<SsoJwk> {
    const key = this.active.get(kid);
    if (key !== undefined && this.fetchedAt !== null && this.now() - this.fetchedAt < this.ttlMs) {
      return key;
    }
    await this.refresh();
    const refreshed = this.active.get(kid);
    if (refreshed !== undefined) return refreshed;
    const retired = this.retired.get(kid);
    if (retired !== undefined && this.now() - retired.retiredAt <= this.rotationGraceMs) {
      return retired.jwk;
    }
    throw new SsoVerificationError('E_UNKNOWN_KID', `key id ${kid} is not in the JWKS`);
  }

  /** Refresh the document; concurrent callers share one in-flight fetch. */
  private refresh(): Promise<void> {
    if (this.inflight !== null) return this.inflight;
    const run = (async () => {
      const at = this.now();
      let document: SsoJwksDocument;
      try {
        document = validateJwksDocument(await this.source.fetchJwks());
      } catch (error) {
        if (error instanceof SsoVerificationError) throw error;
        throw unavailable('JWKS source failed');
      }
      const nextActive = new Map<string, SsoJwk>();
      for (const key of document.keys) {
        if (key.use !== undefined && key.use !== 'sig') continue;
        if (typeof key.kid !== 'string' || key.kid.length === 0) continue;
        if (this.pins.length > 0 && !this.pins.some((pin) => matchesJwkThumbprint(key, pin))) continue;
        nextActive.set(key.kid, key);
      }
      // Keys that left the active set enter (or remain in) the retired set.
      for (const [kid, key] of this.active) {
        if (!nextActive.has(kid) && !this.retired.has(kid)) this.retired.set(kid, { jwk: key, retiredAt: at });
      }
      for (const kid of [...this.retired.keys()]) {
        const entry = this.retired.get(kid)!;
        if (nextActive.has(kid) || at - entry.retiredAt > this.rotationGraceMs) this.retired.delete(kid);
      }
      this.active = nextActive;
      this.fetchedAt = at;
    })();
    this.inflight = run;
    // `then(clear, clear)` keeps the rejection handled on the derived promise;
    // `finally` would emit an unhandled rejection when the fetch fails.
    run.then(
      () => {
        this.inflight = null;
      },
      () => {
        this.inflight = null;
      },
    );
    return run;
  }
}
