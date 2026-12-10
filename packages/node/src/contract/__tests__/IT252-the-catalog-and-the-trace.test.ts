/**
 * IT-252 — the catalog and the trace behind `/control/contracts` and `/control/decisions`.
 *
 * Two tables an operator reads during an incident, and neither may invent a number.
 * The catalog holds what a deployment *declared* and what it *registered*; the trace
 * holds the last N decisions it made. Both are written by paths that already exist —
 * the manifest reader, the registry — so this suite is what defines the shape they are
 * written in, and what a reader can rely on when the page says it.
 *
 * The cases worth reading twice are the ones about disagreement: a second declaration
 * of one id at another version is a `conflict` with a warning and not an exception, and
 * an implementation claiming a contract nobody declared is a row with null declaration
 * fields rather than a row that is dropped. A table that hides either is a table that
 * reports agreement a deployment does not have.
 */

import { describe, expect, it } from 'vitest';

import type { ContractDecl, Decision } from '@agentix-e/db-specs';

import { ContractCatalog } from '../catalog.js';
import { DEFAULT_TRACE_CAPACITY, DecisionTrace, MAX_TRACE_PAGE } from '../trace.js';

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

describe('the catalog records what was declared', () => {
  it('starts with one row and one declaring package', () => {
    const catalog = new ContractCatalog();

    expect(catalog.declare(declaration(), HERE)).toBe('declared');
    expect(catalog.list()).toEqual([
      {
        contractId: 'db-node.host',
        contractVersion: '2.0.0',
        compatibilityLevel: 'exact',
        scope: 'process',
        ownedBy: '@agentix-e/db-node',
        declaredBy: ['@agentix-e/db-node'],
        sources: [HERE],
        ordinal: 1,
        implementations: [],
      },
    ]);
  });

  it('treats a second agreeing declaration as a source, not as a second contract', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);

    const outcome = catalog.declare(declaration(), {
      packageName: '@agentix-e/db-extension',
      manifestPath: '/repo/packages/extension/package.json',
    });

    expect(outcome).toBe('already-declared');
    expect(catalog.list()).toHaveLength(1);
    expect(catalog.list()[0]?.declaredBy).toEqual(['@agentix-e/db-node', '@agentix-e/db-extension']);
  });

  it('does not duplicate a package that declares twice', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);
    catalog.declare(declaration(), HERE);

    expect(catalog.list()[0]?.declaredBy).toEqual(['@agentix-e/db-node']);
    expect(catalog.list()[0]?.sources).toEqual([HERE]);
  });

  it('calls a second version of one id a conflict and keeps the first', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);

    const outcome = catalog.declare(declaration({ contractVersion: '3.0.0' }), {
      packageName: '@agentix-e/db-extension',
      manifestPath: null,
    });

    expect(outcome).toBe('conflict');
    expect(catalog.list()[0]?.contractVersion).toBe('2.0.0');
    expect(catalog.contractWarnings()).toEqual([
      {
        code: 'E_CONTRACT_DECLARATION_CONFLICT',
        subject: 'db-node.host',
        detail:
          '@agentix-e/db-extension declares db-node.host as 3.0.0 (exact, process), while ' +
          '@agentix-e/db-node declared it as 2.0.0 — one id cannot be two contracts',
      },
    ]);
  });

  it('treats an owner that differs alone as the same contract', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);

    // `ownedBy` is metadata about who is making the claim, not part of what is claimed:
    // two packages agreeing on id, version, level and scope are serving one agreement.
    expect(catalog.declare(declaration({ ownedBy: '@agentix-e/someone-else' }), HERE)).toBe('already-declared');
    expect(catalog.contractWarnings()).toEqual([]);
  });

  it('counts a capability list as description rather than identity', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration({ requiredCapabilities: ['stream.read'] }), HERE);

    expect(catalog.declare(declaration({ requiredCapabilities: ['stream.read', 'stream.write'] }), HERE)).toBe(
      'already-declared',
    );
  });
});

describe('the catalog records what was implemented', () => {
  it('lists an implementation whose contract nobody declared, with nulls where a declaration would be', () => {
    const catalog = new ContractCatalog();
    catalog.implement('db-node.host', {
      token: 'health.probe',
      implId: 'health.sqlvec',
      contractVersion: '2.0.0',
      engineType: 'sqlvec',
      effectivePriority: 5,
      prioritySource: 'host-policy',
      selected: true,
    });

    expect(catalog.describe('db-node.host')).toEqual({
      contractId: 'db-node.host',
      contractVersion: null,
      compatibilityLevel: null,
      scope: null,
      ownedBy: null,
      declaredBy: [],
      sources: [],
      ordinal: 1,
      implementations: [
        {
          token: 'health.probe',
          implId: 'health.sqlvec',
          contractVersion: '2.0.0',
          engineType: 'sqlvec',
          effectivePriority: 5,
          prioritySource: 'host-policy',
          selected: true,
        },
      ],
    });
  });

  it('replaces a row rather than appending one on every publication', () => {
    const catalog = new ContractCatalog();
    const record = {
      token: 'health.probe',
      implId: 'health.sqlvec',
      contractVersion: '2.0.0',
      engineType: 'sqlvec',
      effectivePriority: 5,
      prioritySource: 'host-policy',
      selected: false,
    };

    catalog.implement('db-node.host', record);
    catalog.implement('db-node.host', { ...record, selected: true });

    expect(catalog.describe('db-node.host')?.implementations).toEqual([{ ...record, selected: true }]);
  });

  it('keeps two tokens under one contract as two rows', () => {
    const catalog = new ContractCatalog();
    const base = {
      implId: 'one',
      contractVersion: '2.0.0',
      engineType: null,
      effectivePriority: 0,
      prioritySource: 'host-policy',
      selected: true,
    };

    catalog.implement('db-node.host', { ...base, token: 'health.probe' });
    catalog.implement('db-node.host', { ...base, token: 'health.readiness' });

    expect(catalog.describe('db-node.host')?.implementations).toHaveLength(2);
  });

  it('answers null for an id neither a declaration nor an implementation names', () => {
    expect(new ContractCatalog().describe('nobody.serves')).toBeNull();
  });
});

describe('the catalog records extension verdicts', () => {
  const accepted = {
    extensionId: 'vector-search',
    version: '1.4.0',
    contractId: 'db-node.host',
    contractVersion: '2.0.0',
    verdict: 'accepted' as const,
    reason: null,
  };

  it('keeps one row per extension', () => {
    const catalog = new ContractCatalog();
    catalog.recordExtension(accepted);

    expect(catalog.loadedExtensions()).toEqual([accepted]);
  });

  it('lets a later verdict replace an earlier one, because an extension has one state', () => {
    const catalog = new ContractCatalog();
    catalog.recordExtension(accepted);
    catalog.recordExtension({ ...accepted, verdict: 'refused', reason: 'E_EXTENSION_CONTRACT_MISMATCH' });

    expect(catalog.loadedExtensions()).toEqual([
      { ...accepted, verdict: 'refused', reason: 'E_EXTENSION_CONTRACT_MISMATCH' },
    ]);
  });

  it('counts contracts, extensions and warnings separately', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);
    catalog.recordExtension(accepted);
    catalog.declare(declaration({ contractVersion: '9.9.9' }), { packageName: 'x', manifestPath: null });

    expect(catalog.size).toEqual({ contracts: 1, extensions: 1, warnings: 1 });
  });
});

describe('the catalog is ordered and resettable', () => {
  it('keeps first-seen order across declarations and implementations', () => {
    const catalog = new ContractCatalog();
    catalog.implement('zeta.contract', {
      token: 'a.b',
      implId: 'a',
      contractVersion: '1.0.0',
      engineType: null,
      effectivePriority: 0,
      prioritySource: 'host-policy',
      selected: true,
    });
    catalog.declare(declaration(), HERE);

    expect(catalog.list().map((entry) => entry.contractId)).toEqual(['zeta.contract', 'db-node.host']);
    expect(catalog.list().map((entry) => entry.ordinal)).toEqual([1, 2]);
  });

  it('starts the ordinals again after a clear', () => {
    const catalog = new ContractCatalog();
    catalog.declare(declaration(), HERE);
    catalog.clear();
    catalog.declare(declaration(), HERE);

    expect(catalog.list()[0]?.ordinal).toBe(1);
    expect(catalog.size).toEqual({ contracts: 1, extensions: 0, warnings: 0 });
  });
});

describe('the trace keeps the last decisions and says what it dropped', () => {
  it('numbers entries from one and keeps them in order', () => {
    const trace = new DecisionTrace();
    trace.record('a.b', decision({ decisionId: 'aaa' }));
    trace.record('a.c', decision({ decisionId: 'bbb' }));

    expect(trace.size).toBe(2);
    expect(trace.lastOrdinal).toBe(2);
    expect(trace.recent().map((entry) => entry.decision.decisionId)).toEqual(['bbb', 'aaa']);
    expect(trace.recent()[0]?.token).toBe('a.c');
  });

  it('answers the newest page first', () => {
    const trace = new DecisionTrace();
    for (const id of ['a', 'b', 'c']) trace.record('t', decision({ decisionId: id }));

    expect(trace.recent(2).map((entry) => entry.decision.decisionId)).toEqual(['c', 'b']);
  });

  it('pages forward from a cursor, oldest first', () => {
    const trace = new DecisionTrace();
    for (const id of ['a', 'b', 'c']) trace.record('t', decision({ decisionId: id }));

    expect(trace.since(1).map((entry) => entry.decision.decisionId)).toEqual(['b', 'c']);
    expect(trace.since(3)).toEqual([]);
  });

  it('finds one decision by its id, and answers null for one it never saw', () => {
    const trace = new DecisionTrace();
    trace.record('t', decision({ decisionId: 'known' }));

    expect(trace.get('known')?.decision.decisionId).toBe('known');
    expect(trace.get('unknown')).toBeNull();
  });

  it('drops the oldest entry at capacity and counts it', () => {
    const trace = new DecisionTrace(2);
    trace.record('t', decision({ decisionId: 'a' }));
    trace.record('t', decision({ decisionId: 'b' }));
    trace.record('t', decision({ decisionId: 'c' }));

    expect(trace.size).toBe(2);
    expect(trace.dropped).toBe(1);
    expect(trace.get('a')).toBeNull();
    expect(trace.get('c')?.ordinal).toBe(3);
  });

  it('refuses a capacity that is not a positive whole number', () => {
    expect(() => new DecisionTrace(0)).toThrow(RangeError);
    expect(() => new DecisionTrace(-1)).toThrow(RangeError);
    expect(() => new DecisionTrace(1.5)).toThrow(RangeError);
  });

  it('clamps a page to the maximum and to at least one', () => {
    const trace = new DecisionTrace();
    for (let index = 0; index < 5; index += 1) trace.record('t', decision({ decisionId: `d${String(index)}` }));

    expect(trace.recent(0)).toHaveLength(1);
    expect(trace.recent(MAX_TRACE_PAGE).length).toBe(5);
    expect(trace.since(0, 1)).toHaveLength(1);
  });

  it('states its own default capacity, so a test reads it rather than restates it', () => {
    expect(new DecisionTrace().limit).toBe(DEFAULT_TRACE_CAPACITY);
  });
});
