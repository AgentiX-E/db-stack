/**
 * IT-249 — one owner for the question "which implementation serves this name".
 *
 * The cases are grouped by the question they answer rather than by the function they
 * call, because the defect this module removes was never a wrong function: it was a
 * question with no owner, answered by `entries[0]` in whichever process asked first.
 *
 * Three groups:
 *
 *   - **the clamp** — a self-reported priority is a claim, and the ceiling is the
 *     only number nobody can raise by declaring it;
 *   - **the keys** — six levels, total, and a tie that is refused rather than
 *     resolved by registration order;
 *   - **the id** — deterministic by construction, not by care: the fingerprint is
 *     built field by field, so a caller passing `at` cannot reach the hash.
 *
 * @module @agentix-e/db-node/contract/__tests__/IT249-one-owner-for-the-decision
 */

import { describe, expect, it } from 'vitest';

import type { ContractId, DecisionCandidate, DecisionFingerprint } from '../index.js';
import {
  FAIL_CLOSED,
  adjudicate,
  canonicalJson,
  compareImplIds,
  decisionIdFor,
  duplicateImplIds,
  effectivePriority,
  foreignContractEpochs,
} from '../index.js';

const CONTRACT = 'novadb.relational.wire@1.0.0' as ContractId;
const EPOCH = 7;

/**
 * A candidate whose ordinary fields are uninteresting.
 *
 * The defaults are equal on every key on purpose: a case that wants a tie gets one
 * without having to say so three times, and a case that wants a winner changes exactly
 * the key it is about.
 */
function candidate(implId: string, priority: number, overrides: Partial<DecisionCandidate> = {}): DecisionCandidate {
  return {
    implId,
    effectivePriority: priority,
    prioritySource: 'host-policy',
    configEpoch: 1,
    globalEpoch: 1,
    contractVersion: '1.0.0',
    contractEpoch: EPOCH,
    ...overrides,
  };
}

function input(candidates: readonly DecisionCandidate[], overrides: { allowTieBreakById?: boolean } = {}) {
  return { catalog: 'pg', contractId: CONTRACT, contractEpoch: EPOCH, candidates, ...overrides };
}

describe('effectivePriority — the ceiling is the only number nobody can declare', () => {
  it('admits a declared priority the ceiling already covers', () => {
    expect(effectivePriority({ declared: 40, ceiling: 100 })).toEqual({ value: 40, source: 'host-policy' });
  });

  it('clamps a declared 999 to the ceiling and says it did', () => {
    expect(effectivePriority({ declared: 999, ceiling: 100 })).toEqual({ value: 100, source: 'declared-clamped' });
  });

  it('lets configuration win over the declaration', () => {
    expect(effectivePriority({ declared: 40, ceiling: 100, preferred: 80 })).toEqual({
      value: 80,
      source: 'config',
    });
  });

  it('clamps configuration with the same ceiling, so no source is unbounded', () => {
    expect(effectivePriority({ declared: 40, ceiling: 100, preferred: 5_000 })).toEqual({
      value: 100,
      source: 'config',
    });
  });

  it('treats a negative preference as zero rather than as a ranking below everything', () => {
    expect(effectivePriority({ declared: 40, ceiling: 100, preferred: -10 })).toEqual({ value: 0, source: 'config' });
  });

  it('treats a negative declaration as zero', () => {
    expect(effectivePriority({ declared: -3, ceiling: 100 })).toEqual({ value: 0, source: 'host-policy' });
  });

  it('refuses to propagate NaN into a ranking', () => {
    expect(effectivePriority({ declared: Number.NaN, ceiling: 100 })).toEqual({ value: 0, source: 'host-policy' });
  });

  it('truncates a fractional priority instead of rounding it up', () => {
    expect(effectivePriority({ declared: 7.9, ceiling: 100 })).toEqual({ value: 7, source: 'host-policy' });
  });

  it('treats a ceiling of zero as a ceiling, not as an absence of one', () => {
    expect(effectivePriority({ declared: 40, ceiling: 0 })).toEqual({ value: 0, source: 'declared-clamped' });
  });

  it('admits a declaration that exactly equals the ceiling as declared, not as clamped', () => {
    // `>` and `>=` differ here and nowhere else, and the difference is what an operator
    // reads: "clamped" says two documents disagree, which is not true at equality.
    expect(effectivePriority({ declared: 100, ceiling: 100 })).toEqual({ value: 100, source: 'host-policy' });
  });
});

describe('adjudicate — a tie is refused, never resolved by registration order', () => {
  it('refuses to choose when nothing is registered', () => {
    const decision = adjudicate(input([]));
    expect(decision.selected).toBeNull();
    expect(decision.reason).toBe('E_NO_IMPLEMENTATION');
  });

  it('names a lone candidate a lone candidate, not a winner on priority', () => {
    const decision = adjudicate(input([candidate('only', 10)]));
    expect(decision.selected).toBe('only');
    expect(decision.reason).toBe('only-candidate');
  });

  it('decides on priority when priority differs', () => {
    const decision = adjudicate(input([candidate('small', 10), candidate('large', 90)]));
    expect(decision.selected).toBe('large');
    expect(decision.reason).toBe('effectivePriority');
  });

  it('decides on configEpoch when priority is equal', () => {
    const decision = adjudicate(input([candidate('older', 50), candidate('newer', 50, { configEpoch: 2 })]));
    expect(decision.selected).toBe('newer');
    expect(decision.reason).toBe('configEpoch');
  });

  it('decides on globalEpoch when priority and configEpoch are equal', () => {
    const decision = adjudicate(input([candidate('older', 50), candidate('newer', 50, { globalEpoch: 3 })]));
    expect(decision.selected).toBe('newer');
    expect(decision.reason).toBe('globalEpoch');
  });

  it('breaks the remaining tie by id only when the caller opted in', () => {
    const tied = [candidate('zeta', 50), candidate('alpha', 50)];
    expect(adjudicate(input(tied)).selected).toBeNull();
    expect(adjudicate(input(tied, { allowTieBreakById: true })).selected).toBe('alpha');
  });

  it('reports implId as the reason when the id decided, so the trace says what happened', () => {
    const decision = adjudicate(input([candidate('zeta', 50), candidate('alpha', 50)], { allowTieBreakById: true }));
    expect(decision.reason).toBe('implId');
  });

  it('refuses the whole set when one candidate is at another contract epoch', () => {
    const decision = adjudicate(
      input([candidate('stale', 999, { contractEpoch: EPOCH - 1 }), candidate('current', 1)]),
    );
    expect(decision.selected).toBeNull();
    expect(decision.reason).toBe('E_CONTRACT_MISMATCH');
  });

  it('keeps the candidates in the mismatch decision, because the reason needs evidence', () => {
    const decision = adjudicate(input([candidate('stale', 5, { contractEpoch: EPOCH + 1 })]));
    expect(decision.candidates.map((entry) => entry.implId)).toEqual(['stale']);
  });

  it('marks the decision degraded when the winner was admitted below what it declared', () => {
    const decision = adjudicate(input([candidate('loud', 100, { prioritySource: 'declared-clamped' })]));
    expect(decision.degraded).toBe(true);
  });

  it('does not mark a decision degraded when every priority was admitted as declared', () => {
    expect(adjudicate(input([candidate('quiet', 10)])).degraded).toBe(false);
  });

  it('marks a decision degraded when only one of several candidates was clamped', () => {
    // `some` rather than `every`: one provider that lost priority is enough for the
    // deployment to be running at something other than what it declared.
    const decision = adjudicate(
      input([candidate('quiet', 10), candidate('loud', 100, { prioritySource: 'declared-clamped' })]),
    );
    expect(decision.degraded).toBe(true);
  });

  it('sorts the trace the same way regardless of the order candidates arrive in', () => {
    const forwards = adjudicate(input([candidate('a', 10), candidate('b', 10), candidate('c', 10)], {}));
    const backwards = adjudicate(input([candidate('c', 10), candidate('b', 10), candidate('a', 10)], {}));
    expect(forwards.candidates.map((entry) => entry.implId)).toEqual(['a', 'b', 'c']);
    expect(backwards.candidates).toEqual(forwards.candidates);
  });

  it('breaks a tie among more than two candidates into one refusal, not one pair at a time', () => {
    const decision = adjudicate(input([candidate('a', 10), candidate('b', 10), candidate('c', 10)]));
    expect(decision.selected).toBeNull();
    expect(decision.reason).toBe('E_TIE_BROKEN');
  });

  it('leaves two candidates already in id order where they are', () => {
    // Ascending input is the case the comparator sees as `left > right`, and a trace
    // that only ever sorted descending input would never prove it orders both ways.
    const decision = adjudicate(input([candidate('alpha', 10), candidate('beta', 10)]));
    expect(decision.candidates.map((entry) => entry.implId)).toEqual(['alpha', 'beta']);
  });

  it('orders three candidates by id when every ranking key is equal', () => {
    // A comparator that only ever returned -1 or 0 would leave the first arrangement it
    // was given, so the trace would depend on discovery order again.
    const decision = adjudicate(input([candidate('delta', 10), candidate('beta', 10), candidate('alpha', 10)]));
    expect(decision.candidates.map((entry) => entry.implId)).toEqual(['alpha', 'beta', 'delta']);
  });

  it('keeps two candidates with the same id and refuses them by that name', () => {
    // A duplicate id is a configuration mistake, and the adjudicator's job is to refuse
    // it, not to deduplicate it: dropping one would hide the mistake and pick the other.
    // The refusal is its own reason rather than a tie, because the two defects need two
    // different repairs: a tie needs a ranking, a shared id needs a name.
    const decision = adjudicate(input([candidate('dup', 10), candidate('dup', 10)]));
    expect(decision.candidates).toHaveLength(2);
    expect(decision.reason).toBe('E_DUPLICATE_IMPL_ID');
    expect(duplicateImplIds(decision.candidates)).toEqual(['dup']);
  });
});

describe('the keys are ranked in the order they are named', () => {
  // The id is the last resort of the *trace*, not of the decision. Every case below has
  // an id order that runs opposite to the key being tested, because the suites that
  // existed first happened to name their winners `zulu` and their losers `alpha` — so a
  // comparator that had stopped ranking by priority altogether still selected the name
  // it was expected to select. These three are the arrangements where the key and the
  // name disagree, and the decision has to follow the key.
  it('picks the higher priority even when its id sorts last', () => {
    expect(adjudicate(input([candidate('alpha', 10), candidate('zeta', 90)])).selected).toBe('zeta');
  });

  it('picks the higher configEpoch even when its id sorts last', () => {
    const decision = adjudicate(input([candidate('alpha', 50), candidate('zeta', 50, { configEpoch: 2 })]));
    expect(decision.selected).toBe('zeta');
    expect(decision.reason).toBe('configEpoch');
  });

  it('picks the higher globalEpoch even when its id sorts last', () => {
    const decision = adjudicate(input([candidate('alpha', 50), candidate('zeta', 50, { globalEpoch: 2 })]));
    expect(decision.selected).toBe('zeta');
    expect(decision.reason).toBe('globalEpoch');
  });
});

describe('a duplicate name is refused only when the name was what decided', () => {
  // `duplicated` is computed over the tied group. A row that lost on a number is not
  // evidence about the winner's name: the decision can still name its winner, so the
  // refusal would be about a row that did not compete. Each case ties two distinct names
  // at the top and puts a third row — carrying the winner's name — one key below it.
  it('ignores a row that lost on priority', () => {
    const decision = adjudicate(input([candidate('x', 50), candidate('y', 50), candidate('x', 10)]));
    expect(decision.reason).toBe('E_TIE_BROKEN');
  });

  it('ignores a row that lost on configEpoch', () => {
    const decision = adjudicate(
      input([
        candidate('x', 50, { configEpoch: 2 }),
        candidate('y', 50, { configEpoch: 2 }),
        candidate('x', 50, { configEpoch: 1 }),
      ]),
    );
    expect(decision.reason).toBe('E_TIE_BROKEN');
  });

  it('ignores a row that lost on globalEpoch', () => {
    const decision = adjudicate(
      input([
        candidate('x', 50, { globalEpoch: 2 }),
        candidate('y', 50, { globalEpoch: 2 }),
        candidate('x', 50, { globalEpoch: 1 }),
      ]),
    );
    expect(decision.reason).toBe('E_TIE_BROKEN');
  });
});

describe('duplicateImplIds — a name is reported once, however many rows carry it', () => {
  it('reports a name shared by three rows once', () => {
    // The list is what the refusal prints. A set with three rows under one name is one
    // diagnosis, not the same diagnosis twice, and a message that repeated it would read
    // as three separate mistakes.
    const three = [candidate('dup', 10), candidate('dup', 10), candidate('dup', 10)];
    expect(duplicateImplIds(three)).toEqual(['dup']);
  });

  it('reports every shared name in first-seen order', () => {
    const rows = [candidate('b', 10), candidate('a', 10), candidate('b', 10), candidate('a', 10)];
    expect(duplicateImplIds(rows)).toEqual(['b', 'a']);
  });

  it('reports nothing when every row carries its own name', () => {
    expect(duplicateImplIds([candidate('a', 10), candidate('b', 10)])).toEqual([]);
  });
});

describe('foreignContractEpochs — the epochs the host is not on, named once each', () => {
  it('drops the host epoch, repeats nothing, and keeps first-seen order', () => {
    // Repeating the host's own epoch in a refusal would suggest the host is part of the
    // problem; repeating a foreign one twice would make two candidates look like three.
    const rows = [
      candidate('a', 10, { contractEpoch: 8 }),
      candidate('b', 10),
      candidate('c', 10, { contractEpoch: 8 }),
      candidate('d', 10, { contractEpoch: 9 }),
    ];
    expect(foreignContractEpochs(rows, EPOCH)).toEqual([8, 9]);
  });

  it('reports nothing when every candidate shares the host epoch', () => {
    expect(foreignContractEpochs([candidate('a', 10), candidate('b', 10)], EPOCH)).toEqual([]);
  });
});

describe('compareImplIds — the order a trace is printed in, and the one a consumer repeats', () => {
  // Published because rule 13 makes this module the single owner of the comparison, and
  // because the sort that consumes it cannot ask the question this table answers: V8
  // never needs to be told that a later element is greater, so a comparator that
  // returned `0` for `left > right` would sort every input these suites contain and
  // still be wrong for the consumer that compares two ids directly.
  it('answers all three ways, not two', () => {
    expect(compareImplIds('alpha', 'beta')).toBe(-1);
    expect(compareImplIds('beta', 'beta')).toBe(0);
    expect(compareImplIds('beta', 'alpha')).toBe(1);
  });

  it('is antisymmetric, so two hosts that sorted the same rows print one trace', () => {
    for (const [left, right] of [
      ['alpha', 'beta'],
      ['beta', 'alpha'],
      ['r9', 'r10'],
      ['r10', 'r9'],
      ['same', 'same'],
    ] as const) {
      // A sum rather than a negation: `-0` is a different value to `Object.is`, and the
      // pair of equal ids is in the table on purpose.
      expect(Math.sign(compareImplIds(left, right)) + Math.sign(compareImplIds(right, left))).toBe(0);
    }
  });
});

describe('decisionIdFor — deterministic by signature, not by care', () => {
  const fingerprint = (overrides: Partial<DecisionFingerprint> = {}): DecisionFingerprint => ({
    catalog: 'pg',
    contractId: CONTRACT,
    contractEpoch: EPOCH,
    candidates: [candidate('b', 100), candidate('a', 90)],
    selected: 'b',
    reason: 'effectivePriority',
    ...overrides,
  });

  it('produces sixteen lowercase hex characters', () => {
    expect(decisionIdFor(fingerprint())).toMatch(/^[0-9a-f]{16}$/);
  });

  it('replays the same id a hundred times', () => {
    const id = decisionIdFor(fingerprint());
    for (let attempt = 0; attempt < 100; attempt += 1) expect(decisionIdFor(fingerprint())).toBe(id);
  });

  it('ignores the order the candidates were discovered in', () => {
    const one = decisionIdFor(fingerprint());
    const other = decisionIdFor(fingerprint({ candidates: [candidate('a', 90), candidate('b', 100)] }));
    expect(other).toBe(one);
  });

  it('cannot be moved by a field the caller adds, because the payload is built field by field', () => {
    const withClock = { ...fingerprint(), at: new Date(0).toISOString(), pid: 4242 } as DecisionFingerprint;
    expect(decisionIdFor(withClock)).toBe(decisionIdFor(fingerprint()));
  });

  it('changes when the selection changes', () => {
    expect(decisionIdFor(fingerprint({ selected: 'a' }))).not.toBe(decisionIdFor(fingerprint()));
  });

  it('changes when the reason changes', () => {
    expect(decisionIdFor(fingerprint({ reason: 'E_TIE_BROKEN' }))).not.toBe(decisionIdFor(fingerprint()));
  });

  it('changes when the catalog changes, because the same ranking in two catalogs is two decisions', () => {
    expect(decisionIdFor(fingerprint({ catalog: 'mysql' }))).not.toBe(decisionIdFor(fingerprint()));
  });

  it('changes when a candidate contract version changes, so the evidence is in the id', () => {
    const upgraded = fingerprint({
      candidates: [candidate('b', 100), candidate('a', 90, { contractVersion: '1.1.0' })],
    });
    expect(decisionIdFor(upgraded)).not.toBe(decisionIdFor(fingerprint()));
  });

  it('changes when a candidate priority source changes, because "clamped" is part of the record', () => {
    const clamped = fingerprint({
      candidates: [candidate('b', 100, { prioritySource: 'declared-clamped' }), candidate('a', 90)],
    });
    expect(decisionIdFor(clamped)).not.toBe(decisionIdFor(fingerprint()));
  });

  it('is the id the decision carries, so a replayed fingerprint reproduces the decision', () => {
    const decision = adjudicate(input([candidate('b', 100), candidate('a', 90)]));
    const replay = decisionIdFor({
      catalog: decision.catalog,
      contractId: decision.contractId,
      contractEpoch: decision.contractEpoch,
      candidates: decision.candidates,
      selected: decision.selected,
      reason: decision.reason,
    });
    expect(replay).toBe(decision.decisionId);
  });
});

describe('canonicalJson — a hash of values, not of insertion order', () => {
  it('sorts keys at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('drops undefined rather than writing null, so an absent field is absent', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it('keeps array order, because a list is not a set', () => {
    expect(canonicalJson({ a: [2, 1] })).toBe('{"a":[2,1]}');
  });

  it('passes strings and booleans through unchanged', () => {
    expect(canonicalJson({ s: 'x', b: true, n: null })).toBe('{"b":true,"n":null,"s":"x"}');
  });

  it('names a non-finite number when it refuses one', () => {
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow('non-finite number');
  });

  it('names the type it cannot represent when it refuses one', () => {
    expect(() => canonicalJson({ a: Symbol('s') })).toThrow('cannot represent symbol');
  });

  it('refuses NaN instead of encoding it as null', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
  });

  it('refuses a function instead of dropping it silently', () => {
    expect(() => canonicalJson({ a: () => undefined })).toThrow(TypeError);
  });
});

describe('FAIL_CLOSED — a policy that cannot be relaxed during an incident', () => {
  it('is frozen', () => {
    expect(Object.isFrozen(FAIL_CLOSED)).toBe(true);
  });

  it('refuses rather than warns on every missing-evidence path', () => {
    expect(FAIL_CLOSED).toEqual({
      onMissingManifest: 'REJECTED',
      onUnknownDeclaration: 'REJECTED',
      onContractMismatch: 'E_CONTRACT_MISMATCH',
      onTie: 'E_TIE_BROKEN',
      onTckUnverified: 'QUARANTINED',
      onMissingWatermark: 'REJECTED',
    });
  });
});
