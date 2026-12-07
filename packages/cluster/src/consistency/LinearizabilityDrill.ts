/**
 * A linearizability drill: a history in, a verdict out.
 *
 * `LinearizabilityChecker` answers `true | false | 'unknown'`, and the third
 * answer is why this module exists. A bounded search that reaches its state cap
 * has not found a violation — it has found nothing — and a control-plane report
 * that turned that into `linearizable: false` would accuse a cluster of a bug the
 * drill never observed. The report keeps the three answers and names the fourth
 * situation as well: a history that cannot be read as a register history at all
 * (an unpaired return, a mismatched operation, an entry that is not an event) is
 * not a violation, it is a request the drill could not evaluate.
 *
 * Every shape is checked before the checker runs, because the checker *throws* on
 * a malformed history (`Unpaired return for client c1`) and a thrown error at the
 * control surface becomes a 500 — the wrong answer for a client that sent bad
 * input. The drill answers with `linearizable: null` and a `detail` sentence that
 * names the first entry it could not read.
 */

import {
  LinearizabilityChecker,
  fuzzyCheck,
  type Event,
  type ReturnEvent,
  type CallEvent,
} from './LinearizabilityChecker';
import { getErrorMessage } from '../consensus/helpers/errorUtils';

/** What a caller supplies: the history, and optionally a history that must be rejected. */
export interface LinearizabilityDrillInput {
  readonly history: readonly unknown[];
  /** A known-bad history, when the drill checks that the checker is not vacuous. */
  readonly negative?: readonly unknown[];
  /**
   * How many states the exhaustive search may explore before it answers `null`.
   *
   * Defaults to the checker's own million. It is a knob rather than a constant so
   * that the "search gave up" answer can be observed in a case; the control port
   * never sets it.
   */
  readonly maxStates?: number;
}

/** What the drill answers. */
export interface LinearizabilityDrillReport {
  /** `null` when nothing could be decided: the history was unreadable or the search bound was reached. */
  readonly linearizable: boolean | null;
  /** Whether the fuzzy register model accepts every read the history returned. */
  readonly fuzzyValid: boolean;
  /** Whether the known-bad history was rejected, and why. */
  readonly negativeCase: { readonly detected: boolean; readonly detail: string };
  /** Why `linearizable` is `null`, or `null` when the drill decided. */
  readonly detail: string | null;
}

type Parsed =
  { readonly ok: true; readonly events: readonly Event[] } | { readonly ok: false; readonly reason: string };

/**
 * Read a caller's array as register events.
 *
 * The register model has five required fields on every event and one optional
 * one; anything else is refused by name and index. The check is deliberately
 * strict about `time`: the real-time order is the only thing that makes a verdict
 * mean anything, and `NaN` compares false against everything, which would silently
 * empty the precedence graph.
 */
function parseHistory(raw: readonly unknown[], label: string): Parsed {
  const events: Event[] = [];
  for (const [index, entry] of raw.entries()) {
    const at = `${label}[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: `${at} is not an object` };
    }
    const event = entry as Record<string, unknown>;
    const type = event['type'];
    if (type !== 'call' && type !== 'return') {
      return { ok: false, reason: `${at}.type must be "call" or "return"` };
    }
    const clientId = event['clientId'];
    if (typeof clientId !== 'string' || clientId.length === 0) {
      return { ok: false, reason: `${at}.clientId must be a non-empty string` };
    }
    const operation = event['operation'];
    if (operation !== 'read' && operation !== 'write') {
      return { ok: false, reason: `${at}.operation must be "read" or "write"` };
    }
    const key = event['key'];
    if (typeof key !== 'string' || key.length === 0) {
      return { ok: false, reason: `${at}.key must be a non-empty string` };
    }
    const value = event['value'];
    if (value !== undefined && typeof value !== 'string') {
      return { ok: false, reason: `${at}.value must be a string when it is present` };
    }
    const time = event['time'];
    if (typeof time !== 'number' || !Number.isFinite(time)) {
      return { ok: false, reason: `${at}.time must be a finite number` };
    }

    const base = { clientId, operation, key, time };
    events.push(
      value === undefined
        ? ({ type, ...base } as CallEvent | ReturnEvent)
        : ({ type, ...base, value } as CallEvent | ReturnEvent),
    );
  }
  return { ok: true, events };
}

/** The answer for a history nothing could be decided about. */
function undecided(reason: string, negative: LinearizabilityDrillReport['negativeCase']): LinearizabilityDrillReport {
  return { linearizable: null, fuzzyValid: false, negativeCase: negative, detail: reason };
}

const NOT_EVALUATED = 'the negative history was not evaluated, because the history was not';

/**
 * Run the drill.
 *
 * The exhaustive checker decides; the fuzzy model is reported beside it because
 * the two answer different questions and a host that only saw one would not know
 * which promise was kept. The negative history is the vacuity check: a checker
 * that accepts everything also accepts a correct history, and only a history that
 * *must* be rejected separates the two.
 */
export function runLinearizabilityDrill(input: LinearizabilityDrillInput): LinearizabilityDrillReport {
  const parsed = parseHistory(input.history, 'history');
  if (!parsed.ok) {
    return undecided(parsed.reason, { detected: false, detail: NOT_EVALUATED });
  }

  // Pairing is the checker's own precondition and it throws rather than guessing,
  // so the drill asks before it calls: an unpaired return is a statement about the
  // history, not a fault in this node.
  try {
    LinearizabilityChecker.pairEvents([...parsed.events]);
  } catch (error) {
    return undecided(`the history is not a sequence of paired operations: ${getErrorMessage(error)}`, {
      detected: false,
      detail: NOT_EVALUATED,
    });
  }

  const verdict = LinearizabilityChecker.isLinearizable([...parsed.events], input.maxStates);
  const fuzzy = fuzzyCheck([...parsed.events]);

  return {
    linearizable: verdict === 'unknown' ? null : verdict,
    fuzzyValid: fuzzy.valid,
    negativeCase: checkNegative(input.negative, input.maxStates),
    detail:
      verdict === 'unknown'
        ? 'the bounded search reached its state cap, so the history was neither proven nor refuted'
        : null,
  };
}

/**
 * Does the checker reject a history it was told is bad?
 *
 * A negative history that is itself unreadable is not evidence of anything, and an
 * `'unknown'` verdict is the bound again — both are reported as not detected, with
 * the reason, rather than as a pass. The third case is the caller's mistake rather
 * than the checker's: a history labelled "must be rejected" that the checker
 * accepts is usually a history that is in fact linearizable.
 */
function checkNegative(
  negative: readonly unknown[] | undefined,
  maxStates: number | undefined,
): LinearizabilityDrillReport['negativeCase'] {
  if (negative === undefined) {
    return { detected: false, detail: 'no negative history was supplied, so vacuity was not checked' };
  }
  const parsed = parseHistory(negative, 'negative');
  if (!parsed.ok) {
    return { detected: false, detail: `the negative history is not readable: ${parsed.reason}` };
  }
  try {
    LinearizabilityChecker.pairEvents([...parsed.events]);
  } catch (error) {
    return { detected: false, detail: `the negative history is not paired: ${getErrorMessage(error)}` };
  }

  const verdict = LinearizabilityChecker.isLinearizable([...parsed.events], maxStates);
  if (verdict === false) {
    return { detected: true, detail: `the checker rejected the ${parsed.events.length}-event history, as it must` };
  }
  if (verdict === true) {
    return {
      detected: false,
      detail: 'the checker accepted the history it was told to reject, so it is not a negative case',
    };
  }
  return { detected: false, detail: 'the bounded search could not decide the negative history' };
}
