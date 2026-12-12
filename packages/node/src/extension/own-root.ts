/**
 * IT-292 — where this package lives, stated once.
 *
 * Two modules need this answer and they are not the same kind of module: the reach guard
 * decides "may this caller name the package?" by a path prefix, and the layout diagnosis asks
 * "which copy does the host itself see?" from a file it creates. A second computation of the
 * same fact is a second answer waiting to disagree — and the sentence issue #7 measured was
 * written against `process.cwd()`, which only sometimes equals this directory.
 *
 * @module @agentix-e/db-node/extension/own-root
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The package this module belongs to.
 *
 * Two levels up from `dist/extension/own-root.js` — and from `src/extension/own-root.ts` under
 * the test runner, which is the same two levels. A module inside the package may resolve the
 * package by name; nothing else may, and "inside" is answered by a path prefix rather than by a
 * list of files.
 */
export function ownPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}
