/**
 * IT-232 — the layout nobody checks until a number is wrong.
 *
 * A framework cannot know how many copies the installer produced; the running
 * process can, because each copy has a distinct resolved path. This module is the
 * comparison: it takes evidence the host collected (name, version, resolved path,
 * who declared it and with what range), groups by package name, and reports the
 * ones installed more than once.
 *
 * It reports rather than merges. Collapsing copies with an `overrides` line is a
 * deployer's decision and it silently changes which version an extension runs, so
 * the framework's job is to say what is installed — not to pick.
 *
 * Whether a split matters is a property of the package, not of the split: two copies
 * of a pure function agree. So the risk line is derived from the declaration —
 * `singleton` and `moduleScopeState` — and an undeclared split is reported as a
 * duplicate but does not fail the diagnosis unless the caller asks it to.
 *
 * @module @agentix-e/db-node/health/diagnose-copies
 */

/** One resolved copy of one package, as the host observed it. */
export interface CopyEvidence {
  /** Package name as declared, e.g. `@acme/kit`. */
  readonly packageName: string;
  /** Version of this copy. */
  readonly version: string;
  /** Absolute, resolved path of this copy's directory. */
  readonly path: string;
  /** The package that depends on it, e.g. `@acme/ext-writer`. */
  readonly declaredBy: string;
  /** The range that dependency declares, e.g. `^2.0.0`. */
  readonly declaredRange: string;
  /**
   * The resolver's refusal, when the copy is on disk and would not answer for its manifest.
   *
   * A row carrying this is evidence that *something* is installed and no evidence of what
   * it is: the version is empty because it was never read, not because the copy declares
   * none. Issue #8 is the measurement of what happens when such a copy is dropped instead
   * — the layout is pronounced clean while two copies exist.
   */
  readonly manifestError?: string;
}

/** What a shared package says about itself, mirrored from its manifest. */
export interface SharedDeclaration {
  readonly moduleScopeState?: readonly string[];
  readonly singleton?: boolean;
}

export interface InstalledCopy {
  readonly version: string;
  /** The resolved path of this copy — the identity of the copy, not its version. */
  readonly path: string;
  /** Every dependency that resolved to this copy, with the range it declared. */
  readonly declarations: readonly { readonly declaredBy: string; readonly declaredRange: string }[];
}

export interface DuplicatePackage {
  readonly packageName: string;
  /** Copies sorted by version, then path — the message is a report, not a stream. */
  readonly copies: readonly InstalledCopy[];
  /** What the declaration says is at risk. Empty when the package declared nothing. */
  readonly atRisk: readonly string[];
  /**
   * Whether a copy's manifest could not be read.
   *
   * A split of a package nobody can read is not a split that is safe: the risk is
   * unknown, and this framework treats unknown as a refusal rather than as a silence.
   */
  readonly unreadable: boolean;
}

export interface CopyDiagnosis {
  readonly ok: boolean;
  /** Present when `ok` is false. */
  readonly code?: 'E_SHARED_DEP_MULTIPLE_COPIES';
  /** The report an operator reads, one line per copy. */
  readonly message: string;
  /** Every package installed more than once, whether or not it is at risk. */
  readonly duplicates: readonly DuplicatePackage[];
  /**
   * Packages with a copy whose manifest could not be read, so how many exist is unknown.
   *
   * Separate from `duplicates` because the two are different findings: a split is a count
   * that is too high, and an unreadable copy is a count that cannot be given at all. Both
   * refuse — unknown is not a reassurance — but only the first can be rendered copy by
   * copy, and a report that merged them would claim a copy count it does not have.
   */
  readonly unknown: readonly UnknownCopy[];
}

/** One package whose copy would not answer for its manifest. */
export interface UnknownCopy {
  readonly packageName: string;
  /** The copy's directory when the probe located one, `''` when it could not. */
  readonly path: string;
  /** What the resolver said, verbatim. */
  readonly reason: string;
}

export interface DiagnoseCopiesOptions {
  /** Treat any split as a failure, even for a package that declared nothing. */
  readonly failOnAnySplit?: boolean;
  /** Packages with a copy whose manifest could not be read, so nothing is known of them. */
  readonly unknown?: readonly string[];
}

export const MULTIPLE_COPIES = 'E_SHARED_DEP_MULTIPLE_COPIES';

// Version first, then path: two copies of one version are ordered by where they
// are, which is the only thing that tells them apart. `localeCompare` returns zero
// for equal strings, so the fallback needs no conditional of its own.
const byVersionThenPath = (a: InstalledCopy, b: InstalledCopy): number =>
  a.version.localeCompare(b.version) || a.path.localeCompare(b.path);

function riskOf(declaration: SharedDeclaration | undefined, unreadable: boolean): string[] {
  const risk: string[] = [];
  if (unreadable) risk.push('its manifest could not be read, so what it declares is unknown');
  if (declaration === undefined) return risk;
  if (declaration.singleton === true) risk.push('process-unique identity');
  const state = declaration.moduleScopeState ?? [];
  if (state.length > 0) risk.push(`shared state (${state.join(', ')})`);
  return risk;
}

function render(duplicates: readonly DuplicatePackage[], unknown: readonly UnknownCopy[]): string {
  const counts: string[] = [];
  if (duplicates.length > 0) counts.push(`${duplicates.length} shared package(s) are installed more than once`);
  if (unknown.length > 0) counts.push(`${unknown.length} could not be read, so how many are installed is unknown`);
  const lines: string[] = [`${MULTIPLE_COPIES}: ${counts.join('; ')}`];
  for (const duplicate of duplicates) {
    lines.push(`  ${duplicate.packageName} — ${duplicate.copies.length} copies`);
    for (const copy of duplicate.copies) {
      lines.push(`    ${duplicate.packageName} ${copy.version}  ${copy.path}`);
      for (const declaration of copy.declarations) {
        lines.push(
          declaration.declaredRange === ''
            ? `      declared by ${declaration.declaredBy} (no range declared)`
            : `      declared by ${declaration.declaredBy} ${declaration.declaredRange}`,
        );
      }
    }
    lines.push(
      duplicate.atRisk.length > 0
        ? `    at risk: ${duplicate.atRisk.join(', ')}`
        : '    at risk: nothing — this package declares no module-scope state',
    );
  }
  for (const entry of unknown) {
    lines.push(
      entry.path === ''
        ? `  ${entry.packageName} — a copy did not answer for its manifest, and the directory could not be found`
        : `  ${entry.packageName} — the copy at ${entry.path} did not answer for its manifest`,
    );
    lines.push(`    ${entry.reason}`);
  }
  return lines.join('\n');
}

/**
 * Group observed copies by package name and say which ones are installed twice.
 *
 * The result is deterministic for a given set of evidence, because an operator
 * diffing two boots is the most common way this gets read.
 */
export function diagnoseCopies(
  evidence: readonly CopyEvidence[],
  declarations: Readonly<Record<string, SharedDeclaration>> = {},
  options: DiagnoseCopiesOptions = {},
): CopyDiagnosis {
  const grouped = new Map<string, CopyEvidence[]>();
  for (const copy of evidence) {
    const list = grouped.get(copy.packageName);
    if (list === undefined) grouped.set(copy.packageName, [copy]);
    else list.push(copy);
  }

  const unknownDeclared = new Set(options.unknown ?? []);
  const duplicates: DuplicatePackage[] = [];
  const unknown: UnknownCopy[] = [];
  for (const [packageName, rows] of [...grouped].sort(([a], [b]) => a.localeCompare(b))) {
    const unreadable = rows.filter((row) => row.manifestError !== undefined);
    // One entry per directory, not one per row: a broken copy at the app root is resolved by
    // the working directory *and* by every extension installed under it, and both resolve the
    // same directory. The evidence keeps one row per subject by design — that is how a split
    // is detected — but `unknown` is a count of copies, so the same rule applies to it.
    // `path === ''` means the walk found nothing, and two subjects that could not locate a
    // copy are not two copies: one entry per package is the whole fact.
    const unreadableByPath = new Map<string, CopyEvidence>();
    for (const row of unreadable) {
      if (!unreadableByPath.has(row.path)) unreadableByPath.set(row.path, row);
    }
    for (const row of [...unreadableByPath.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      unknown.push({ packageName, path: row.path, reason: row.manifestError ?? '' });
    }
    // Copies are counted by resolved path, not by row: two dependencies that resolve
    // to the same copy are one copy with two declarants, which is what the pinned
    // layout looks like and the case this must not report as a split.
    const byPath = new Map<string, CopyEvidence[]>();
    for (const row of rows) {
      // An unreadable row is not a copy the report can count: it has no version, and its
      // path may be unknown. Counting it would invent a number; `unknown` carries the fact
      // instead, and the refusal below follows from it.
      if (row.manifestError !== undefined) continue;
      const list = byPath.get(row.path);
      if (list === undefined) byPath.set(row.path, [row]);
      else list.push(row);
    }
    if (byPath.size < 2) continue;
    const readFailed = unreadable.length > 0 || unknownDeclared.has(packageName);
    duplicates.push({
      packageName,
      copies: [...byPath.values()]
        .map((declarants) => ({
          version: declarants[0]!.version,
          path: declarants[0]!.path,
          declarations: declarants
            .map((row) => ({ declaredBy: row.declaredBy, declaredRange: row.declaredRange }))
            .sort((a, b) => a.declaredBy.localeCompare(b.declaredBy)),
        }))
        .sort(byVersionThenPath),
      atRisk: riskOf(declarations[packageName], readFailed),
      unreadable: readFailed,
    });
  }

  const atRisk = duplicates.filter((duplicate) => duplicate.atRisk.length > 0);
  const failing = options.failOnAnySplit === true ? duplicates : atRisk;

  if (failing.length === 0 && unknown.length === 0) {
    // "declare none" is counted rather than assumed: a package whose manifest could not
    // be read is in `unknown` by then, because unknown is not a reassurance.
    const declaredNothing = duplicates.filter((duplicate) => duplicate.atRisk.length === 0).length;
    return {
      ok: true,
      message:
        duplicates.length === 0
          ? `no shared dependency is installed twice (${grouped.size} package(s) observed)`
          : `no shared dependency that declares state is installed twice ` +
            `(${declaredNothing} split package(s) declare none)`,
      duplicates,
      unknown: [],
    };
  }

  return {
    ok: false,
    code: MULTIPLE_COPIES,
    message: render(failing, unknown),
    duplicates,
    unknown,
  };
}

/** Thrown by `assertSingleCopies` when a shared package is installed twice. */
export class SharedDependencyCopiesError extends Error {
  public readonly code = MULTIPLE_COPIES;

  constructor(readonly diagnosis: CopyDiagnosis) {
    super(diagnosis.message);
    this.name = 'SharedDependencyCopiesError';
  }
}

/**
 * Fail the boot rather than serve from a split layout.
 *
 * Called with the evidence the host can collect at startup — `require.resolve` per
 * shared package, or the paths it found on disk — this turns a silent wrong total
 * into a named failure before the first request.
 */
export function assertSingleCopies(
  evidence: readonly CopyEvidence[],
  declarations: Readonly<Record<string, SharedDeclaration>> = {},
  options: DiagnoseCopiesOptions = {},
): CopyDiagnosis {
  const diagnosis = diagnoseCopies(evidence, declarations, options);
  if (!diagnosis.ok) throw new SharedDependencyCopiesError(diagnosis);
  return diagnosis;
}
