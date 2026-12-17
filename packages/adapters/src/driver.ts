/**
 * Resolve an optional database driver only when an adapter opens a connection.
 *
 * The drivers are declared as optional dependencies: importing the package or
 * constructing an engine must not load a driver the deployment does not use.
 * `createRequire` reaches the CommonJS packages from this ESM package without a
 * bare `require`, which does not exist in an ES module.
 *
 * @module driver
 */

import { createRequire } from "node:module";

const nodeRequire = createRequire(import.meta.url);

/** Load an optional driver module by name. */
export function loadDriver<T>(specifier: string): T {
  return nodeRequire(specifier) as T;
}
