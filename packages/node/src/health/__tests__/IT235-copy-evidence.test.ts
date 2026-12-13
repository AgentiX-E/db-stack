/**
 * IT-235 — the diagnosis, run against a real install tree.
 *
 * `diagnoseCopies` was correct and never called, because nothing produced the
 * evidence it takes. Answering "which copy does this dependency see" means resolving
 * from the depending directory with Node's own algorithm; answering "with which range
 * did it ask" means reading the manifest above that directory. Both are mechanical,
 * and both were the caller's job.
 *
 * The fixture below is a real `node_modules` tree on a real filesystem: one copy
 * hoisted at the root, one nested under the extension that could not use it. No
 * module is executed; the resolver reads the disk, which is the same thing it does in
 * production.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  assertInstalledCopies,
  collectCopyEvidence,
  diagnoseInstalledCopies,
  nodeCopyProbe,
} from '../copy-evidence.js';
import type { ICopyProbe } from '../copy-evidence.js';
import { SharedDependencyCopiesError, diagnoseCopies } from '../diagnose-copies.js';

const root = mkdtempSync(join(tmpdir(), 'it235-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** A package directory: its manifest, and an entry point to resolve. */
function writePackage(dir: string, name: string, version: string, options: { hideManifest?: boolean } = {}): void {
  const manifest: Record<string, unknown> = { name, version, main: 'index.js' };
  if (options.hideManifest === true) manifest['exports'] = { '.': './index.js' };
  writeJson(join(dir, 'package.json'), manifest);
  writeFileSync(join(dir, 'index.js'), 'export const marker = true;\n');
}

const WORK = join(root, 'split');
const HOST_DIR = join(WORK, 'host');
const EXT_DIR = join(WORK, 'host', 'ext', 'writer');
const PINNED_HOST = join(root, 'pinned', 'host');
const PINNED_EXT = join(root, 'pinned', 'host', 'ext', 'reader');

function buildSplit(): void {
  writeJson(join(HOST_DIR, 'package.json'), {
    name: '@acme/host',
    version: '1.0.0',
    dependencies: { '@acme/kit': '^1.0.0' },
  });
  writePackage(join(HOST_DIR, 'node_modules', '@acme', 'kit'), '@acme/kit', '1.0.0');
  writeJson(join(EXT_DIR, 'package.json'), {
    name: '@acme/ext-writer',
    version: '1.0.0',
    dependencies: { '@acme/kit': '^2.0.0' },
  });
  writePackage(join(EXT_DIR, 'node_modules', '@acme', 'kit'), '@acme/kit', '2.0.0');
}

function buildPinned(): void {
  writeJson(join(PINNED_HOST, 'package.json'), {
    name: '@acme/host',
    version: '1.0.0',
    dependencies: { '@acme/kit': '2.0.0' },
    overrides: { '@acme/kit': '2.0.0' },
  });
  writePackage(join(PINNED_HOST, 'node_modules', '@acme', 'kit'), '@acme/kit', '2.0.0');
  writeJson(join(PINNED_EXT, 'package.json'), {
    name: '@acme/ext-reader',
    version: '1.0.0',
    dependencies: { '@acme/kit': '^1.0.0' },
  });
  mkdirSync(PINNED_EXT, { recursive: true });
}

buildSplit();
buildPinned();

describe("Node's resolver as a probe", () => {
  it('finds the hoisted copy from the host and the nested one from the extension', async () => {
    const fromHost = await nodeCopyProbe.resolve('@acme/kit', HOST_DIR);
    const fromExt = await nodeCopyProbe.resolve('@acme/kit', EXT_DIR);

    // Matched as objects rather than read field by field: a refusal carries no version, so
    // the assertion has to be about the whole answer — which is also what keeps `null` from
    // passing quietly.
    expect(fromHost).toMatchObject({ version: '1.0.0', path: join(HOST_DIR, 'node_modules', '@acme', 'kit') });
    expect(fromExt).toMatchObject({ version: '2.0.0', path: join(EXT_DIR, 'node_modules', '@acme', 'kit') });
  });

  it('resolves from a relative directory, like every caller that uses a cwd', async () => {
    expect(await nodeCopyProbe.resolve('@acme/absent', '.')).toBeNull();
  });

  it('answers null for a package that is not installed, rather than throwing', async () => {
    expect(await nodeCopyProbe.resolve('@acme/absent', HOST_DIR)).toBeNull();
  });

  it('finds a package that refuses to answer for its own manifest', async () => {
    const hidden = join(root, 'hidden', 'host');
    writeJson(join(hidden, 'package.json'), { name: '@acme/hidden-host', version: '1.0.0' });
    writePackage(join(hidden, 'node_modules', '@acme', 'shy'), '@acme/shy', '3.1.4', { hideManifest: true });

    const copy = await nodeCopyProbe.resolve('@acme/shy', hidden);

    expect(copy).toMatchObject({ version: '3.1.4', path: join(hidden, 'node_modules', '@acme', 'shy') });
  });

  it('walks past a manifest whose name is not the package it is looking for', async () => {
    // A copy whose manifest was renamed by a patch script is still installed under
    // its directory name; the walk must not accept the first manifest it meets.
    const renamed = join(root, 'renamed', 'host');
    writeJson(join(renamed, 'package.json'), { name: '@acme/renamed-host', version: '1.0.0' });
    const copyDir = join(renamed, 'node_modules', '@acme', 'renamed');
    writeJson(join(copyDir, 'package.json'), { name: '@acme/typo', version: '4.0.0', exports: { '.': './index.js' } });
    writeFileSync(join(copyDir, 'index.js'), 'export const marker = true;\n');

    const copy = await nodeCopyProbe.resolve('@acme/renamed', renamed);

    expect(copy).toMatchObject({ path: dirname(join(copyDir, 'index.js')), version: '' });
  });

  it('reports an empty version for a copy whose manifest declares none', async () => {
    const unversioned = join(root, 'unversioned', 'host');
    writeJson(join(unversioned, 'package.json'), { name: '@acme/unversioned-host', version: '1.0.0' });
    const copyDir = join(unversioned, 'node_modules', '@acme', 'floating');
    writeJson(join(copyDir, 'package.json'), { name: '@acme/floating', main: 'index.js' });
    writeFileSync(join(copyDir, 'index.js'), 'export const marker = true;\n');

    expect(await nodeCopyProbe.resolve('@acme/floating', unversioned)).toMatchObject({ version: '' });
  });

  it('stops after a bounded walk up a tree that has no manifest at all', async () => {
    const deepest = join(root, 'deep', ...Array<string>(33).fill('d'));
    mkdirSync(deepest, { recursive: true });

    expect(await nodeCopyProbe.declaredRange('@acme/kit', deepest)).toBe('');
  });

  it('reads a range declared as a peer dependency', async () => {
    const peer = join(root, 'peer', 'host');
    writeJson(join(peer, 'package.json'), {
      name: '@acme/peer-host',
      version: '1.0.0',
      peerDependencies: { '@acme/kit': '>=1 <3' },
    });

    expect(await nodeCopyProbe.declaredRange('@acme/kit', peer)).toBe('>=1 <3');
  });

  it('reads a range declared as an optional dependency', async () => {
    const optional = join(root, 'optional', 'host');
    writeJson(join(optional, 'package.json'), {
      name: '@acme/optional-host',
      version: '1.0.0',
      optionalDependencies: { '@acme/kit': '2.x' },
    });

    expect(await nodeCopyProbe.declaredRange('@acme/kit', optional)).toBe('2.x');
  });

  it('resolves a relative directory against the working directory', async () => {
    expect(await nodeCopyProbe.declaredRange('@agentix-e/db-node', '.')).toBe('');
  });

  it('ignores a dependency entry that is not a range string', async () => {
    const malformed = join(root, 'malformed', 'host');
    writeJson(join(malformed, 'package.json'), {
      name: '@acme/malformed-host',
      version: '1.0.0',
      dependencies: { '@acme/kit': 42 },
    });

    expect(await nodeCopyProbe.declaredRange('@acme/kit', malformed)).toBe('');
  });

  it('reads the range from the nearest manifest above the directory it is given', async () => {
    expect(await nodeCopyProbe.declaredRange('@acme/kit', EXT_DIR)).toBe('^2.0.0');
    expect(await nodeCopyProbe.declaredRange('@acme/kit', join(EXT_DIR, 'dist', 'deep'))).toBe('^2.0.0');
  });

  it('reports no range when the nearest manifest does not declare the package', async () => {
    expect(await nodeCopyProbe.declaredRange('@acme/shy', HOST_DIR)).toBe('');
  });

  it('reports no range when there is no manifest above the directory at all', async () => {
    expect(await nodeCopyProbe.declaredRange('@acme/kit', join(tmpdir(), 'nowhere-at-all'))).toBe('');
  });

  it('stops walking at the filesystem root instead of looping', async () => {
    // The walk has to terminate on the one directory whose parent is itself. A
    // package resolved from `/` has no manifest above it, and that is an answer.
    expect(await nodeCopyProbe.declaredRange('@acme/kit', '/')).toBe('');
  });
});

describe('collecting the evidence', () => {
  it('keeps one row per subject and package, in the order the subjects were given', async () => {
    const evidence = await collectCopyEvidence({
      subjects: [
        { declaredBy: '@acme/host', dir: HOST_DIR },
        { declaredBy: '@acme/ext-writer', dir: EXT_DIR },
      ],
      packages: ['@acme/kit', '@acme/absent'],
    });

    expect(evidence.map((row) => `${row.declaredBy}:${row.packageName}@${row.version}`)).toEqual([
      '@acme/host:@acme/kit@1.0.0',
      '@acme/ext-writer:@acme/kit@2.0.0',
    ]);
    expect(evidence.map((row) => row.declaredRange)).toEqual(['^1.0.0', '^2.0.0']);
  });

  it('does not repeat a row for two subjects that resolve the same copy', async () => {
    const evidence = await collectCopyEvidence({
      subjects: [
        { declaredBy: '@acme/host', dir: PINNED_HOST },
        { declaredBy: '@acme/ext-reader', dir: PINNED_EXT },
      ],
      packages: ['@acme/kit'],
    });

    expect(evidence).toHaveLength(2);
    expect(new Set(evidence.map((row) => row.path)).size).toBe(1);
  });

  it('collapses a package named twice in one request instead of reporting it twice', async () => {
    const evidence = await collectCopyEvidence({
      subjects: [{ declaredBy: '@acme/host', dir: HOST_DIR }],
      packages: ['@acme/kit', '@acme/kit'],
    });

    expect(evidence).toHaveLength(1);
  });

  it('asks the port it was given, in subject-major order', async () => {
    const asked: string[] = [];
    const probe: ICopyProbe = {
      async resolve(packageName, dir) {
        asked.push(`resolve:${packageName}:${dir}`);
        return dir === 'a' && packageName === 'kit' ? { path: '/a/copy', version: '1.0.0' } : null;
      },
      async declaredRange() {
        asked.push('range');
        return '^1.0.0';
      },
    };

    const evidence = await collectCopyEvidence({
      subjects: [
        { declaredBy: 'one', dir: 'a' },
        { declaredBy: 'two', dir: 'b' },
      ],
      packages: ['kit', 'other'],
      probe,
    });

    expect(asked).toEqual(['resolve:kit:a', 'range', 'resolve:other:a', 'resolve:kit:b', 'resolve:other:b']);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.declaredBy).toBe('one');
  });
});

describe('the diagnosis, from a real tree', () => {
  const subjects = [
    { declaredBy: '@acme/host', dir: HOST_DIR },
    { declaredBy: '@acme/ext-writer', dir: EXT_DIR },
  ];

  it('reports the split, both paths and both ranges, and the risk the declaration names', async () => {
    const diagnosis = await diagnoseInstalledCopies({
      subjects,
      packages: ['@acme/kit'],
      declarations: { '@acme/kit': { singleton: true, moduleScopeState: ['createPool'] } },
    });

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
    expect(diagnosis.message).toContain(join(EXT_DIR, 'node_modules', '@acme', 'kit'));
    expect(diagnosis.message).toContain('declared by @acme/ext-writer ^2.0.0');
    expect(diagnosis.message).toContain('at risk: process-unique identity');
    expect(diagnosis.duplicates).toHaveLength(1);
  });

  it('reports a split without failing when the package declares no state', async () => {
    const diagnosis = await diagnoseInstalledCopies({ subjects, packages: ['@acme/kit'] });

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.duplicates).toHaveLength(1);
    expect(diagnosis.message).toContain('declare none');
  });

  it('fails any split when the host asks it to', async () => {
    const diagnosis = await diagnoseInstalledCopies({ subjects, packages: ['@acme/kit'], failOnAnySplit: true });

    expect(diagnosis.ok).toBe(false);
  });

  it('does not report the pinned layout as a split', async () => {
    const diagnosis = await diagnoseInstalledCopies({
      subjects: [
        { declaredBy: '@acme/host', dir: PINNED_HOST },
        { declaredBy: '@acme/ext-reader', dir: PINNED_EXT },
      ],
      packages: ['@acme/kit'],
      declarations: { '@acme/kit': { singleton: true } },
    });

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.duplicates).toEqual([]);
  });

  it('throws the named error, with the whole diagnosis, when the host asserts', async () => {
    const attempt = assertInstalledCopies({
      subjects,
      packages: ['@acme/kit'],
      declarations: { '@acme/kit': { singleton: true } },
    });

    await expect(attempt).rejects.toBeInstanceOf(SharedDependencyCopiesError);
    await expect(attempt).rejects.toMatchObject({ code: 'E_SHARED_DEP_MULTIPLE_COPIES' });
    const error = (await attempt.catch((reason: unknown) => reason)) as SharedDependencyCopiesError;
    expect(error.diagnosis.duplicates).toHaveLength(1);
  });

  it('orders two copies of one version by path, so two boots diff cleanly', () => {
    const diagnosis = diagnoseCopies([
      { packageName: 'kit', version: '2.0.0', path: '/z/kit', declaredBy: 'z', declaredRange: '2.0.0' },
      { packageName: 'kit', version: '2.0.0', path: '/a/kit', declaredBy: 'a', declaredRange: '2.0.0' },
      { packageName: 'kit', version: '1.0.0', path: '/m/kit', declaredBy: 'm', declaredRange: '1.0.0' },
    ]);

    expect(diagnosis.duplicates[0]?.copies.map((copy) => copy.path)).toEqual(['/m/kit', '/a/kit', '/z/kit']);
  });

  it('asserts a clean layout with no declarations at all', async () => {
    const diagnosis = await assertInstalledCopies({
      subjects: [{ declaredBy: '@acme/host', dir: PINNED_HOST }],
      packages: ['@acme/kit'],
    });

    expect(diagnosis.ok).toBe(true);
  });

  it('says a dependency declared no range rather than printing an empty column', () => {
    const diagnosis = diagnoseCopies(
      [
        { packageName: 'kit', version: '1.0.0', path: '/a', declaredBy: 'one', declaredRange: '' },
        { packageName: 'kit', version: '2.0.0', path: '/b', declaredBy: 'two', declaredRange: '^2.0.0' },
      ],
      { kit: { singleton: true } },
    );

    expect(diagnosis.message).toContain('declared by one (no range declared)');
    expect(diagnosis.message).toContain('declared by two ^2.0.0');
  });
});
