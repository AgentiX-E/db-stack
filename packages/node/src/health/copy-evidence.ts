/**
 * IT-234 — the evidence nobody was collecting.
 *
 * `diagnoseCopies` compares copies it is handed. A host, before this module, had no
 * way to produce that list: answering "which copy does this dependency see" means
 * resolving from the depending directory with the same algorithm Node uses, and
 * "with which range did it ask" means reading that directory's manifest. Both are
 * mechanical and both were left to the caller, so the diagnosis was correct and
 * never called.
 *
 * The probe is the port. Everything that is a decision — how a package is found,
 * what a range is, whether a directory even has a manifest — sits behind
 * `ICopyProbe`, and the default implementation is Node's own resolver, so the answer
 * this produces is the answer the process will get. A test substitutes a probe; a
 * host substitutes nothing.
 *
 * @module @agentix-e/db-node/health/copy-evidence
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

import type { CopyDiagnosis, CopyEvidence, DiagnoseCopiesOptions, SharedDeclaration } from './diagnose-copies.js';
import { assertSingleCopies, diagnoseCopies } from './diagnose-copies.js';

/** One resolved copy of one package, as Node would see it from a directory. */
export interface ResolvedCopy {
  /** Absolute directory holding the copy — the identity of the copy. */
  readonly path: string;
  /** The version its manifest declares. */
  readonly version: string;
}

/**
 * A copy that is on disk and would not answer for its manifest.
 *
 * This is the third answer, and issue #8 is why it had to exist. The probe used to
 * answer `null` for it, because Node cannot resolve *any* subpath of a package whose
 * manifest will not parse — it reads that file to interpret the request, so both the
 * manifest subpath and the entry point fail. `null` is documented as "the package is
 * absent", so a copy left behind by an interrupted install was reported as a package
 * nobody had installed, `collectCopyEvidence` dropped the subject, and the layout was
 * pronounced clean while two copies were on disk. Measured on `fb98e778ae`: 1 row,
 * `ok: true`, `no shared dependency is installed twice (1 package(s) observed)`.
 *
 * Absence and failure are different facts with different remedies, so they are
 * different answers. The distinction costs nothing here: the error Node raises already
 * carries it, and the code only had to stop treating every failure as one.
 */
export interface UnreadableCopy {
  /** Always `true`; a resolved copy carries no such field, so this is the discriminant. */
  readonly unreadable: true;
  /** The copy's directory when the walk found one, `''` when even that failed. */
  readonly path: string;
  /** What the resolver said, verbatim — the operator's evidence for the refusal. */
  readonly reason: string;
}

/**
 * What a probe can answer: a copy, no copy, or a copy it could not read.
 *
 * `null` keeps its meaning — the package is not installed here — because a caller that
 * only cares about absence should not have to spell out three arms. A caller that
 * reports on layouts has to handle the third one; `isUnreadableCopy` is the narrowing.
 */
export type CopyAnswer = ResolvedCopy | UnreadableCopy | null;

/** Whether an answer is the refusal rather than a copy or an absence. */
export function isUnreadableCopy(answer: CopyAnswer): answer is UnreadableCopy {
  return answer !== null && 'unreadable' in answer;
}

/** Where a package is resolved from, and who is doing the asking. */
export interface CopySubject {
  /** The depending package, e.g. `@agentix-e/db-node` or an extension's name. */
  readonly declaredBy: string;
  /** A directory inside that package. Resolution walks up from here. */
  readonly dir: string;
}

/**
 * The two questions a diagnosis needs answered, as ports.
 *
 * Kept apart rather than merged into one call because they fail independently: a
 * package that is not installed is normal (an extension that does not use it), while
 * a manifest that cannot be read is a broken install. Returning `''` for the range
 * says "this dependency declared none", which is what a transitive install looks
 * like, and it is not the same as failing.
 */
export interface ICopyProbe {
  /**
   * The copy `packageName` resolves to from `dir`: the copy, `null` when it is absent, or
   * `UnreadableCopy` when something is installed there and will not answer for its manifest.
   */
  resolve(packageName: string, dir: string): Promise<CopyAnswer>;
  /** The range the nearest manifest above `dir` declares for `packageName`, or `''`. */
  declaredRange(packageName: string, dir: string): Promise<string>;
}

/** Depth cap for the manifest walk; a filesystem that is deeper than this is a loop. */
const MAX_MANIFEST_DEPTH = 32;

interface Manifest {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly stack?: unknown;
  readonly novadb?: unknown;
  readonly dependencies?: Record<string, unknown>;
  readonly peerDependencies?: Record<string, unknown>;
  readonly optionalDependencies?: Record<string, unknown>;
}

async function readManifest(path: string): Promise<Manifest | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Manifest;
  } catch {
    return null;
  }
}

/**
 * The resolver the probe asks through, and the identity Node attributes the question to.
 *
 * `createRequire` binds a resolver to a path because that path is what Node reports as the
 * caller, and the caller is what both mechanisms below decide on:
 *
 *   - **Node's own self-reference.** A request that names the caller's own package is answered
 *     from that package, and `paths` is ignored. A probe file inside this package would
 *     therefore resolve `@agentix-e/db-node` to *this* copy whatever directory it was asked
 *     about — measured, not assumed: `require.resolve(name, { paths: [app] })` from a file in
 *     `packages/node` returns `packages/node`.
 *   - **The reach guard.** A probe file inside an extension is an extension asking, and is
 *     refused — which is the refusal issue #7 §5 measured as "absent" on the second boot.
 *
 * A directory no package owns satisfies both by construction: nothing above it declares the
 * package under test, and nothing above it is an extension root. `paths` then puts the subject
 * back in charge of *where* the answer comes from, which is the only thing the diagnosis
 * wanted in the first place.
 */
const probeRequire = createRequire(join(tmpdir(), '__stack_copy_probe__.cjs'));

/**
 * The nearest `package.json` at or above `dir`, choosing by name when given.
 *
 * Walking up is what makes this work for an extension loaded from `dist/`: its
 * manifest is two directories above the entry file, and the dependency it declared
 * is the one that decided the copy count.
 */
async function nearestManifest(dir: string, name?: string): Promise<{ path: string; manifest: Manifest } | null> {
  let current = resolvePath(dir);
  for (let depth = 0; depth < MAX_MANIFEST_DEPTH; depth += 1) {
    const path = join(current, 'package.json');
    const manifest = await readManifest(path);
    if (manifest !== null && (name === undefined || manifest.name === name)) return { path, manifest };
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

const versionOf = (manifest: Manifest | null): string =>
  typeof manifest?.version === 'string' ? manifest.version : '';

/**
 * The two resolver codes that mean "there is no package here".
 *
 * `MODULE_NOT_FOUND` is absence. `ERR_PACKAGE_PATH_NOT_EXPORTED` is a package that exists
 * and refuses one subpath, which is why the manifest-subpath attempt is allowed to fall
 * back to the entry point. Every other code — `ERR_INVALID_PACKAGE_CONFIG`, `EACCES`,
 * `EISDIR` — describes a file the resolver reached and could not use, and that is the
 * state a layout report has to refuse rather than call absent.
 */
const ABSENCE_CODES = new Set(['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED']);

/** The resolver's code, or `Error` for the errors that carry none. */
const codeOf = (error: unknown): string =>
  typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : 'Error';

const isAbsence = (error: unknown): boolean => ABSENCE_CODES.has(codeOf(error));

/**
 * The directory Node was looking at when it refused, found without asking Node again.
 *
 * The resolver's message names the offending manifest, but its `path` property is empty
 * (measured on Node 22 and 24), and a diagnosis that parses a message is a diagnosis that
 * breaks on the next wording change. Walking `node_modules` upward from the subject is what
 * the resolver does before it parses anything, so the directory it stopped in is the first
 * one on this walk that holds the package's `package.json`.
 */
function locateCopy(packageName: string, from: string): string {
  const segments = packageName.split('/');
  let current = from;
  for (let depth = 0; depth < MAX_MANIFEST_DEPTH; depth += 1) {
    const candidate = join(current, 'node_modules', ...segments);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    const parent = dirname(current);
    if (parent === current) return '';
    current = parent;
  }
  return '';
}

/**
 * The refusal, with everything the operator needs to find the file.
 *
 * `path` is `''` when the walk found no manifest at all — the resolver refused for a reason
 * this module cannot locate. The reason still names the code and the message, so the
 * refusal is actionable even then, and the diagnosis never answers "absent" for it.
 */
function unreadableCopy(packageName: string, from: string, error: unknown): UnreadableCopy {
  const message = error instanceof Error ? error.message : String(error);
  return {
    unreadable: true,
    path: locateCopy(packageName, from),
    reason: `${codeOf(error)}: ${message}`,
  };
}

/**
 * Node's resolver, as a probe, asked the way a host is entitled to ask.
 *
 * `<name>/package.json` is tried first because it works for every package that
 * publishes its manifest. Packages that block that subpath (`exports` without
 * `./package.json`) fall back to resolving the entry point and walking up until a
 * manifest with a matching name is found — which is the only way to answer for a
 * package that hides its manifest and still be correct.
 *
 * The question is asked from `probeRequire`'s identity and the subject's directory is passed
 * as `paths`. Issue #7 measured what the previous shape cost: the probe file lived inside the
 * directory it was asking about, so once the reach guard had been installed — the first
 * extension loaded — the guard attributed the question to that extension and refused it. The
 * probe then caught the refusal and reported the copy as absent, and a host that boots twice
 * reported a healthy layout the second time. Asking as nobody's module is not a bypass: the
 * guard refuses a *caller*, and this caller is not an extension.
 */
export const nodeCopyProbe: ICopyProbe = {
  async resolve(packageName, dir): Promise<CopyAnswer> {
    const from = isAbsolute(dir) ? dir : resolvePath(dir);

    try {
      const manifestPath = probeRequire.resolve(`${packageName}/package.json`, { paths: [from] });
      // Node parses the manifest while resolving it, so a path that resolved is a file that
      // parsed. A version-less copy here is a manifest that declares no version, not one
      // nobody could read — the refusal arm earlier in this call is the other case.
      const manifest = await readManifest(manifestPath);
      return { path: dirname(manifestPath), version: versionOf(manifest) };
    } catch (error) {
      // Fall through only when the package may still be there: an absence, or a package
      // whose `exports` hides its manifest. Any other failure is a file Node reached and
      // could not read, and answering `null` for it is the defect this arm exists for.
      if (!isAbsence(error)) return unreadableCopy(packageName, from, error);
    }

    let entry: string;
    try {
      entry = probeRequire.resolve(packageName, { paths: [from] });
    } catch (error) {
      // Node reads the manifest to interpret the request, so a package whose manifest is
      // invalid fails here too — which is why both attempts have to classify, not just the
      // first. `null` stays reserved for the two codes that mean absence.
      if (!isAbsence(error)) return unreadableCopy(packageName, from, error);
      return null;
    }
    const found = await nearestManifest(dirname(entry), packageName);
    if (found === null) return { path: dirname(entry), version: '' };
    return { path: dirname(found.path), version: versionOf(found.manifest) };
  },

  async declaredRange(packageName, dir): Promise<string> {
    const found = await nearestManifest(isAbsolute(dir) ? dir : resolvePath(dir));
    if (found === null) return '';
    const { dependencies, peerDependencies, optionalDependencies } = found.manifest;
    for (const group of [dependencies, peerDependencies, optionalDependencies]) {
      const range = group?.[packageName];
      if (typeof range === 'string') return range;
    }
    return '';
  },
};

export interface CollectCopyEvidenceOptions {
  /** Who is depending, and from where. One entry per package that can see a copy. */
  readonly subjects: readonly CopySubject[];
  /** The package names whose copies matter — the ones that declare state. */
  readonly packages: readonly string[];
  /** The resolver. Node's own when omitted. */
  readonly probe?: ICopyProbe;
}

/**
 * Resolve every package from every subject, and return the evidence in a stable order.
 *
 * The order is subject-major, then package name as given, because that is the order
 * an operator reads a boot log in: "what the host sees, then what each extension
 * sees". Duplicate rows — two subjects that resolve the same copy — are kept, since
 * two declarants on one copy is exactly the pinned layout, and collapsing them here
 * would hide the difference between "two copies" and "two dependencies, one copy".
 */
export async function collectCopyEvidence(options: CollectCopyEvidenceOptions): Promise<CopyEvidence[]> {
  const probe = options.probe ?? nodeCopyProbe;
  const evidence: CopyEvidence[] = [];
  const seen = new Set<string>();

  for (const subject of options.subjects) {
    for (const packageName of options.packages) {
      const answer = await probe.resolve(packageName, subject.dir);
      if (answer === null) continue;
      const unreadable = isUnreadableCopy(answer);
      // The key names the kind as well as the path: an unreadable answer may carry no path,
      // and two subjects that failed over the same directory are two pieces of evidence.
      const key = `${subject.declaredBy}\u0000${packageName}\u0000${unreadable ? 'unreadable' : 'present'}\u0000${answer.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push({
        packageName,
        // A copy nobody can read declares no version either. The empty string is not a
        // claim about the copy — `manifestError` is what says the copy is unknown.
        version: unreadable ? '' : answer.version,
        path: answer.path,
        declaredBy: subject.declaredBy,
        declaredRange: await probe.declaredRange(packageName, subject.dir),
        ...(unreadable ? { manifestError: answer.reason } : {}),
      });
    }
  }

  return evidence;
}

/**
 * What the copies themselves say, read from their manifests.
 *
 * The declaration a package publishes and the declaration the runtime trusts used to be
 * two different sources with nothing reconciling them: `check-gates` read `novadb` from
 * the manifest, and `startExtensionHost` took an argument that defaulted to `{}` — so a
 * split install booted **green**, with the message "1 split package(s) declare none"
 * about a package that had declared four exports and `singleton`. Reading the manifest
 * at the resolved copy is what makes the boot path trust the same bytes the gate does.
 *
 * `unknown` is the other half of that honesty. A copy whose manifest cannot be read is
 * not a copy that declares nothing; it is a copy about which nothing is known, and the
 * diagnosis says so instead of answering with a reassurance.
 */
export interface CopyDeclarations {
  /** What each package declares, merged across the copies that were read. */
  readonly declarations: Readonly<Record<string, SharedDeclaration>>;
  /** Packages with at least one copy whose manifest could not be read. */
  readonly unknown: readonly string[];
}

/**
 * Read every copy's `stack` block, falling back to the legacy `novadb` alias, merged per
 * package.
 *
 * The neutral `stack` block is read first and `novadb` only when `stack` is absent
 * (`stack ?? novadb`), matching the extension contract reader and the manifest gate.
 * Merging across copies rather than per copy is deliberate: a split install is exactly
 * the layout where two copies may declare different things, and the risk is the union —
 * if one copy says `singleton`, the package needs one copy.
 */
export async function readCopyDeclarations(evidence: readonly CopyEvidence[]): Promise<CopyDeclarations> {
  const merged = new Map<string, { singleton: boolean; state: Set<string> }>();
  const unknown = new Set<string>();
  /** A copy's declaration, once read: `null` when the manifest names none. */
  const read = new Map<string, SharedDeclaration | null>();

  for (const copy of evidence) {
    // A copy the resolver could not read is unknown by definition. Reading
    // `join(copy.path, 'package.json')` for it would either fail again or, worse, with an
    // empty path, read the *working directory's* manifest and attribute its declaration to
    // a copy that was never examined.
    if (copy.manifestError !== undefined) {
      unknown.add(copy.packageName);
      continue;
    }
    if (!read.has(copy.path)) {
      const manifest = await readManifest(join(copy.path, 'package.json'));
      if (manifest === null) unknown.add(copy.packageName);
      const declaration = manifest?.stack ?? manifest?.novadb;
      read.set(copy.path, isDeclaration(declaration) ? declaration : null);
    }
    const declared = read.get(copy.path) ?? null;
    if (declared === null) continue;
    const entry = merged.get(copy.packageName) ?? { singleton: false, state: new Set<string>() };
    if (declared.singleton === true) entry.singleton = true;
    for (const name of declared.moduleScopeState ?? []) entry.state.add(name);
    merged.set(copy.packageName, entry);
  }

  const declarations: Record<string, SharedDeclaration> = {};
  for (const [packageName, entry] of merged) {
    declarations[packageName] = {
      ...(entry.singleton ? { singleton: true } : {}),
      ...(entry.state.size > 0 ? { moduleScopeState: [...entry.state].sort() } : {}),
    };
  }
  return { declarations, unknown: [...unknown].sort() };
}

const isDeclaration = (value: unknown): value is SharedDeclaration =>
  typeof value === 'object' &&
  value !== null &&
  (typeof (value as SharedDeclaration).singleton === 'boolean' ||
    Array.isArray((value as SharedDeclaration).moduleScopeState));

export interface InstalledCopiesOptions extends CollectCopyEvidenceOptions, DiagnoseCopiesOptions {
  /**
   * Declarations that override what the manifests say, keyed by package name.
   *
   * Override rather than replace: a host may know something the manifest does not — a
   * package installed from a tarball whose manifest block was stripped, say — and an
   * entry for a package the manifests describe replaces that package's entry, leaving
   * every other package's reading intact.
   */
  readonly declarations?: Readonly<Record<string, SharedDeclaration>>;
}

/** Collect, read the declarations, then report. The one call a host makes on boot. */
export async function diagnoseInstalledCopies(options: InstalledCopiesOptions): Promise<CopyDiagnosis> {
  const evidence = await collectCopyEvidence(options);
  const inferred = await readCopyDeclarations(evidence);
  return diagnoseCopies(
    evidence,
    { ...inferred.declarations, ...options.declarations },
    {
      failOnAnySplit: options.failOnAnySplit,
      unknown: inferred.unknown,
    },
  );
}

/** Collect, read the declarations, then refuse to start on a split that matters. */
export async function assertInstalledCopies(options: InstalledCopiesOptions): Promise<CopyDiagnosis> {
  const evidence = await collectCopyEvidence(options);
  const inferred = await readCopyDeclarations(evidence);
  return assertSingleCopies(
    evidence,
    { ...inferred.declarations, ...options.declarations },
    {
      failOnAnySplit: options.failOnAnySplit,
      unknown: inferred.unknown,
    },
  );
}
