/**
 * C-70 — bootstrap configuration boundary (blueprint §4.4, E.7).
 *
 * The startup config declares only WHERE to look (`issuer`, `claimPath`,
 * expected `claimValue`, ...), never WHO is trusted. Any subject roster key
 * (`users`, `admins`, `principals`, `allowlist`) is forbidden: a compromised
 * config file must not be able to mint a SuperAdmin. Everything here is a
 * pure function; the host supplies the config and claims, no I/O occurs.
 *
 * This is an opt-in primitive: nothing imports it into the data plane.
 */

/** The exact eight keys the bootstrap config may contain. */
export const BOOTSTRAP_CONFIG_KEYS = [
  'issuer',
  'audience',
  'claimPath',
  'claimValue',
  'subjectBinding',
  'bootstrapOpId',
  'contextAudience',
  'contextTtlSeconds',
] as const;

/** Keys that would turn the config into a second truth source (E.7). */
const FORBIDDEN_KEYS = ['users', 'admins', 'principals', 'allowlist'] as const;

export interface BootstrapConfig {
  issuer: string;
  audience: string;
  claimPath: string;
  claimValue: string;
  subjectBinding: string;
  bootstrapOpId: string;
  contextAudience: string;
  contextTtlSeconds: number;
}

/** Validate a host-supplied bootstrap config; throws named contract errors. */
export function validateBootstrapConfig(config: BootstrapConfig): void {
  if (config === null || typeof config !== 'object') {
    throw new Error('E_CONFIG_INVALID: bootstrap config must be an object');
  }
  for (const key of FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(config, key)) {
      throw new Error(`E_CONFIG_FORBIDDEN_KEY: ${key} is a subject roster, forbidden in bootstrap config`);
    }
  }
  for (const key of Object.keys(config)) {
    if (!(BOOTSTRAP_CONFIG_KEYS as readonly string[]).includes(key)) {
      throw new Error(`E_CONFIG_UNKNOWN_KEY: ${key}`);
    }
  }
  if (
    !config.issuer ||
    !config.audience ||
    !config.claimPath ||
    config.claimValue === undefined ||
    !config.bootstrapOpId ||
    !config.contextAudience ||
    !Number.isFinite(config.contextTtlSeconds) ||
    config.contextTtlSeconds <= 0
  ) {
    throw new Error('E_CONFIG_INVALID: a required field is missing or invalid');
  }
}

/** Walk a dotted path through nested objects/arrays; missing segments yield undefined. */
export function readPath(source: unknown, path: string): unknown {
  const segments = path.split('.').filter((s) => s.length > 0);
  let cursor: unknown = source;
  for (const segment of segments) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

/** Array claims match with `includes`, scalar claims with strict equality. */
export function claimMatches(actual: unknown, expected: string): boolean {
  if (Array.isArray(actual)) {
    return actual.includes(expected);
  }
  return actual === expected;
}

/** Resolve a principal id from an issuer+subject binding (iss+sub). */
export function principalIdOf(claims: Record<string, unknown>): string {
  const iss = claims['iss'];
  const sub = claims['sub'];
  return `${String(iss)}|${String(sub)}`;
}
