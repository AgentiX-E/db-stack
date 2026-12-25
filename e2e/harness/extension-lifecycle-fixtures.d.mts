/**
 * Types for the extension-lifecycle tarball fixtures.
 *
 * The fixture module is `.mjs` because it is loaded by a test that also spawns plain
 * Node processes; the declarations keep the suite's imports typed without casts.
 */

export interface ExtensionRelease {
  readonly version: string;
  readonly bytes: Buffer;
  readonly url: string;
  readonly integrity: string;
}

export interface ExtensionPackument {
  readonly name: string;
  readonly 'dist-tags': Record<string, string>;
  readonly versions: Record<string, unknown>;
}

export interface BuiltExtensionReleases {
  readonly name: string;
  readonly releases: Map<string, ExtensionRelease>;
  readonly packument: ExtensionPackument;
}

export declare function buildExtensionReleases(
  tarballUrl: (version: string) => string,
  integrityOf: (tarball: Buffer, version: string) => string,
): BuiltExtensionReleases;

export declare const EXTENSION_PACKAGE_NAME: string;
export declare const EXTENSION_RELEASE_VERSIONS: readonly string[];
