/**
 * The linearizability drill: every answer it can give, including the ones that
 * are not a verdict.
 *
 * The cases below are the whole contract. A history that is linearizable, one
 * that is not, one the search cannot decide inside its cap, one that cannot be
 * read as a register history, and the vacuity check's three endings. If any of
 * these were missing, the endpoint could report a state it never distinguished.
 */

import { describe, it, expect } from 'vitest';

import { runLinearizabilityDrill } from '../../consistency/LinearizabilityDrill';

type Event = Record<string, unknown>;

const call = (clientId: string, operation: 'read' | 'write', key: string, time: number, value?: string): Event =>
  value === undefined
    ? { type: 'call', clientId, operation, key, time }
    : { type: 'call', clientId, operation, key, time, value };

const ret = (clientId: string, operation: 'read' | 'write', key: string, time: number, value?: string): Event =>
  value === undefined
    ? { type: 'return', clientId, operation, key, time }
    : { type: 'return', clientId, operation, key, time, value };

/** `write(k, v)` then `read(k)` sees `v`: the smallest linearizable history. */
const GOOD: Event[] = [
  call('c1', 'write', 'k', 0, 'v1'),
  ret('c1', 'write', 'k', 1),
  call('c1', 'read', 'k', 2),
  ret('c1', 'read', 'k', 3, 'v1'),
];

/** A read that returns a value nobody wrote, after the write returned. */
const BAD: Event[] = [
  call('c1', 'write', 'k', 0, 'v1'),
  ret('c1', 'write', 'k', 1),
  call('c2', 'read', 'k', 2),
  ret('c2', 'read', 'k', 3, 'phantom'),
];

describe('the linearizability drill', () => {
  it('accepts a history that has a legal sequential order', () => {
    const report = runLinearizabilityDrill({ history: GOOD });

    expect(report).toEqual({
      linearizable: true,
      fuzzyValid: true,
      negativeCase: { detected: false, detail: 'no negative history was supplied, so vacuity was not checked' },
      detail: null,
    });
  });

  it('rejects a read that fabricated a value', () => {
    const report = runLinearizabilityDrill({ history: BAD });

    expect(report.linearizable).toBe(false);
    // The fuzzy model agrees, and for the same reason: the value was never written.
    expect(report.fuzzyValid).toBe(false);
    expect(report.detail).toBeNull();
  });

  it('says nothing was decided when the search cap is reached', () => {
    // One state of budget: the search cannot even look at the first operation.
    const report = runLinearizabilityDrill({ history: GOOD, maxStates: 1 });

    expect(report.linearizable).toBeNull();
    expect(report.detail).toBe(
      'the bounded search reached its state cap, so the history was neither proven nor refuted',
    );
  });

  it('refuses a history it cannot read, naming the first entry that is not an event', () => {
    const report = runLinearizabilityDrill({ history: [null] });

    expect(report.linearizable).toBeNull();
    expect(report.fuzzyValid).toBe(false);
    expect(report.detail).toBe('history[0] is not an object');
    expect(report.negativeCase.detail).toBe('the negative history was not evaluated, because the history was not');
  });

  it('refuses an unpaired return as a statement about the history, not as a fault in this node', () => {
    const report = runLinearizabilityDrill({
      history: [ret('c1', 'write', 'k', 1, 'v1')],
    });

    expect(report.linearizable).toBeNull();
    expect(report.detail).toContain('the history is not a sequence of paired operations');
    expect(report.detail).toContain('Unpaired return for client c1');
  });

  it.each([
    [
      { type: 'call', clientId: 'c1', operation: 'read', key: 'k', time: 0, value: 7 },
      'history[0].value must be a string when it is present',
    ],
    [
      { type: 'call', clientId: 'c1', operation: 'read', key: 'k', time: 'now' },
      'history[0].time must be a finite number',
    ],
    [
      { type: 'call', clientId: 'c1', operation: 'read', key: 'k', time: Number.NaN },
      'history[0].time must be a finite number',
    ],
    [
      { type: 'call', clientId: '', operation: 'read', key: 'k', time: 0 },
      'history[0].clientId must be a non-empty string',
    ],
    [
      { type: 'call', clientId: 'c1', operation: 'cas', key: 'k', time: 0 },
      'history[0].operation must be "read" or "write"',
    ],
    [
      { type: 'call', clientId: 'c1', operation: 'read', key: '', time: 0 },
      'history[0].key must be a non-empty string',
    ],
    [
      { type: 'call ', clientId: 'c1', operation: 'read', key: 'k', time: 0 },
      'history[0].type must be "call" or "return"',
    ],
    [[{ type: 'call' }], 'history[0] is not an object'],
  ])('refuses the malformed entry %j with a sentence that names it', (entry, expected) => {
    const report = runLinearizabilityDrill({ history: [entry] });
    expect(report.linearizable).toBeNull();
    expect(report.detail).toBe(expected);
  });

  it('detects a negative history the checker must reject', () => {
    const report = runLinearizabilityDrill({ history: GOOD, negative: BAD });

    expect(report.negativeCase.detected).toBe(true);
    expect(report.negativeCase.detail).toBe('the checker rejected the 4-event history, as it must');
  });

  it('reports a "negative" history that is in fact linearizable as a bad negative case', () => {
    const report = runLinearizabilityDrill({ history: GOOD, negative: GOOD });

    expect(report.negativeCase.detected).toBe(false);
    expect(report.negativeCase.detail).toBe(
      'the checker accepted the history it was told to reject, so it is not a negative case',
    );
  });

  it('reports a negative history it cannot read', () => {
    const report = runLinearizabilityDrill({ history: GOOD, negative: [{ type: 'call' }] });

    expect(report.negativeCase.detected).toBe(false);
    expect(report.negativeCase.detail).toContain('the negative history is not readable');
  });

  it('reports a negative history whose operations do not pair', () => {
    const report = runLinearizabilityDrill({
      history: GOOD,
      negative: [ret('c9', 'write', 'k', 1, 'v')],
    });

    expect(report.negativeCase.detected).toBe(false);
    expect(report.negativeCase.detail).toContain('the negative history is not paired');
  });

  it('does not claim detection when the cap stopped the negative search too', () => {
    const report = runLinearizabilityDrill({ history: GOOD, negative: BAD, maxStates: 1 });

    expect(report.negativeCase.detected).toBe(false);
    expect(report.negativeCase.detail).toBe('the bounded search could not decide the negative history');
  });
});
