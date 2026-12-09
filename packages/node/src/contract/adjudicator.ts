/**
 * IT-249 — the contract has exactly one owner.
 *
 * Three defects in this repository were the same defect wearing different clothes:
 * `startExtensionHost` defaulted its `declarations` argument to `{}` and printed
 * "declare none" about a package that had declared `singleton`; `findCoreImport`
 * skipped every path containing `node_modules`, which is where an installed
 * extension lives, so it read the entry and stopped; three members each held a
 * process-scoped store and each granted the same budget of 60, so the deployment
 * authorised 180 while every boot line was green. In each case the information was
 * present and no code path turned it into a refusal or a named warning.
 *
 * The same shape appears whenever two implementations answer to one name: a
 * registry sorts by priority and returns `entries[0]`, so a tie is resolved by
 * *registration order*, which is a property of the process and not of the
 * deployment. Two hosts then serve two different implementations and neither can
 * tell. This module is the single place allowed to answer that question, and it
 * answers a tie by refusing it (`E_TIE_BROKEN`) rather than by picking.
 *
 * Two properties are load-bearing and both are structural rather than
 * documented:
 *
 *   - the decision id is derived from an **explicit** fingerprint, so a field the
 *     caller happens to pass (`at`, `pid`, `now`) cannot reach the hash. Replay is
 *     not a promise about the code being careful; it is a property of the function
 *     signature.
 *   - the comparison keys are ordered and total, and the comparison itself lives
 *     here only. `scripts/check-gates.mjs` rule 13 refuses a `contractVersion` or
 *     `contractEpoch` comparison anywhere else in the repository, because a second
 *     owner is how two engines end up with two tie-breaks.
 *
 * @module @agentix-e/db-node/contract
 */

import { createHash } from 'node:crypto';
import type {
  ContractId,
  Decision,
  DecisionCandidate,
  DecisionReason,
  FailClosedPolicy,
  PrioritySource,
} from '@agentix-e/db-specs';

/**
 * What the host does when the evidence is missing.
 *
 * Every value is a literal and the object is frozen: a policy that can be edited at
 * runtime is a policy that will be edited to "warn" during an incident, which is
 * the moment it is least able to afford it.
 */
export const FAIL_CLOSED: FailClosedPolicy = Object.freeze({
  onMissingManifest: 'REJECTED',
  onUnknownDeclaration: 'REJECTED',
  onContractMismatch: 'E_CONTRACT_MISMATCH',
  onTie: 'E_TIE_BROKEN',
  onTckUnverified: 'QUARANTINED',
  onMissingWatermark: 'REJECTED',
} as const);

export interface PriorityInput {
  /** What the implementation claims for itself. It is an input, not an answer. */
  readonly declared: number;
  /** The ceiling the host permits. Nothing may be admitted above it. */
  readonly ceiling: number;
  /** What configuration asked for, when it asked for anything. */
  readonly preferred?: number;
}

export interface EffectivePriority {
  readonly value: number;
  readonly source: PrioritySource;
}

/**
 * The priority an implementation is actually given.
 *
 * A self-reported priority is a claim by the party being ranked, so it is clamped
 * rather than trusted: an extension that declares 999 is admitted at the ceiling
 * and *told* it was clamped (`declared-clamped`), because a silent clamp is a
 * deployment where two people believe two different numbers. Configuration wins
 * over the declaration and is clamped the same way, which makes the host's ceiling
 * the only unbounded number in the system.
 */
export function effectivePriority(input: PriorityInput): EffectivePriority {
  const ceiling = Math.max(0, Math.trunc(finiteOr(input.ceiling, 0)));
  if (input.preferred !== undefined) {
    return { value: clamp(finiteOr(input.preferred, 0), ceiling), source: 'config' };
  }
  const declared = Math.trunc(finiteOr(input.declared, 0));
  if (declared > ceiling) return { value: ceiling, source: 'declared-clamped' };
  return { value: Math.max(0, declared), source: 'host-policy' };
}

export interface AdjudicationInput {
  readonly catalog: string;
  readonly contractId: ContractId;
  readonly contractEpoch: number;
  readonly candidates: readonly DecisionCandidate[];
  /**
   * Whether a remaining tie may be broken by implementation id.
   *
   * Off by default, and deliberately: an id is a name, and a name is not a
   * reason. A deployment that wants the old "first one wins" behaviour has to say
   * so, in one place, and can then be found by reading it.
   */
  readonly allowTieBreakById?: boolean;
}

/**
 * Choose one implementation, or refuse to.
 *
 * The order is `effectivePriority`, `configEpoch`, `globalEpoch`, then the id when
 * the caller opted in. `contractEpoch` is checked first and is not a tie-break: a
 * candidate at a different epoch is not a worse implementation, it is one the host
 * cannot reason about, and including it in the ranking would pick a winner from a
 * set that does not share a contract.
 */
export function adjudicate(input: AdjudicationInput): Decision {
  const ordered = [...input.candidates].sort(compareCandidates);
  const degraded = ordered.some((candidate) => candidate.prioritySource === 'declared-clamped');
  const base = {
    catalog: input.catalog,
    contractId: input.contractId,
    contractEpoch: input.contractEpoch,
    candidates: ordered,
    degraded,
  };

  const mismatch = ordered.some((candidate) => candidate.contractEpoch !== input.contractEpoch);
  if (mismatch) return complete({ ...base, selected: null, reason: 'E_CONTRACT_MISMATCH' });
  if (ordered.length === 0) return complete({ ...base, selected: null, reason: 'E_NO_IMPLEMENTATION' });
  if (ordered.length === 1) return complete({ ...base, selected: ordered[0]!.implId, reason: 'only-candidate' });

  const [winner, runnerUp] = [ordered[0]!, ordered[1]!];
  const reason = decisiveKey(winner, runnerUp, input.allowTieBreakById === true);
  if (reason === 'E_TIE_BROKEN') return complete({ ...base, selected: null, reason });
  return complete({ ...base, selected: winner.implId, reason });
}

export interface DecisionFingerprint {
  readonly catalog: string;
  readonly contractId: ContractId;
  readonly contractEpoch: number;
  readonly candidates: readonly DecisionCandidate[];
  readonly selected: string | null;
  readonly reason: DecisionReason;
}

/**
 * The id of a decision, derived from the decision only.
 *
 * The payload is built field by field from the fingerprint rather than spread from
 * it: a spread would hash whatever else the caller passed, and the first caller to
 * pass `at: new Date()` would make every replay differ while the function still
 * looked deterministic. Fields are named here, so `at` cannot be one of them.
 *
 * Candidates are sorted by id before hashing, so two hosts that discovered the same
 * implementations in a different order produce the same id. Sixteen hex characters
 * is the shape the consumer side already prints; it is a fingerprint a human can
 * compare, not a security boundary.
 */
export function decisionIdFor(fingerprint: DecisionFingerprint): string {
  const payload = {
    catalog: fingerprint.catalog,
    contractId: fingerprint.contractId,
    contractEpoch: fingerprint.contractEpoch,
    candidates: [...fingerprint.candidates]
      .map((candidate) => ({
        implId: candidate.implId,
        effectivePriority: candidate.effectivePriority,
        prioritySource: candidate.prioritySource,
        configEpoch: candidate.configEpoch,
        globalEpoch: candidate.globalEpoch,
        contractVersion: candidate.contractVersion,
        contractEpoch: candidate.contractEpoch,
      }))
      .sort((left, right) => compareStrings(left.implId, right.implId)),
    selected: fingerprint.selected,
    reason: fingerprint.reason,
  };
  return sha256(canonicalJson(payload)).slice(0, 16);
}

/**
 * JSON with sorted keys and no `undefined`.
 *
 * The hash has to be a function of the values, not of the order a caller happened
 * to build an object in, and `JSON.stringify` preserves insertion order. A
 * non-finite number is refused rather than stringified to `null`: `NaN` reaching a
 * priority comparison means a number was computed wrongly, and a hash that quietly
 * encodes it would make the wrong answer reproducible.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalise(value));
}

function canonicalise(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson cannot represent a non-finite number');
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalise);
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) sorted[key] = canonicalise(source[key]);
    }
    return sorted;
  }
  throw new TypeError(`canonicalJson cannot represent ${typeof value}`);
}

function complete(decision: Omit<Decision, 'decisionId'>): Decision {
  return { ...decision, decisionId: decisionIdFor(decision) };
}

/**
 * The first key that separates two candidates, or `E_TIE_BROKEN`.
 *
 * The three numeric keys are compared in order and the first difference decides.
 * If they are all equal, the id decides only when the caller asked for it; a
 * decision that cannot name a reason is not a decision.
 */
function decisiveKey(
  winner: DecisionCandidate,
  runnerUp: DecisionCandidate,
  allowTieBreakById: boolean,
): DecisionReason {
  if (winner.effectivePriority !== runnerUp.effectivePriority) return 'effectivePriority';
  if (winner.configEpoch !== runnerUp.configEpoch) return 'configEpoch';
  if (winner.globalEpoch !== runnerUp.globalEpoch) return 'globalEpoch';
  return allowTieBreakById ? 'implId' : 'E_TIE_BROKEN';
}

/**
 * A total order over candidates, so two hosts sort the same set the same way.
 *
 * The id is the last key even when the caller disabled the id tie-break: that
 * setting decides *who wins*, while this decides what order a decision trace is
 * printed in. Without it, `candidates` would be ordered by whatever the platform's
 * sort did with equal keys, and two hosts would print two different traces for one
 * decision.
 */
function compareCandidates(left: DecisionCandidate, right: DecisionCandidate): number {
  if (left.effectivePriority !== right.effectivePriority) return right.effectivePriority - left.effectivePriority;
  if (left.configEpoch !== right.configEpoch) return right.configEpoch - left.configEpoch;
  if (left.globalEpoch !== right.globalEpoch) return right.globalEpoch - left.globalEpoch;
  return compareStrings(left.implId, right.implId);
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function clamp(value: number, ceiling: number): number {
  return Math.min(Math.max(0, value), ceiling);
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
