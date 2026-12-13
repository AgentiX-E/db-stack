/**
 * IT-296 — the copy that is there and will not answer.
 *
 * Issue #8 measured the hole: a package whose `package.json` does not parse cannot be
 * resolved by Node *at all* — the resolver reads that file to interpret the request, so
 * both `@acme/kit/package.json` and `@acme/kit` fail. The probe caught every failure and
 * answered `null`, whose documented meaning is "not installed". The subject was then
 * dropped from the evidence, and a layout with two copies on disk was reported as
 * `no shared dependency is installed twice (1 package(s) observed)`.
 *
 * These cases hold the three answers apart on a real filesystem: a copy, no copy, and a
 * copy that refused. The last one is the state an interrupted install leaves behind, so
 * it is the one that must never read as reassurance.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { assertInstalledCopies, collectCopyEvidence, isUnreadableCopy, nodeCopyProbe } from '../copy-evidence.js';
import { MULTIPLE_COPIES, SharedDependencyCopiesError, diagnoseCopies } from '../diagnose-copies.js';

const root = mkdtempSync(join(tmpdir(), 'it296-'));

/** One more level than the walk is allowed to climb, so the copy is out of its reach. */
const MAX_TESTED_DEPTH = 33;
afterAll(() => rmSync(root, { recursive: true, force: true }));

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function writePackage(dir: string, name: string, version: string): void {
  writeJson(join(dir, 'package.json'), { name, version, main: 'index.js' });
  writeFileSync(join(dir, 'index.js'), 'export const marker = true;\n');
}

/** A copy of a package whose manifest was cut short, the shape a killed install leaves. */
function truncateManifest(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `{ "name": "${name}", `);
  writeFileSync(join(dir, 'index.js'), 'export const marker = true;\n');
}

const WORK = join(root, 'split');
const HOST_DIR = join(WORK, 'host');
const EXT_DIR = join(WORK, 'host', 'ext', 'writer');
const HOST_COPY = join(HOST_DIR, 'node_modules', '@acme', 'kit');
const NESTED_COPY = join(EXT_DIR, 'node_modules', '@acme', 'kit');

function buildSplit(broken: boolean): void {
  writeJson(join(HOST_DIR, 'package.json'), {
    name: '@acme/host',
    version: '1.0.0',
    dependencies: { '@acme/kit': '^1.0.0' },
  });
  writePackage(HOST_COPY, '@acme/kit', '1.0.0');
  writeJson(join(EXT_DIR, 'package.json'), {
    name: '@acme/ext-writer',
    version: '1.0.0',
    dependencies: { '@acme/kit': '^2.0.0' },
  });
  if (broken) {
    truncateManifest(NESTED_COPY, '@acme/kit');
    return;
  }
  writePackage(NESTED_COPY, '@acme/kit', '2.0.0');
}

buildSplit(true);

describe('the probe, asked about a copy that will not answer', () => {
  it('answers with the refusal, not with absence, and names the directory', async () => {
    const answer = await nodeCopyProbe.resolve('@acme/kit', EXT_DIR);

    expect(isUnreadableCopy(answer)).toBe(true);
    // The defect in one assertion: `null` is what the old arm returned here.
    expect(answer).not.toBeNull();
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.path).toBe(NESTED_COPY);
    expect(answer.reason).toContain('ERR_INVALID_PACKAGE_CONFIG');
    expect(answer.reason).toContain(join(NESTED_COPY, 'package.json'));
  });

  it('still answers the readable copy from the directory that has one', async () => {
    const answer = await nodeCopyProbe.resolve('@acme/kit', HOST_DIR);

    expect(isUnreadableCopy(answer)).toBe(false);
    expect(answer).toMatchObject({ path: HOST_COPY, version: '1.0.0' });
  });

  it('keeps null for a package that is not installed', async () => {
    const answer = await nodeCopyProbe.resolve('@acme/absent', HOST_DIR);

    expect(answer).toBeNull();
    expect(isUnreadableCopy(answer)).toBe(false);
  });

  it('classifies the entry-point attempt too, where the manifest parses and its targets do not', async () => {
    // `./package.json` is blocked (absence) while `.` points at a target outside the
    // package — the fallback is entered and Node refuses there. A probe that only
    // classified the first attempt answers `null` for a copy that is installed.
    const app = join(root, 'targets', 'host');
    writeJson(join(app, 'package.json'), { name: '@acme/targets-host', version: '1.0.0' });
    const copy = join(app, 'node_modules', '@acme', 'bad');
    writeJson(join(copy, 'package.json'), {
      name: '@acme/bad',
      version: '1.0.0',
      exports: { './package.json': null, '.': 'index.js' },
    });
    writeFileSync(join(copy, 'index.js'), 'export const marker = true;\n');

    const answer = await nodeCopyProbe.resolve('@acme/bad', app);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.path).toBe(copy);
    expect(answer.reason).toContain('ERR_INVALID_PACKAGE_TARGET');
  });

  it('refuses without inventing a directory when the walk is bounded out of the answer', async () => {
    // The walk is bounded, and a subject deep enough outruns it while Node — which walks to
    // the filesystem root — still reaches the copy. The refusal is the same; the path is
    // `''`, which the message renders as "the directory could not be found" rather than as
    // a guess. This is the state the bound exists for: a loop on a filesystem that reports
    // a parent as itself must not become an infinite walk.
    const base = join(root, 'depth');
    const deep = join(base, ...Array<string>(MAX_TESTED_DEPTH).fill('d'));
    mkdirSync(deep, { recursive: true });
    truncateManifest(join(base, 'node_modules', '@acme', 'kit'), '@acme/kit');

    const answer = await nodeCopyProbe.resolve('@acme/kit', deep);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.path).toBe('');
    expect(answer.reason).toContain('ERR_INVALID_PACKAGE_CONFIG');
  });

  it('keeps the exports fallback for a package that hides its manifest and is healthy', async () => {
    // The same fallback, on the shape it was written for: a copy that answers for its
    // entry point and not for its manifest is a copy, not a refusal.
    const app = join(root, 'hidden', 'host');
    writeJson(join(app, 'package.json'), { name: '@acme/hidden-host', version: '1.0.0' });
    const copy = join(app, 'node_modules', '@acme', 'shy');
    writeJson(join(copy, 'package.json'), {
      name: '@acme/shy',
      version: '3.1.4',
      exports: { '.': './index.js' },
    });
    writeFileSync(join(copy, 'index.js'), 'export const marker = true;\n');

    expect(await nodeCopyProbe.resolve('@acme/shy', app)).toMatchObject({ path: copy, version: '3.1.4' });
  });
});

describe('the evidence and the diagnosis', () => {
  it('keeps one row for the unreadable copy, with the subject that saw it', async () => {
    const evidence = await collectCopyEvidence({
      subjects: [
        { declaredBy: '@acme/host', dir: HOST_DIR },
        { declaredBy: '@acme/ext-writer', dir: EXT_DIR },
      ],
      packages: ['@acme/kit'],
    });

    expect(evidence).toHaveLength(2);
    expect(evidence[0]).toMatchObject({ declaredBy: '@acme/host', version: '1.0.0' });
    const broken = evidence[1]!;
    expect(broken.declaredBy).toBe('@acme/ext-writer');
    expect(broken.path).toBe(NESTED_COPY);
    expect(broken.version).toBe('');
    expect(broken.manifestError).toContain('ERR_INVALID_PACKAGE_CONFIG');
    // The range is the subject's own declaration and survives the copy being unreadable.
    expect(broken.declaredRange).toBe('^2.0.0');
  });

  it('refuses the layout instead of counting the copy nobody read', () => {
    const diagnosis = diagnoseCopies([
      { packageName: '@acme/kit', version: '1.0.0', path: HOST_COPY, declaredBy: 'host', declaredRange: '^1.0.0' },
      {
        packageName: '@acme/kit',
        version: '',
        path: NESTED_COPY,
        declaredBy: 'ext',
        declaredRange: '^2.0.0',
        manifestError: 'ERR_INVALID_PACKAGE_CONFIG: Invalid package config',
      },
    ]);

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.code).toBe(MULTIPLE_COPIES);
    // One copy was counted; the second was not counted at all, which is the point.
    expect(diagnosis.duplicates).toEqual([]);
    expect(diagnosis.unknown).toEqual([
      { packageName: '@acme/kit', path: NESTED_COPY, reason: 'ERR_INVALID_PACKAGE_CONFIG: Invalid package config' },
    ]);
    expect(diagnosis.message).toContain('1 could not be read, so how many are installed is unknown');
    expect(diagnosis.message).toContain(`the copy at ${NESTED_COPY} did not answer for its manifest`);
  });

  it('refuses when the only copy is the unreadable one', () => {
    // `unknown` is not "one copy, nothing to report". A count that could not be taken is
    // not a count of one, and the message says which of the two it is.
    const diagnosis = diagnoseCopies([
      {
        packageName: '@acme/kit',
        version: '',
        path: '',
        declaredBy: 'host',
        declaredRange: '^1.0.0',
        manifestError: 'EACCES: permission denied',
      },
    ]);

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.message).toContain('the directory could not be found');
    expect(diagnosis.message).toContain('EACCES: permission denied');
  });

  it('counts one broken directory once, however many subjects resolved it', () => {
    // Issue #9: a broken copy at the app root is resolved by the working directory *and* by
    // every extension installed under it, so the evidence holds one row per subject for one
    // directory — correctly, because a split is a claim about subjects. `unknown` is a count
    // of copies, and two subjects that resolved the same directory are one copy.
    const diagnosis = diagnoseCopies([
      {
        packageName: '@acme/kit',
        version: '',
        path: '/app/node_modules/@acme/kit',
        declaredBy: 'app',
        declaredRange: '^1.0.0',
        manifestError: 'ERR_INVALID_PACKAGE_CONFIG: Invalid package config',
      },
      {
        packageName: '@acme/kit',
        version: '',
        path: '/app/node_modules/@acme/kit',
        declaredBy: '@acme/ext-plain',
        declaredRange: '^1.0.0',
        manifestError: 'ERR_INVALID_PACKAGE_CONFIG: Invalid package config',
      },
    ]);

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.unknown).toEqual([
      {
        packageName: '@acme/kit',
        path: '/app/node_modules/@acme/kit',
        reason: 'ERR_INVALID_PACKAGE_CONFIG: Invalid package config',
      },
    ]);
    expect(diagnosis.message).toContain('1 could not be read, so how many are installed is unknown');
    // One paragraph, not two: an operator diffing two boots must not see a phantom copy.
    expect(diagnosis.message.split('did not answer for its manifest')).toHaveLength(2);
  });

  it('counts a walk that found nothing once per package, not once per subject', () => {
    // `path: ''` means no directory was located. Two subjects failing to find a copy is one
    // unknown count, because there is no second directory for a reader to go and look at.
    const diagnosis = diagnoseCopies([
      {
        packageName: '@acme/kit',
        version: '',
        path: '',
        declaredBy: 'app',
        declaredRange: '^1.0.0',
        manifestError: 'MODULE_NOT_FOUND',
      },
      {
        packageName: '@acme/kit',
        version: '',
        path: '',
        declaredBy: '@acme/ext-plain',
        declaredRange: '^1.0.0',
        manifestError: 'MODULE_NOT_FOUND',
      },
    ]);

    expect(diagnosis.unknown).toHaveLength(1);
    expect(diagnosis.message).toContain('1 could not be read');
    expect(diagnosis.message.split('the directory could not be found')).toHaveLength(2);
  });

  it('reports both findings for a split that also has a copy nobody can read', () => {
    const diagnosis = diagnoseCopies(
      [
        { packageName: '@acme/kit', version: '1.0.0', path: '/a/kit', declaredBy: 'one', declaredRange: '^1' },
        { packageName: '@acme/kit', version: '2.0.0', path: '/b/kit', declaredBy: 'two', declaredRange: '^2' },
        {
          packageName: '@acme/kit',
          version: '',
          path: '/c/kit',
          declaredBy: 'three',
          declaredRange: '^3',
          manifestError: 'ERR_INVALID_PACKAGE_CONFIG',
        },
      ],
      { '@acme/kit': { singleton: true } },
    );

    expect(diagnosis.duplicates).toHaveLength(1);
    expect(diagnosis.unknown).toHaveLength(1);
    expect(diagnosis.message).toContain('1 shared package(s) are installed more than once; 1 could not be read');
    // The split is still rendered copy by copy, and the unreadable copy is still named.
    expect(diagnosis.message).toContain('/a/kit');
    expect(diagnosis.message).toContain('/c/kit');
    expect(diagnosis.duplicates[0]?.atRisk.join(', ')).toContain('its manifest could not be read');
  });

  it('adds nothing to a healthy layout, which is the control', () => {
    const diagnosis = diagnoseCopies([
      { packageName: '@acme/kit', version: '1.0.0', path: '/a/kit', declaredBy: 'one', declaredRange: '^1' },
      { packageName: '@acme/kit', version: '1.0.0', path: '/a/kit', declaredBy: 'two', declaredRange: '^1' },
    ]);

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.unknown).toEqual([]);
    expect(diagnosis.message).toBe('no shared dependency is installed twice (1 package(s) observed)');
  });

  it('throws from the boot assertion, and the thrown diagnosis carries both facts', async () => {
    const attempt = assertInstalledCopies({
      subjects: [
        { declaredBy: '@acme/host', dir: HOST_DIR },
        { declaredBy: '@acme/ext-writer', dir: EXT_DIR },
      ],
      packages: ['@acme/kit'],
    });

    await expect(attempt).rejects.toBeInstanceOf(SharedDependencyCopiesError);
    await expect(attempt).rejects.toMatchObject({ code: MULTIPLE_COPIES });
    const error = (await attempt.catch((reason: unknown) => reason)) as SharedDependencyCopiesError;
    expect(error.diagnosis.unknown[0]?.path).toBe(NESTED_COPY);
  });

  it('is the same layout one file’s bytes apart from a refused split', async () => {
    // The control the issue measured by hand: repair the manifest and the refusal changes
    // from "could not read" to "installed twice, both named". Nothing else differs.
    writePackage(NESTED_COPY, '@acme/kit', '2.0.0');
    const diagnosis = diagnoseCopies(
      await collectCopyEvidence({
        subjects: [
          { declaredBy: '@acme/host', dir: HOST_DIR },
          { declaredBy: '@acme/ext-writer', dir: EXT_DIR },
        ],
        packages: ['@acme/kit'],
      }),
      // What the copies publish about themselves; the fixture manifests declare nothing,
      // so the risk line is stated here. Without it the split is reported and tolerated,
      // which is the documented behaviour for a package that declares no state.
      { '@acme/kit': { singleton: true } },
    );

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.unknown).toEqual([]);
    expect(diagnosis.duplicates).toHaveLength(1);
    expect(diagnosis.message).toContain(`${HOST_COPY}`);
    expect(diagnosis.message).toContain(`${NESTED_COPY}`);
    expect(diagnosis.message).toContain('at risk: process-unique identity');
  });
});
