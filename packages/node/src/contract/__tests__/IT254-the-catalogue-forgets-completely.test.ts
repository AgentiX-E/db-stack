/**
 * IT-254 — the catalogue and the trace, judged where the mutation gate found nothing watching.
 *
 * `IT252` defined what these two tables mean. This suite is what the mutation report
 * asked for: when `catalog.ts` and `trace.ts` joined the target, eight and one of their
 * edits survived — every one of them in a place the earlier suite reached but never
 * checked. `clear()` emptied the tables a reader asks about and left the rest, so a
 * cleared catalogue still claimed to know a contract it had forgotten; a second agreeing
 * declaration was asserted by name and not by source, so dropping the source left the
 * count intact; and `implement()`'s upsert was only ever exercised on the row it
 * replaced, never on the row beside it — which is the row a wrong index erases.
 *
 * The cases below are written as sentences about what a reader gets, not as calls to
 * the methods that were mutated: "a cleared catalogue has forgotten everything" is a
 * claim about the deployment, and it is the claim the eight survivors were silently
 * contradicting.
 */

import { describe, expect, it } from 'vitest';

import type { ContractDecl, Decision } from '@agentix-e/db-specs';

import { ContractCatalog } from '../catalog.js';
import { DecisionTrace } from '../trace.js';

function declaration(overrides: Partial<ContractDecl> = {}): ContractDecl {
  return {
    contractId: 'db-node.host' as ContractDecl['contractId'],
    contractVersion: '2.0.0',
    compatibilityLevel: 'exact',
    scope: 'process',
    ownedBy: '@agentix-e/db-node',
    ...overrides,
  };
}

const HERE = { packageName: '@agentix-e/db-node', manifestPath: '/repo/packages/node/package.json' };
const ELSEWHERE = { packageName: '@acme/extension', manifestPath: '/repo/packages/ext/package.json' };

function decision(overrides: Partial<Decision> = {}): Decision {
  return {
    decisionId: '0123456789abcdef',
    catalog: 'db-node.host',
    contractId: 'db-node.host' as Decision['contractId'],
    contractEpoch: 7,
    candidates: [],
    selected: null,
    reason: 'E_NO_IMPLEMENTATION',
    degraded: false,
    ...overrides,
  };
}

describe('a second agreeing declaration is a source a reader can name', () => {
  it('keeps both manifests, not only both package names', () => {
    // Two packages that agree are one contract, and the page that lists them is how an
    // operator finds out *which* manifests the agreement came from. Dropping the source
    // while keeping the name leaves a row that names a package and cannot say where it
    // was seen — the one form of this record that cannot be acted on.
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);
    catalog.declare(declaration(), ELSEWHERE);

    const [entry] = catalog.list();

    expect(entry?.declaredBy).toEqual(['@agentix-e/db-node', '@acme/extension']);
    expect(entry?.sources).toEqual([HERE, ELSEWHERE]);
  });

  it('names both sides of a conflict, with the level and scope it refused', () => {
    // The sentence is the finding: it has to say what each side claimed, because the
    // repair is to delete one of them and the names are all the operator has.
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);

    expect(catalog.declare(declaration({ contractVersion: '3.0.0', scope: 'shared' }), ELSEWHERE)).toBe('conflict');
    expect(catalog.contractWarnings()).toEqual([
      {
        code: 'E_CONTRACT_DECLARATION_CONFLICT',
        subject: 'db-node.host',
        detail:
          '@acme/extension declares db-node.host as 3.0.0 (exact, shared), while @agentix-e/db-node ' +
          'declared it as 2.0.0 — one id cannot be two contracts',
      },
    ]);
  });
});

describe('a conflict names every package that already agreed', () => {
  it('lists the declarers in the order they were recorded, separated by a comma', () => {
    // The sentence has to survive being read with two declarers, which is what a split
    // install produces: one id, two manifests that agree, and a third that does not. A
    // join that lost its separator prints `@agentix-e/db-node@acme/extension`, and a
    // reader would have to guess where one package name ends.
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);
    catalog.declare(declaration(), ELSEWHERE);

    expect(
      catalog.declare(declaration({ contractVersion: '3.0.0' }), {
        packageName: '@acme/third',
        manifestPath: '/repo/packages/third/package.json',
      }),
    ).toBe('conflict');
    expect(catalog.contractWarnings()[0]?.detail).toContain(
      'while @agentix-e/db-node, @acme/extension declared it as 2.0.0',
    );
  });
});

describe('an implementation is upserted beside its neighbours, not over them', () => {
  it('replaces the row with the same token and id, and leaves the other row where it was', () => {
    // The index a wrong upsert picks is `0`, and `0` is the row the first implementation
    // occupies — which is why a suite that implemented one row and re-implemented it
    // never saw the mistake. Two rows, replace the second, and the first must still be
    // first: a page that reorders itself on every registration is a page whose diff
    // says nothing.
    const catalog = new ContractCatalog();
    catalog.implement('db-node.host', {
      token: 'health.probe',
      implId: 'alpha',
      contractVersion: '2.0.0',
      engineType: 'sqlvec',
      effectivePriority: 90,
      prioritySource: 'host-policy',
      selected: false,
    });
    catalog.implement('db-node.host', {
      token: 'health.probe',
      implId: 'zulu',
      contractVersion: '2.0.0',
      engineType: 'sqlvec',
      effectivePriority: 100,
      prioritySource: 'host-policy',
      selected: true,
    });

    catalog.implement('db-node.host', {
      token: 'health.probe',
      implId: 'zulu',
      contractVersion: '2.1.0',
      engineType: 'sqlvec',
      effectivePriority: 100,
      prioritySource: 'host-policy',
      selected: true,
    });

    const [entry] = catalog.list();

    expect(entry?.implementations.map((row) => `${row.implId}@${row.contractVersion}`)).toEqual([
      'alpha@2.0.0',
      'zulu@2.1.0',
    ]);
  });

  it('appends a second id under the same contract rather than treating it as a repeat', () => {
    const catalog = new ContractCatalog();
    const row = {
      token: 'health.probe',
      implId: 'alpha',
      contractVersion: '2.0.0',
      engineType: 'sqlvec' as const,
      effectivePriority: 90,
      prioritySource: 'host-policy',
      selected: false,
    };
    catalog.implement('db-node.host', row);
    catalog.implement('db-node.host', { ...row, implId: 'bravo' });

    expect(catalog.list()[0]?.implementations.map((each) => each.implId)).toEqual(['alpha', 'bravo']);
  });
});

describe('a cleared catalogue has forgotten everything it held', () => {
  it('answers null for a contract it knew, and empty for the tables beside it', () => {
    // `clear()` is used by a host that re-boots its module graph in place, and the four
    // maps it empties are four separate lines. The earlier suite asked `size`, which is
    // computed from one of them — so a clear that emptied the order and left the
    // declarations answered "0 contracts" and then described a contract it had just
    // announced it had forgotten.
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);
    catalog.declare(declaration({ contractVersion: '3.0.0' }), ELSEWHERE);
    catalog.implement('db-node.host', {
      token: 'health.probe',
      implId: 'alpha',
      contractVersion: '2.0.0',
      engineType: 'sqlvec',
      effectivePriority: 90,
      prioritySource: 'host-policy',
      selected: false,
    });
    catalog.recordExtension({
      extensionId: '@acme/ext',
      version: '1.0.0',
      contractId: 'db-node.host',
      contractVersion: '2.0.0',
      verdict: 'accepted',
      reason: null,
    });

    catalog.clear();

    expect(catalog.size).toEqual({ contracts: 0, extensions: 0, warnings: 0 });
    expect(catalog.list()).toEqual([]);
    expect(catalog.describe('db-node.host')).toBeNull();
    expect(catalog.loadedExtensions()).toEqual([]);
    expect(catalog.contractWarnings()).toEqual([]);
  });

  it('has forgotten the implementations, not only the declarations', () => {
    // The four maps `clear()` empties are four separate lines, and a page that lost its
    // declarations while keeping its implementations answers `describe` with a contract
    // it says it does not know — or, worse, keeps a row from the process that ended.
    const catalog = new ContractCatalog();
    catalog.implement('db-node.host', {
      token: 'health.probe',
      implId: 'old',
      contractVersion: '1.0.0',
      engineType: 'sqlvec',
      effectivePriority: 10,
      prioritySource: 'host-policy',
      selected: true,
    });
    catalog.clear();

    catalog.implement('db-node.host', {
      token: 'health.probe',
      implId: 'new',
      contractVersion: '2.0.0',
      engineType: 'sqlvec',
      effectivePriority: 20,
      prioritySource: 'host-policy',
      selected: true,
    });

    expect(catalog.describe('db-node.host')?.implementations.map((row) => row.implId)).toEqual(['new']);
  });

  it('accepts the next declaration as a first one, with no memory of the version it refused', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);
    catalog.clear();

    expect(catalog.declare(declaration({ contractVersion: '3.0.0' }), ELSEWHERE)).toBe('declared');
    expect(catalog.list()[0]?.sources).toEqual([ELSEWHERE]);
    expect(catalog.list()[0]?.declaredBy).toEqual(['@acme/extension']);
    // The ordinal restarts with the table, so a page printed after a re-boot does not
    // claim to be the fourth contract a process that now holds one ever saw.
    expect(catalog.list()[0]?.ordinal).toBe(1);
  });
});

describe('the trace refuses a capacity that cannot hold a decision', () => {
  it('names the rule it is refusing, for zero and for a fraction', () => {
    // The message is the only thing a caller has: `RangeError` says the argument was
    // wrong, and the sentence says which rule it broke. Without it an operator reads a
    // stack trace for a number they typed.
    expect(() => new DecisionTrace(0)).toThrow(
      new RangeError('a decision trace keeps a positive whole number of decisions'),
    );
    expect(() => new DecisionTrace(1.5)).toThrow(RangeError);
    expect(() => new DecisionTrace(-3)).toThrow(RangeError);
  });
});
