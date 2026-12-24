/**
 * IT-327 — the copy probe's non-coded refusals and the unreadable evidence row.
 *
 * The node mutation run on 6ab9d6e left 14 survivors and two NoCoverage mutants in
 * `health/copy-evidence.ts`. Reading them one at a time split them into three groups:
 *
 *   - the unreadable row's discriminant (`unreadable: true`), which no case asserted by
 *     value, and the root-walk refusal for a subpath whose broken package has no matching
 *     manifest directory;
 *   - errors without a string `code`: a thrown value with no code and a thrown `null` both
 *     have to become the same `Error: ...` reason instead of escaping the refusal arm;
 *   - `readCopyDeclarations` was never given evidence that already carries `manifestError`,
 *     so its skip-and-name branch had no case standing on it.
 *
 * The remaining survivors are equivalences: two fallbacks reached by the second resolver
 * attempt with the same answer, the key strings that cannot collide across kinds, the
 * loop guards whose bound returns the same answer, and a `fileURLToPath`-style duplication
 * removed in IT-326's neighbour. They are recorded rather than suppressed.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  collectCopyEvidence,
  isUnreadableCopy,
  nodeCopyProbe,
  readCopyDeclarations,
  versionOf,
} from '../copy-evidence.js';

const root = mkdtempSync(join(tmpdir(), 'IT327-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const writeJson = (path: string, value: unknown): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

describe('IT-327 · a refusal is the third answer, and it is named', () => {
  it('IT-327.1 marks the answer unreadable and refuses without inventing a directory at the root walk', async () => {
    const app = join(root, 'subpath-app');
    writeJson(join(app, 'package.json'), { name: '@acme/app', version: '1.0.0' });
    const broken = join(app, 'node_modules', '@acme', 'broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'package.json'), '{ "name": "@acme/broken", ');

    // The subpath has no directory `node_modules/@acme/broken/sub`, so the locator walks to
    // the filesystem root and returns the empty path instead of guessing a parent.
    const answer = await nodeCopyProbe.resolve('@acme/broken/sub', app);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.unreadable).toBe(true);
    expect(answer.path).toBe('');
    expect(answer.reason).toContain('ERR_INVALID_PACKAGE_CONFIG');
  });

  it('IT-327.2 turns a thrown value with no string code into the Error fallback reason', async () => {
    const throwing = {
      split: () => ['x', 'y'],
      toString() {
        throw new Error('not a coded resolver error');
      },
    } as unknown as string;
    const app = join(root, 'non-coded');
    mkdirSync(app, { recursive: true });

    const answer = await nodeCopyProbe.resolve(throwing, app);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.reason).toBe('Error: not a coded resolver error');
  });

  it('IT-327.3 turns a thrown null into the same Error fallback without escaping the refusal', async () => {
    // A variable rather than a literal: the lint rule is right that `throw null` is a
    // mistake in product code, and this case exists precisely because a thrown value does
    // not have to be an Error — the classifier has to name it instead of escaping.
    const notAnError: unknown = null;
    const throwing = {
      split: () => ['x', 'y'],
      toString() {
        throw notAnError;
      },
    } as unknown as string;
    const app = join(root, 'null-throw');
    mkdirSync(app, { recursive: true });

    const answer = await nodeCopyProbe.resolve(throwing, app);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.reason).toBe('Error: null');
  });
});

describe('IT-327 · declarations skip the copy that could not be read', () => {
  it('IT-327.4 names the package unknown without reading a manifest that would declare something', async () => {
    const dir = join(root, 'declarations', 'readable-but-unread');
    writeJson(join(dir, 'package.json'), {
      name: '@acme/unread',
      version: '1.0.0',
      novadb: { singleton: true, moduleScopeState: ['pool'] },
    });

    const result = await readCopyDeclarations([
      {
        packageName: '@acme/unread',
        version: '',
        path: dir,
        declaredBy: '@acme/host',
        declaredRange: '^1.0.0',
        manifestError: 'ERR_INVALID_PACKAGE_CONFIG: broken',
      },
    ]);

    expect(result.declarations).toEqual({});
    expect(result.unknown).toEqual(['@acme/unread']);
  });
});

describe('IT-327 · the locator walks up, but only inside its bound', () => {
  it('IT-327.5 finds a broken copy several levels above the subject, not only at its parent', async () => {
    const app = join(root, 'ancestor-app');
    writeJson(join(app, 'package.json'), { name: '@acme/ancestor-app', version: '1.0.0' });
    const broken = join(app, 'node_modules', '@acme', 'up');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'package.json'), '{ "name": "@acme/up", ');
    const subject = join(app, 'one', 'two', 'three');
    mkdirSync(subject, { recursive: true });

    const answer = await nodeCopyProbe.resolve('@acme/up', subject);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.path).toBe(broken);
  });

  it('IT-327.6 stops the locator at the thirty-second directory, not the thirty-third', async () => {
    const base = join(root, 'bound-app');
    writeJson(join(base, 'package.json'), { name: '@acme/bound-app', version: '1.0.0' });
    const broken = join(base, 'node_modules', '@acme', 'far');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'package.json'), '{ "name": "@acme/far", ');
    let subject = base;
    for (let level = 1; level <= 32; level += 1) subject = join(subject, `level-${String(level)}`);
    mkdirSync(subject, { recursive: true });

    const answer = await nodeCopyProbe.resolve('@acme/far', subject);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    // The manifest is 33 directories above the subject once the subject's own level is
    // counted; `depth <= MAX_MANIFEST_DEPTH` would walk one directory too many and name it.
    expect(answer.path).toBe('');
  });

  it('IT-327.7 does not call a same-named subdirectory a manifest when its package.json is absent', async () => {
    const app = join(root, 'subdir-app');
    writeJson(join(app, 'package.json'), { name: '@acme/subdir-app', version: '1.0.0' });
    const broken = join(app, 'node_modules', '@acme', 'broken');
    mkdirSync(join(broken, 'sub'), { recursive: true });
    writeFileSync(join(broken, 'package.json'), '{ "name": "@acme/broken", ');

    const answer = await nodeCopyProbe.resolve('@acme/broken/sub', app);

    expect(isUnreadableCopy(answer)).toBe(true);
    if (!isUnreadableCopy(answer)) throw new Error('unreachable');
    expect(answer.path).toBe('');
  });
});

describe('IT-327 · evidence rows keep the kind in their identity', () => {
  it('keeps a readable and an unreadable answer for one path as two rows', async () => {
    const sharedPath = join(root, 'shared-copy');
    const probe = {
      async resolve(_packageName: string, dir: string) {
        if (dir === 'present-subject') return { path: sharedPath, version: '1.0.0' };
        return { unreadable: true as const, path: sharedPath, reason: 'ERR_INVALID_PACKAGE_CONFIG: broken' };
      },
      async declaredRange() {
        return '^1.0.0';
      },
    };

    const evidence = await collectCopyEvidence({
      subjects: [
        { declaredBy: '@acme/host', dir: 'present-subject' },
        { declaredBy: '@acme/host', dir: 'unreadable-subject' },
      ],
      packages: ['@acme/copy'],
      probe,
    });

    expect(evidence).toHaveLength(2);
    expect(evidence.filter((row) => row.path === sharedPath)).toHaveLength(2);
    expect(evidence.filter((row) => row.manifestError === undefined)).toHaveLength(1);
    expect(evidence.filter((row) => row.manifestError !== undefined)).toHaveLength(1);
  });
});

describe('IT-327 · a manifest version is a string or it is absent', () => {
  it('IT-327.17 reads only a string version and treats a missing manifest as none', () => {
    expect(versionOf({ version: '2.4.1' })).toBe('2.4.1');
    expect(versionOf({ version: 241 })).toBe('');
    expect(versionOf({ version: null })).toBe('');
    expect(versionOf({})).toBe('');
    expect(versionOf(null)).toBe('');
  });
});
