/**
 * Types for the shared-dependency fixtures.
 *
 * The fixture module is `.mjs` because it shells out to `npm` from a test that may
 * not have a TypeScript build in front of it; the declarations are here so the suite
 * can import it without a `ts-ignore`, which is the only way an assertion about
 * resolved paths stays honest about their types.
 */

export interface BuiltFixtures {
  /** The app with two copies of `@acme/kit` — the legal, split layout. */
  readonly split: string;
  /** The same two extensions with one copy, produced by an `overrides` line. */
  readonly pinned: string;
  /** Two releases of one hot-reloadable slot, installed side by side. */
  readonly hot: string;
  readonly tar: string;
  readonly root: string;
}

/** What the store suites need: one app, two extensions, no split layout to explain. */
export interface BuiltStoreFixtures {
  /** An app holding `ext-writer` (writes a chosen row) and `ext-budget` (grants once). */
  readonly app: string;
  readonly tar: string;
  readonly root: string;
}

/**
 * One extension the import guard is asked about, and the answer it must get.
 *
 * `expect` is what gate rule 14 reads: a suite that only tested refusals would look
 * thorough and could only ever get stricter, so both directions are named here rather
 * than in the suite's prose.
 */
export interface GuardFixture {
  readonly name: string;
  readonly expect: 'refused' | 'admitted';
  /** The `via` the refusal must name, or `null` when the fixture is admitted. */
  readonly via: 'specifier' | 'reach' | null;
  /**
   * How the same target is named, which is what gate rule 17 reads.
   *
   * `name` is a specifier equal to the package's name, `absolute` a path that resolves to it,
   * `relative` a `..` that walks to it. One target, three spellings: a suite that only ever
   * spells the name cannot tell a predicate on the request from one on the resolution.
   */
  readonly spelling: 'name' | 'absolute' | 'relative' | null;
  /**
   * When the refusal is expected: during the load, or from a closure the extension returned.
   *
   * The second is a different channel — the activation is admitted and the reach happens when
   * it runs — which is why it is declared rather than inferred from the fixture's name.
   */
  readonly when: 'boot' | 'after-boot';
}

export const GUARD_FIXTURES: readonly GuardFixture[];

export interface ResolvedCopy {
  readonly packageName: string;
  readonly version: string;
  readonly path: string;
}

export interface DeclarationEvidence extends ResolvedCopy {
  readonly declaredBy: string;
  readonly declaredRange: string;
}

/**
 * The contract the fixture host offers, and the one every fixture extension declares.
 *
 * Typed here because the suites pass it straight into a child process's config and back
 * into `startExtensionHost`: the epoch and the ceiling are part of it, since the boot
 * path binds this same object to the registry it publishes to.
 */
export const HOST_CONTRACT: {
  readonly contractId: string;
  readonly contractVersion: string;
  readonly compatibilityLevel: 'exact' | 'backward' | 'forward' | 'none';
  readonly contractEpoch: number;
  readonly priorityCeiling: number;
};

export function buildExtensionFixtures(root: string): BuiltFixtures;
export function buildStoreFixtures(root: string): BuiltStoreFixtures;
export function copiesOf(appDir: string, packageName?: string): ResolvedCopy[];
export function declarationsOf(appDir: string): DeclarationEvidence[];

/** Where a second installation was placed, as the directory a diagnosis resolves. */
export function installCoreCopy(app: string, options?: { under?: string }): string;
export function installExtensionCopy(app: string, options?: { under?: string }): string;
