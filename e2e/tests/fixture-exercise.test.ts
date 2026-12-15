/**
 * IT-335 — the fixture module is measured from a process that imports it untransformed.
 *
 * The suites import `extension-fixtures.mjs` through Vitest, which rewrites ESM before Node
 * runs it: V8's byte offsets belong to a text five times the size of the file on disk and
 * `coverage.ts` refuses the record rather than attribute it to the wrong nodes. The gate's
 * `UNMEASURED` entry said the debt would be paid "once a suite spawns it instead of
 * importing it". This suite does exactly that: a separate OS process imports the module
 * directly, exercises every export, and its V8 dump addresses the real file.
 *
 * The probe is not a test. The assertions below are what makes its output evidence:
 * real `npm install` layouts, the two-copy and pinned shapes, declaration ranges derived
 * from installed manifests, and the two `under` placements.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { makeTempDir, removeTempDir } from '../harness/support';

const PROBE = join(import.meta.dirname, '..', 'harness', 'fixture-exercise.mjs');

let root = '';
afterAll(() => {
  if (root !== '') removeTempDir(root);
});

interface Copy {
  readonly packageName: string;
  readonly version: string;
  readonly path: string;
}

interface Declaration extends Copy {
  readonly declaredBy: string;
  readonly declaredRange: string;
}

interface ProbeResult {
  readonly guardFixtures: number;
  readonly contract: {
    readonly contractId: string;
    readonly contractVersion: string;
    readonly compatibilityLevel: string;
    readonly contractEpoch: number;
    readonly priorityCeiling: number;
  };
  readonly splitCopies: readonly Copy[];
  readonly pinnedCopies: readonly Copy[];
  readonly writerCopies: readonly Copy[];
  readonly emptyCopies: readonly Copy[];
  readonly splitDeclarations: readonly Declaration[];
  readonly storeDeclarations: readonly Declaration[];
  readonly noModulesDeclarations: readonly Declaration[];
  readonly coreUnder: string;
  readonly extensionUnder: string;
  readonly tarEntries: string;
  readonly storeTar: string;
}

describe('IT-335 — the fixture module measured from a spawned process', () => {
  it('refuses a run without a root directory and names what is missing', () => {
    const run = spawnSync(process.execPath, [PROBE], { encoding: 'utf8' });

    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('[fixtures-exercise] root directory missing');
  });

  it('exercises every export on real installs and reports what each returned', () => {
    root = makeTempDir('fixture-exercise');
    const run = spawnSync(process.execPath, [PROBE, root], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout) as ProbeResult;

    expect(result.guardFixtures).toBe(8);
    expect(result.contract).toEqual({
      contractId: 'db-node.host',
      contractVersion: '1.0.0',
      compatibilityLevel: 'exact',
      contractEpoch: 1,
      priorityCeiling: 100,
    });

    // Two copies of the shared package in the split layout, the pinned layout collapsed
    // onto one, and a named package walk that selects only the writer.
    expect(result.splitCopies.map((copy) => copy.version).sort()).toEqual(['1.0.0', '2.0.0']);
    expect(result.splitCopies.every((copy) => copy.packageName === '@acme/kit')).toBe(true);
    expect(result.splitCopies.every((copy) => copy.path.startsWith(join(root, 'app-split')))).toBe(true);
    expect(result.pinnedCopies).toHaveLength(1);
    expect(result.pinnedCopies[0]!.version).toBe('2.0.0');
    expect(result.writerCopies).toEqual([
      {
        packageName: '@acme/ext-writer',
        version: '1.0.0',
        path: join(root, 'app-split', 'node_modules', '@acme', 'ext-writer'),
      },
    ]);
    expect(result.emptyCopies).toEqual([]);

    // Declaration evidence resolves each extension against the copy its own `require` sees,
    // and turns the file tarball dependency back into the range the author wrote.
    const declared = (rows: readonly Declaration[]) =>
      rows
        .map((row) => ({ declaredBy: row.declaredBy, declaredRange: row.declaredRange, version: row.version }))
        .sort((a, b) => a.declaredBy.localeCompare(b.declaredBy));
    expect(declared(result.splitDeclarations)).toEqual([
      { declaredBy: '@acme/ext-reader', declaredRange: '^1.0.0', version: '1.0.0' },
      { declaredBy: '@acme/ext-writer', declaredRange: '^2.0.0', version: '2.0.0' },
    ]);
    expect(declared(result.storeDeclarations)).toEqual([
      { declaredBy: '@acme/ext-writer', declaredRange: '^2.0.0', version: '2.0.0' },
    ]);
    expect(result.noModulesDeclarations).toEqual([]);

    // Both `under` placements put a second installation inside the named extension's tree.
    expect(result.coreUnder).toBe(
      join(root, 'app-core', 'node_modules', '@acme', 'ext-copy', 'node_modules', '@agentix-e', 'db-node'),
    );
    expect(result.extensionUnder).toBe(
      join(root, 'app-extension', 'node_modules', '@acme', 'ext-copy', 'node_modules', '@agentix-e', 'db-extension'),
    );
    expect(existsSync(join(result.coreUnder, 'package.json'))).toBe(true);
    expect(existsSync(join(result.extensionUnder, 'package.json'))).toBe(true);
    expect(existsSync(result.tarEntries)).toBe(true);
    expect(existsSync(result.storeTar)).toBe(true);
  }, 180_000);
});
