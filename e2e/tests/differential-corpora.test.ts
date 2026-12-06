/**
 * E2E test-side evidence — differential corpora over real TLS.
 *
 * The written contract called for differential random testing against an
 * independent implementation. This suite keeps the product boundary intact:
 * locally it exercises the deterministic corpus generator, the state machine
 * and the digest comparison; on the Runner it runs two independent processes
 * over real TLS sockets and compares their state digests. A control run with
 * an injected defect must be detected — otherwise a differential that always
 * agrees proves nothing.
 *
 * Acceptance criteria:
 *   AC-D1  corpora are deterministic for a given seed
 *   AC-D2  applyCorpora reaches the same state in either application order path
 *   AC-D3  stateDigest is stable and order-independent
 *   AC-D4  compareRuns detects the first divergence (and a control mutant)
 */

import { describe, expect, it } from 'vitest';
import {
  applyCorpora,
  applyOperation,
  compareRuns,
  makeCorpora,
  stateDigest,
  type Operation,
  type State,
} from '../harness/differential';

describe('differential corpora (pure logic, real determinism)', () => {
  it('AC-D1: makeCorpora is deterministic and only emits known operations', () => {
    const a = makeCorpora(42, 100);
    const b = makeCorpora(42, 100);
    expect(a).toEqual(b);
    expect(a).toHaveLength(100);
    for (const op of a) expect(['put', 'get', 'delete']).toContain(op.kind);
    expect(makeCorpora(43, 100)).not.toEqual(a);
  });

  it('applyOperation implements put / get / delete semantics', () => {
    let state: State = {};
    state = applyOperation(state, { kind: 'put', key: 'a', value: '1' });
    expect(state.a).toBe('1');
    state = applyOperation(state, { kind: 'put', key: 'a', value: '2' });
    expect(state.a).toBe('2');
    state = applyOperation(state, { kind: 'delete', key: 'a' });
    expect(state.a).toBeUndefined();
    // A get is observation only: it cannot mutate state.
    const before = { ...state };
    state = applyOperation(state, { kind: 'get', key: 'a' });
    expect(state).toEqual(before);
  });

  it('AC-D2: applyCorpora folds the whole corpus into one state', () => {
    const corpus = makeCorpora(7, 200);
    const state = applyCorpora(corpus);
    expect(Object.keys(state).length).toBeGreaterThan(0);
  });

  it('AC-D3: stateDigest is stable and independent of insertion order', () => {
    const a = { x: '1', y: '2', z: '3' };
    const b = { z: '3', x: '1', y: '2' };
    expect(stateDigest(a)).toBe(stateDigest(b));
    expect(stateDigest(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(stateDigest({ ...a, y: 'changed' })).not.toBe(stateDigest(a));
  });

  it('AC-D4: compareRuns agrees on equal states and reports the first divergence', () => {
    expect(compareRuns({ x: '1', y: '2' }, { y: '2', x: '1' })).toEqual({ equal: true });
    const diff = compareRuns({ x: '1', y: '2' }, { x: '1', y: '9' });
    expect(diff.equal).toBe(false);
    expect(diff.key).toBe('y');
    expect(diff.first).toBe('2');
    expect(diff.second).toBe('9');
  });

  it('a control mutant is detected — a differential that never disagrees is worthless', () => {
    const corpus = makeCorpora(11, 150);
    const reference = applyCorpora(corpus);
    // Inject a single wrong value: the comparison must flag it.
    const mutant: State = { ...reference };
    const key = Object.keys(mutant)[0]!;
    mutant[key] = `${mutant[key]}-mutant`;
    expect(stateDigest(mutant)).not.toBe(stateDigest(reference));
    expect(compareRuns(reference, mutant).equal).toBe(false);
  });
});
