/**
 * IT-255 — the copy walk, judged by the answers the mutation gate found unwatched.
 *
 * `IT235` proved the diagnosis works on a real install tree. When `copy-evidence.ts`
 * joined the mutation target, fourteen edits survived it, and they were not noise: the
 * walk's depth bound could be widened or reversed without a test noticing, a copy whose
 * manifest is unparseable was never resolved, and the merge that turns several copies'
 * declarations into one risk was only ever fed manifests that declared everything the
 * happy path expected. Each case below is one of those edits turned into a sentence
 * about a deployment.
 *
 * Two survivors are **equivalent** and are recorded as such rather than killed:
 * `parent === current` only shortens a walk the depth bound already terminates, and the
 * per-copy read cache only avoids a second read that produces the same row. Both are
 * named in the iteration report; neither is blessed with a test that pretends to see a
 * difference.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { CopyEvidence } from '../diagnose-copies.js';
import { nodeCopyProbe, readCopyDeclarations } from '../copy-evidence.js';

const root = mkdtempSync(join(tmpdir(), 'it255-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

describe('the walk up to a manifest has a bound a deployment can rely on', () => {
  /** A directory `depth` levels below `base`, with no manifest of its own. */
  function descend(base: string, depth: number): string {
    let current = base;
    for (let level = 1; level <= depth; level += 1) {
      current = join(current, `level-${String(level)}`);
    }
    mkdirSync(current, { recursive: true });
    return current;
  }

  it('finds the manifest one level inside the bound', async () => {
    const base = join(root, 'within');
    writeJson(join(base, 'package.json'), { name: '@acme/within', version: '1.0.0', dependencies: { kit: '^1' } });

    expect(await nodeCopyProbe.declaredRange('kit', descend(base, 31))).toBe('^1');
  });

  it('stops at the bound instead of walking to the manifest that sits beyond it', () => {
    // The number is 32, and this manifest is the thirty-third directory up. A bound that
    // is written `<=` reads one directory too many; a bound whose increment is reversed
    // never fires at all and reaches the manifest from any depth — which answers a
    // question the caller asked about the tree it is *in*, with the declaration of a
    // package several levels above the package that owns it.
    const base = join(root, 'beyond');
    writeJson(join(base, 'package.json'), { name: '@acme/beyond', version: '1.0.0', dependencies: { kit: '^1' } });

    return expect(nodeCopyProbe.declaredRange('kit', descend(base, 32))).resolves.toBe('');
  });
});

describe('a copy is reported by where its manifest is, not by where its entry is', () => {
  it('answers with the package directory even when the entry lives below it', async () => {
    // `main` pointing into `lib/` and a manifest inside `lib/` that repeats the name is a
    // real layout (a build step that copies the manifest down). Resolving the entry first
    // and walking up finds the inner manifest and reports the package at `lib/`, which is
    // not where the installer put it and not the version the registry published.
    const base = join(root, 'layered');
    const copy = join(base, 'node_modules', '@acme', 'layered');
    writeJson(join(copy, 'package.json'), { name: '@acme/layered', version: '1.0.0', main: 'lib/entry.js' });
    writeFileSync(join(copy, 'index.js'), 'export const marker = true;\n');
    mkdirSync(join(copy, 'lib'), { recursive: true });
    writeJson(join(copy, 'lib', 'package.json'), { name: '@acme/layered', version: '9.9.9', main: 'entry.js' });
    writeFileSync(join(copy, 'lib', 'entry.js'), 'export const marker = true;\n');

    const found = await nodeCopyProbe.resolve('@acme/layered', base);

    expect(found?.path).toBe(copy);
    expect(found?.version).toBe('1.0.0');
  });

  it('reports the version the copy declares even when its manifest names another package', async () => {
    // A copy installed under one name and renamed by a patch script still has a manifest
    // at `<dir>/package.json`, and that manifest is the only thing that knows the version.
    // Answering `''` here — which is what a walk that insisted on a matching name would
    // do — reports a version nobody published, on a copy that is installed and serving.
    const base = join(root, 'renamed');
    const copy = join(base, 'node_modules', '@acme', 'renamed');
    mkdirSync(copy, { recursive: true });
    writeJson(join(copy, 'package.json'), { name: '@acme/typo', version: '9.9.9', main: 'index.js' });
    writeFileSync(join(copy, 'index.js'), 'export const marker = true;\n');

    const found = await nodeCopyProbe.resolve('@acme/renamed', base);

    expect(found?.path).toBe(copy);
    expect(found?.version).toBe('9.9.9');
  });
});

describe('the declarations merge is the union of what the copies say', () => {
  /** A copy directory whose manifest declares `novadb` as given. */
  function copyOf(name: string, novadb: unknown): string {
    const dir = join(root, 'declarations', name);
    writeJson(join(dir, 'package.json'), { name, version: '1.0.0', novadb });
    return dir;
  }

  function evidence(path: string, packageName: string): CopyEvidence {
    return { packageName, version: '1.0.0', path, declaredBy: '@acme/host', declaredRange: '^1.0.0' };
  }

  it('does not invent `singleton` for a package that only declares module-scope state', async () => {
    // `singleton` is the claim that makes a split a refusal; a merge that defaults it to
    // true turns every package that declares anything into a package that cannot be
    // installed twice, which is the opposite of what the manifest said.
    const path = copyOf('@acme/state-only', { moduleScopeState: ['createPool', 'registry'] });

    const read = await readCopyDeclarations([evidence(path, '@acme/state-only')]);

    expect(read.declarations).toEqual({ '@acme/state-only': { moduleScopeState: ['createPool', 'registry'] } });
  });

  it('does not invent an empty state list for a package that only declares `singleton`', async () => {
    const path = copyOf('@acme/singleton-only', { singleton: true });

    const read = await readCopyDeclarations([evidence(path, '@acme/singleton-only')]);

    expect(read.declarations).toEqual({ '@acme/singleton-only': { singleton: true } });
  });

  it('treats a `novadb` block that declares neither field as no declaration at all', async () => {
    // A block written by a tool that did not know the schema — `{ "novadb": { "note": "…" } }`
    // — is not a package that declares no state: it is a package whose block says nothing
    // this runtime understands, and the difference is what stops a typo from becoming a
    // row that claims the package was considered and found safe.
    const path = copyOf('@acme/typo', { notes: 'added by hand' });

    const read = await readCopyDeclarations([evidence(path, '@acme/typo')]);

    expect(read.declarations).toEqual({});
  });

  it('treats a `novadb` block that is null as nothing to read, not as a crash', async () => {
    // `null` is an object to `typeof`, and a block written as `"novadb": null` is what a
    // generator that had nothing to say produces. Reading a field off it is the one answer
    // that turns a deployment's configuration mistake into a boot failure.
    const path = copyOf('@acme/null-block', null);

    const read = await readCopyDeclarations([evidence(path, '@acme/null-block')]);

    expect(read.declarations).toEqual({});
  });

  it('merges two copies into the union of their claims', async () => {
    // The risk is the union: one copy saying `singleton` is enough for the package to need
    // one copy, whichever copy the host happens to resolve first.
    const first = copyOf('@acme/split', { moduleScopeState: ['createPool'] });
    const second = copyOf('@acme/split-second', { singleton: true, moduleScopeState: ['registry'] });

    const read = await readCopyDeclarations([evidence(first, '@acme/split'), evidence(second, '@acme/split')]);

    expect(read.declarations).toEqual({
      '@acme/split': { singleton: true, moduleScopeState: ['createPool', 'registry'] },
    });
  });

  it('lists the packages nothing could be read for, in name order', async () => {
    // `unknown` is the other half of the honesty: a copy whose manifest cannot be read is
    // not a copy that declares nothing. The order is the one a reader diffs — a set
    // iterated in insertion order makes two boots of one deployment print different pages.
    const zulu = join(root, 'declarations', 'zulu-unreadable');
    const alpha = join(root, 'declarations', 'alpha-unreadable');
    for (const dir of [zulu, alpha]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), '{');
    }

    const read = await readCopyDeclarations([evidence(zulu, '@acme/zulu'), evidence(alpha, '@acme/alpha')]);

    expect(read.unknown).toEqual(['@acme/alpha', '@acme/zulu']);
    expect(dirname(join(alpha, 'package.json'))).toBe(alpha);
  });
});
