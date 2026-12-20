/**
 * What this build depends on, as `/control/dependencies` reports it.
 *
 * The endpoint exists for one reason: a declared dependency that nothing uses
 * is invisible until someone lists them. Reading the manifest — rather than a
 * hand-maintained table — means the answer cannot drift from what the package
 * actually declares, and an unannotated dependency surfaces as `purpose: null`
 * instead of being quietly omitted.
 */

import { readFileSync } from 'node:fs';

/** One external dependency, as reported over the control surface. */
export interface ControlDependency {
  readonly name: string;
  /** `runtime` is installed and used; `peer` is supplied by the host; `optional` may be absent. */
  readonly kind: 'runtime' | 'peer' | 'optional';
  readonly required: boolean;
  /** What it is for, or `null` when the build has not said. */
  readonly purpose: string | null;
}

/** The subset of a package manifest this module reads. */
export interface ManifestShape {
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/**
 * Annotated purposes for this package's own dependencies.
 *
 * Kept next to the reader so adding a dependency without describing it is a
 * visible omission (`purpose: null`) in the endpoint's own output.
 */
export const DEPENDENCY_NOTES: Readonly<Record<string, string>> = {
  'better-sqlite3': 'Raft log and metadata persistence',
  '@mongodb-js/zstd': 'Snapshot shard compression',
  pg: 'Wire-protocol forwarding to a PostgreSQL endpoint',
  '@xmldom/xmldom': 'XML parsing for SAML 2.0 assertion verification',
  'xml-crypto': 'XMLDSig verification for SAML 2.0 assertions',
  pino: 'Structured logging',
  '@agentix-e/db-specs': 'Type-only contract leaf',
  '@agentix-e/db-extension': 'Type-only contract an extension author codes against',
};

/** Names declared in an optional record, treating absence as an empty set. */
function declaredNames(record: Record<string, string> | undefined): string[] {
  return record === undefined ? [] : Object.keys(record);
}

/** Describe a manifest's dependencies, sorted by name for a stable answer. */
export function describeManifest(manifest: ManifestShape): ControlDependency[] {
  const rows: ControlDependency[] = [];
  for (const name of declaredNames(manifest.dependencies)) {
    rows.push({ name, kind: 'runtime', required: true, purpose: DEPENDENCY_NOTES[name] ?? null });
  }
  for (const name of declaredNames(manifest.peerDependencies)) {
    const optional = manifest.peerDependenciesMeta?.[name]?.optional === true;
    rows.push({
      name,
      kind: optional ? 'optional' : 'peer',
      required: !optional,
      purpose: DEPENDENCY_NOTES[name] ?? null,
    });
  }
  // Manifest keys are unique, so two rows can never compare equal.
  return rows.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Read this package's own manifest and describe it. */
export function manifestDependencies(): ControlDependency[] {
  const manifestPath = new URL('../../../package.json', import.meta.url);
  return describeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as ManifestShape);
}
