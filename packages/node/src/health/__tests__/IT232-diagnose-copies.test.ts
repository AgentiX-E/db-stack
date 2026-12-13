/**
 * IT-232 — the boot-time diagnosis of the layout the installer produced.
 *
 * The framework cannot know how many copies exist; the process can, because each
 * copy has a distinct resolved path. These cases ask the comparison what it says
 * about four layouts — one copy, two copies declared risky, two copies declared
 * inert, and three copies — and about the message an operator reads at boot.
 */

import { describe, expect, it } from 'vitest';

import {
  MULTIPLE_COPIES,
  SharedDependencyCopiesError,
  assertSingleCopies,
  diagnoseCopies,
  type CopyEvidence,
} from '../diagnose-copies.js';

const copy = (
  version: string,
  path: string,
  declaredBy: string,
  declaredRange: string,
  packageName = '@acme/kit',
): CopyEvidence => ({ packageName, version, path, declaredBy, declaredRange });

const split: CopyEvidence[] = [
  copy('2.0.0', '/app/node_modules/@acme/kit', '@acme/ext-writer', '^2.0.0'),
  copy('1.0.0', '/app/node_modules/@acme/ext-writer/node_modules/@acme/kit', '@acme/ext-reader', '^1.0.0'),
];

describe('a layout with nothing to report', () => {
  it('says so, and counts what it looked at', () => {
    expect(diagnoseCopies([])).toEqual({
      ok: true,
      message: 'no shared dependency is installed twice (0 package(s) observed)',
      duplicates: [],
      unknown: [],
    });
  });

  it('is quiet when every package resolved once', () => {
    const diagnosis = diagnoseCopies([
      copy('2.0.0', '/app/node_modules/@acme/kit', '@acme/ext-writer', '^2.0.0'),
      copy('1.0.0', '/app/node_modules/@acme/other', '@acme/ext-reader', '^1.0.0', '@acme/other'),
    ]);

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.duplicates).toEqual([]);
  });
});

describe('a layout with two copies', () => {
  it('fails and names both paths, both declared ranges and the identity at risk', () => {
    const diagnosis = diagnoseCopies(split, { '@acme/kit': { singleton: true } });

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.code).toBe(MULTIPLE_COPIES);
    expect(diagnosis.message).toBe(
      [
        'E_SHARED_DEP_MULTIPLE_COPIES: 1 shared package(s) are installed more than once',
        '  @acme/kit — 2 copies',
        '    @acme/kit 1.0.0  /app/node_modules/@acme/ext-writer/node_modules/@acme/kit',
        '      declared by @acme/ext-reader ^1.0.0',
        '    @acme/kit 2.0.0  /app/node_modules/@acme/kit',
        '      declared by @acme/ext-writer ^2.0.0',
        '    at risk: process-unique identity',
      ].join('\n'),
    );
  });

  it('names the exports whose state would be duplicated', () => {
    const diagnosis = diagnoseCopies(split, {
      '@acme/kit': { moduleScopeState: ['createLogger', 'traceContext'] },
    });

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.message).toContain('at risk: shared state (createLogger, traceContext)');
    expect(diagnosis.duplicates[0]?.atRisk).toEqual(['shared state (createLogger, traceContext)']);
  });

  it('reports both risks, in a stable order, when the package declares both', () => {
    const diagnosis = diagnoseCopies(split, {
      '@acme/kit': { singleton: true, moduleScopeState: ['rows'] },
    });

    expect(diagnosis.duplicates[0]?.atRisk).toEqual(['process-unique identity', 'shared state (rows)']);
  });

  it('reports a split of a package that declares nothing as inert rather than failing it', () => {
    const diagnosis = diagnoseCopies(split);

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.duplicates).toHaveLength(1);
    expect(diagnosis.duplicates[0]?.atRisk).toEqual([]);
    expect(diagnosis.message).toBe(
      'no shared dependency that declares state is installed twice (1 split package(s) declare none)',
    );
  });

  it('fails the same split when the caller asks for every split to fail', () => {
    const diagnosis = diagnoseCopies(split, {}, { failOnAnySplit: true });

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.message).toContain('at risk: nothing — this package declares no module-scope state');
  });

  it('orders its rows by version and then path, whatever order the evidence arrived in', () => {
    const diagnosis = diagnoseCopies([split[1]!, split[0]!]);

    expect(diagnosis.duplicates[0]?.copies.map((entry) => entry.version)).toEqual(['1.0.0', '2.0.0']);
  });

  it('lists every copy of a package installed three times', () => {
    const diagnosis = diagnoseCopies(
      [
        ...split,
        copy('3.0.0', '/app/node_modules/@acme/ext-third/node_modules/@acme/kit', '@acme/ext-third', '^3.0.0'),
      ],
      { '@acme/kit': { singleton: true } },
    );

    expect(diagnosis.duplicates[0]?.copies.map((entry) => entry.version)).toEqual(['1.0.0', '2.0.0', '3.0.0']);
    expect(diagnosis.message).toContain('@acme/kit — 3 copies');
  });

  it('reports each split package once, in package-name order', () => {
    const diagnosis = diagnoseCopies(
      [
        ...split,
        copy('1.0.0', '/app/node_modules/@acme/a', '@acme/ext-one', '^1.0.0', '@acme/a'),
        copy('2.0.0', '/app/node_modules/@acme/ext-two/node_modules/@acme/a', '@acme/ext-two', '^2.0.0', '@acme/a'),
      ],
      { '@acme/kit': { singleton: true }, '@acme/a': { moduleScopeState: ['pool'] } },
    );

    expect(diagnosis.duplicates.map((entry) => entry.packageName)).toEqual(['@acme/a', '@acme/kit']);
    expect(diagnosis.message.startsWith('E_SHARED_DEP_MULTIPLE_COPIES: 2 shared package(s)')).toBe(true);
  });
});

describe('what counts as a second copy', () => {
  it('counts by resolved path, so two declarations of one copy are not a split', () => {
    // The pinned layout: both extensions declare a range, npm installs one copy, and
    // both resolve to it. Two rows, one copy — and reporting it as a split would make
    // the remedy indistinguishable from the disease.
    const diagnosis = diagnoseCopies(
      [
        copy('2.0.0', '/app/node_modules/@acme/kit', '@acme/ext-writer', '^2.0.0'),
        copy('2.0.0', '/app/node_modules/@acme/kit', '@acme/ext-reader', '^1.0.0'),
      ],
      { '@acme/kit': { singleton: true } },
    );

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.duplicates).toEqual([]);
  });

  it('lists every declaration of a copy that more than one dependency resolved to', () => {
    const diagnosis = diagnoseCopies(
      [...split, copy('2.0.0', '/app/node_modules/@acme/kit', '@acme/ext-third', '^2.0.0')],
      { '@acme/kit': { singleton: true } },
    );

    expect(diagnosis.duplicates[0]?.copies[1]?.declarations).toEqual([
      { declaredBy: '@acme/ext-third', declaredRange: '^2.0.0' },
      { declaredBy: '@acme/ext-writer', declaredRange: '^2.0.0' },
    ]);
    expect(diagnosis.message).toContain('declared by @acme/ext-reader ^1.0.0');
    expect(diagnosis.message).toContain('declared by @acme/ext-third ^2.0.0');
  });
});

describe('failing the boot', () => {
  it('throws with the code an operator greps for and the report attached', () => {
    let caught: unknown;
    try {
      assertSingleCopies(split, { '@acme/kit': { singleton: true } });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SharedDependencyCopiesError);
    expect((caught as SharedDependencyCopiesError).code).toBe(MULTIPLE_COPIES);
    expect((caught as Error).message).toContain('/app/node_modules/@acme/kit');
    expect((caught as SharedDependencyCopiesError).diagnosis.duplicates).toHaveLength(1);
  });

  it('returns the diagnosis when there is nothing to fail', () => {
    const diagnosis = assertSingleCopies([copy('2.0.0', '/app/node_modules/@acme/kit', '@acme/ext-writer', '^2.0.0')], {
      '@acme/kit': { singleton: true },
    });

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.duplicates).toEqual([]);
  });
});
