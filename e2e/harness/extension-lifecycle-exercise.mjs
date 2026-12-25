/**
 * Exercises the extension-lifecycle fixtures and the rollout ledger in a process that
 * imports both untransformed.
 *
 * The suites import `extension-lifecycle-fixtures.mjs` through Vitest, which rewrites ESM
 * before Node runs it: the V8 record addresses a text larger than the file on disk and
 * `coverage.ts` refuses it. The ledger is loaded by the spawned node, so its paths are
 * measured there, but only the ones the HTTP surface reaches. This probe is spawned as
 * its own process, imports both files directly and calls every export and every ledger
 * method — including the refusals a control route maps — so both are measured honestly.
 *
 * It is a probe, not a test: the assertions live in the suite that spawns it.
 *
 *   node extension-lifecycle-exercise.mjs <root>   ->  one JSON document on stdout
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EXTENSION_PACKAGE_NAME,
  EXTENSION_RELEASE_VERSIONS,
  buildExtensionReleases,
} from './extension-lifecycle-fixtures.mjs';
import { FileRolloutCoordinator } from './rollout-ledger.mjs';

const root = process.argv[2];
if (!root) {
  process.stderr.write('[extension-lifecycle-exercise] root directory missing\n');
  process.exit(2);
}

mkdirSync(root, { recursive: true });

const integrityOf = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const releases = buildExtensionReleases((version) => `https://registry.test/tarballs/${version}.tgz`, integrityOf);
const first = releases.releases.get('1.0.0');
const failingLoad = releases.releases.get('3.0.0');
const failingStart = releases.releases.get('4.0.0');
if (failingLoad.version !== '3.0.0' || failingStart.version !== '4.0.0') {
  throw new Error('the fixture releases lost their behaviour flags');
}

/** Run a ledger call that must refuse and report its code. */
function refusal(run) {
  try {
    run();
    return 'no-refusal';
  } catch (error) {
    return { code: error.code, isProductError: error.name === 'ExtensionRolloutError' };
  }
}

const ledgerFile = join(root, 'rollouts.json');
const coordinator = new FileRolloutCoordinator(ledgerFile);

// A file that does not exist yet reads as an empty ledger; verdict of an absent target is null.
const initialList = coordinator.list();
const absentVerdict = coordinator.verdict('billing', '1.0.0');

const openRefusals = {
  empty: refusal(() => coordinator.open({ slotId: 'billing', version: '1.0.0', nodes: [] })),
  duplicateNode: refusal(() => coordinator.open({ slotId: 'billing', version: '1.0.0', nodes: ['a', 'a'] })),
};

// A three-node quorum rollout: one refusal still leaves enough live nodes to reach a majority.
const quorum = coordinator.open({ slotId: 'billing', version: '1.0.0', policy: 'quorum', nodes: ['a', 'b', 'c'] });
const duplicateOpen = refusal(() => coordinator.open({ slotId: 'billing', version: '1.0.0', nodes: ['a'] }));
const full = coordinator.open({ slotId: 'other', version: '9.9.9', nodes: ['only'] });

const reportRefusals = {
  unknownRollout: refusal(() => coordinator.report('billing', '9.9.9', 'a', true)),
  unknownNode: refusal(() => coordinator.report('billing', '1.0.0', 'stranger', true)),
};

const refusedWithReason = coordinator.report('billing', '1.0.0', 'a', false, 'storage schema refused');
const failedAll = coordinator.report('other', '9.9.9', 'only', false);
const closedFailed = refusal(() => coordinator.report('other', '9.9.9', 'only', true));

const notReadyPromote = refusal(() => coordinator.promote('billing', '1.0.0'));
const unknownPromote = refusal(() => coordinator.promote('billing', '9.9.9'));
const unknownFail = refusal(() => coordinator.fail('billing', '9.9.9', 'none'));

const ready = coordinator.report('billing', '1.0.0', 'b', true);
coordinator.report('billing', '1.0.0', 'c', true);
const promoted = coordinator.promote('billing', '1.0.0');
const promotedAgain = coordinator.promote('billing', '1.0.0');
const closedPromoted = refusal(() => coordinator.report('billing', '1.0.0', 'c', true));
const failPromoted = refusal(() => coordinator.fail('billing', '1.0.0', 'late'));

// A manual failure with a reason, then close removes only that rollout.
const manual = coordinator.open({ slotId: 'manual', version: '1.0.0', nodes: ['a'] });
const manualFailed = coordinator.fail('manual', '1.0.0', 'operator stopped the rollout');
coordinator.close('manual', '1.0.0');
const afterClose = coordinator.list();
const closedVerdict = coordinator.verdict('manual', '1.0.0');

// A corrupt file and a file without a rollouts array both read as empty.
const corruptFile = join(root, 'corrupt.json');
writeFileSync(corruptFile, 'not json');
const notArrayFile = join(root, 'not-array.json');
writeFileSync(notArrayFile, JSON.stringify({ rollouts: {} }));
const corruptList = new FileRolloutCoordinator(corruptFile).list();
const notArrayList = new FileRolloutCoordinator(notArrayFile).list();

process.stdout.write(
  `${JSON.stringify({
    packageName: EXTENSION_PACKAGE_NAME,
    fixtureName: releases.name,
    versions: EXTENSION_RELEASE_VERSIONS,
    releaseKeys: [...releases.releases.keys()],
    firstRelease: {
      version: first.version,
      url: first.url,
      integrity: first.integrity,
      integrityOfBytes: integrityOf(first.bytes),
      byteLength: first.bytes.length,
    },
    packument: {
      latest: releases.packument['dist-tags'].latest,
      versions: Object.keys(releases.packument.versions),
      firstDist: releases.packument.versions['1.0.0'].dist,
    },
    initialList,
    absentVerdict,
    openRefusals,
    quorum,
    duplicateOpen,
    full,
    reportRefusals,
    refusedWithReason,
    failedAll,
    closedFailed,
    notReadyPromote,
    unknownPromote,
    unknownFail,
    ready,
    promoted,
    promotedAgain,
    closedPromoted,
    failPromoted,
    manual,
    manualFailed,
    afterClose,
    closedVerdict,
    corruptList,
    notArrayList,
  })}\n`,
);
