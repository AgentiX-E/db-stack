/**
 * Exercises every export of `extension-fixtures.mjs` in a process that imports it
 * untransformed.
 *
 * The suites import the fixture module through Vitest, which rewrites ESM before Node
 * runs it, so V8's byte offsets belong to a text five times the size of the file on disk
 * and `coverage.ts` refuses the record rather than attribute it to the wrong nodes. This
 * program is spawned as its own process and imports the same module directly: Node runs
 * the file as it is on disk, the dump addresses the real offsets, and the fixture stops
 * being a file no gate can measure.
 *
 * It is a probe, not a test: every assertion lives in the suite that spawns it. The JSON
 * it prints is the evidence that each call returned what its caller expects.
 *
 *   node fixtures-exercise.mjs <root>   ->  one JSON document on stdout
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  GUARD_FIXTURES,
  HOST_CONTRACT,
  buildExtensionFixtures,
  buildStoreFixtures,
  copiesOf,
  declarationsOf,
  installCoreCopy,
  installExtensionCopy,
} from './extension-fixtures.mjs';

const root = process.argv[2];
if (!root) {
  process.stderr.write('[fixtures-exercise] root directory missing\n');
  process.exit(2);
}

const built = buildExtensionFixtures(root);
const store = buildStoreFixtures(join(root, 'store'));

// A plain, unscoped package and two malformed scoped entries: each is a walk `copiesOf` or
// `declarationsOf` has to survive rather than a fixture any suite needs.
const plain = join(built.split, 'node_modules', 'plain');
mkdirSync(plain, { recursive: true });
writeFileSync(join(plain, 'package.json'), JSON.stringify({ name: 'plain', version: '1.0.0' }));
const scope = join(built.split, 'node_modules', '@acme');
writeFileSync(join(scope, 'NOTES'), 'not a package');
mkdirSync(join(scope, 'no-manifest'));

const splitCopies = copiesOf(built.split);
const pinnedCopies = copiesOf(built.pinned);
const writerCopies = copiesOf(built.split, '@acme/ext-writer');
const emptyCopies = copiesOf(join(root, 'no-such-app'));
const splitDeclarations = declarationsOf(built.split);
const storeDeclarations = declarationsOf(store.app);
const noModulesDeclarations = declarationsOf(join(root, 'no-such-app'));

const coreUnder = installCoreCopy(join(root, 'app-core'), { under: 'ext-copy' });
const extensionUnder = installExtensionCopy(join(root, 'app-extension'), { under: 'ext-copy' });

process.stdout.write(
  `${JSON.stringify({
    guardFixtures: GUARD_FIXTURES.length,
    contract: HOST_CONTRACT,
    splitCopies,
    pinnedCopies,
    writerCopies,
    emptyCopies,
    splitDeclarations,
    storeDeclarations,
    noModulesDeclarations,
    coreUnder,
    extensionUnder,
    tarEntries: built.tar,
    storeTar: store.tar,
  })}\n`,
);
