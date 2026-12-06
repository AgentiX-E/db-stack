/**
 * Differential corpus primitives (test-side evidence only).
 *
 * A deterministic random corpus is replayed against independent processes over
 * real TLS on the Runner, and the resulting state digests are compared. These
 * pure functions are the generator, state machine and comparator: locally they
 * are gated on all four coverage dimensions; on the Runner the same corpus and
 * digest drive two child processes that cannot share memory. No product code,
 * no mock.
 */

import { createHash } from 'node:crypto';

/** A single corpus operation. `get` is an observation; `put`/`delete` mutate. */
export type Operation =
  { kind: 'put'; key: string; value: string } | { kind: 'get'; key: string } | { kind: 'delete'; key: string };

/** The observable state the processes compare. */
export type State = Record<string, string>;

/**
 * Build a deterministic corpus from an integer seed (a small LCG).
 *
 * Independent of Math.random and of wall-clock time, so the Runner's two
 * processes — and the local control run — see byte-identical work.
 */
export function makeCorpora(seed: number, count: number): Operation[] {
  const kinds = ['put', 'get', 'delete'] as const;
  const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  let state = seed >>> 0;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const operations: Operation[] = [];
  for (let i = 0; i < count; i += 1) {
    const kind = kinds[(next() % kinds.length)!]!;
    const key = keys[(next() % keys.length)!]!;
    if (kind === 'put') {
      operations.push({ kind, key, value: `v${next().toString(16)}` });
    } else {
      operations.push({ kind, key });
    }
  }
  return operations;
}

/** Apply one operation to a state, returning a new state. `get` is a no-op. */
export function applyOperation(state: State, op: Operation): State {
  switch (op.kind) {
    case 'put':
      return { ...state, [op.key]: op.value };
    case 'delete': {
      const next = { ...state };
      delete next[op.key];
      return next;
    }
    case 'get':
      return state;
  }
}

/** Fold a whole corpus into one state. */
export function applyCorpora(corpus: readonly Operation[]): State {
  let state: State = {};
  for (const op of corpus) state = applyOperation(state, op);
  return state;
}

/**
 * A stable digest: keys sorted, values length-prefixed so no delimiter can be
 * confused with a value. Order of insertion cannot change the result.
 */
export function stateDigest(state: State): string {
  const hash = createHash('sha256');
  for (const key of Object.keys(state).sort()) {
    const value = state[key]!;
    hash.update(`${key.length}:${key}${value.length}:${value}`);
  }
  return hash.digest('hex');
}

export interface RunDiff {
  equal: boolean;
  key?: string;
  first?: string;
  second?: string;
}

/** Compare two states; report the first key whose values diverge. */
export function compareRuns(first: State, second: State): RunDiff {
  const keys = [...new Set([...Object.keys(first), ...Object.keys(second)])].sort();
  for (const key of keys) {
    const a = first[key];
    const b = second[key];
    if (a !== b) return { equal: false, key, first: a, second: b };
  }
  return { equal: true };
}
