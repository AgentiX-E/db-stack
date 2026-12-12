/**
 * IT-292 — the diagnosis is the host asking about itself, and the guard refused the question.
 *
 * Issue #7 measured one control answering `ok: true` in the four deployments whose defect it
 * was written to cover. Two of the four are this module's:
 *
 *   - **the probe asked from inside the subject's directory.** The file it created to resolve
 *     from lives in the extension it is asking about, so once any extension has been loaded the
 *     guard attributes the question to that extension and refuses it — correctly, since an
 *     extension resolving the core package is the case the guard exists to refuse. The probe
 *     then turned the refusal into `null`, and `null` is documented as "absent".
 *   - **the host's own copy was never a subject.** `process.cwd()` was the definition of the
 *     installation, which is true for `npm start` in the app directory and false for a systemd
 *     unit, a container `ENTRYPOINT`, a supervisor, or `node /opt/host/main.js`.
 *
 * What this module now does is ask the question the host is entitled to ask about itself: the
 * probe file lives inside this package, and `paths` names the directory the answer has to come
 * from. The fixture below is two real copies of the core package on disk — one hoisted in the
 * app, one nested under an extension — and every assertion is Node's own resolver reading it.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { CORE_PACKAGE } from '../../extension/core-name.js';
import { ownPackageRoot } from '../../extension/own-root.js';
import { guardReach } from '../../extension/reach-guard.js';
import { collectCopyEvidence, diagnoseInstalledCopies } from '../copy-evidence.js';

const root = mkdtempSync(join(tmpdir(), 'it292-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const APP = join(root, 'app');
const EXTENSION = join(APP, 'node_modules', '@acme', 'ext-writer');
const HOISTED = join(APP, 'node_modules', '@agentix-e', 'db-node');
const NESTED = join(EXTENSION, 'node_modules', '@agentix-e', 'db-node');

/**
 * What this package publishes about itself, read from the manifest that ships.
 *
 * The copies below carry *these* bytes rather than a block the test wrote, because the claim
 * issue #7 §3 made is about the shipped manifest: the diagnosis looked for a declaration and
 * the package that owns the singleton registry did not have one.
 */
const DECLARATION = JSON.parse(readFileSync(join(ownPackageRoot(), 'package.json'), 'utf8')).novadb as {
  singleton?: boolean;
};

/** One copy of the core package, with the declaration the real one publishes. */
function writeCopy(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: CORE_PACKAGE, version, main: 'index.js', novadb: DECLARATION }, null, 2),
  );
  writeFileSync(join(dir, 'index.js'), 'export const marker = true;\n');
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

writeJson(join(APP, 'package.json'), {
  name: '@acme/app',
  version: '1.0.0',
  dependencies: { [CORE_PACKAGE]: '^2.0.0' },
});
writeJson(join(EXTENSION, 'package.json'), {
  name: '@acme/ext-writer',
  version: '1.0.0',
  dependencies: { [CORE_PACKAGE]: '^1.0.0' },
});
writeCopy(HOISTED, '2.0.0');
writeCopy(NESTED, '1.0.0');

const ENTRY = join(EXTENSION, 'index.js');

/** The two subjects a host has: where it lives, and where its extensions live. */
const subjects = [
  { declaredBy: '@acme/app', dir: APP },
  { declaredBy: '@acme/ext-writer', dir: EXTENSION },
];

/** The copies one pass observes, by path, in the order the diagnosis reports them. */
async function pathsSeen(): Promise<string[]> {
  const evidence = await collectCopyEvidence({ subjects, packages: [CORE_PACKAGE] });
  return evidence.map((row) => row.path).sort();
}

describe('the copy probe asks as the host', () => {
  it('publishes the declaration the diagnosis looks for', () => {
    // R38 in issue #7: two real copies, `ok: true`, and a message about a package that
    // "declares none" — for the package whose registries the whole guard exists to keep single.
    expect(DECLARATION.singleton).toBe(true);
  });

  it('sees both copies before any extension has been loaded', async () => {
    expect(await pathsSeen()).toEqual([NESTED, HOISTED].sort());
  });

  it('still sees the extension’s copy after the guard is installed', async () => {
    // The state issue #7 §5 measured: one boot, one guard, one directory that never changed —
    // and a diagnosis that reported the extension's copy as absent from then on.
    const release = guardReach(ENTRY);
    try {
      expect(await pathsSeen()).toEqual([NESTED, HOISTED].sort());
    } finally {
      release();
    }
  });

  it('answers the same split on a second pass in the same process', async () => {
    // The second boot of one process: R47 in issue #7 read "0 package(s) observed" here, which
    // is the reassurance the report is about. The message is compared, not only `ok`.
    const release = guardReach(ENTRY);
    try {
      const first = await diagnoseInstalledCopies({ subjects, packages: [CORE_PACKAGE] });
      const second = await diagnoseInstalledCopies({ subjects, packages: [CORE_PACKAGE] });

      expect(second.message).toBe(first.message);
      expect(second.ok).toBe(false);
      expect(second.message).toContain(HOISTED);
      expect(second.message).toContain(NESTED);
      expect(second.message).toContain('at risk: process-unique identity');
    } finally {
      release();
    }
  });

  it('names a directory that is a package root, and names this one', () => {
    // The one fact the guard and the diagnosis now share. Reading the manifest is the assertion
    // that matters: a path two levels up is only an install root if it is a package.
    expect(ownPackageRoot()).toBe(join(import.meta.dirname, '..', '..', '..'));
    expect(JSON.parse(readFileSync(join(ownPackageRoot(), 'package.json'), 'utf8')).name).toBe(CORE_PACKAGE);
  });

  it('is admitted even when its own package is a registered extension root', async () => {
    // The attribution is by construction: the probe file is inside this package, and the guard
    // admits anything inside it. Registering this package as an extension root is the worst
    // case a caller can arrange, and the question is still answered.
    const release = guardReach(join(ownPackageRoot(), 'dist', 'extension', 'index.js'));
    try {
      expect(await pathsSeen()).toEqual([NESTED, HOISTED].sort());
    } finally {
      release();
    }
  });
});
