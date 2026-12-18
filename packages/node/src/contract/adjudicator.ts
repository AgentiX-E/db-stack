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
  CompatibilityLevel,
  ContractDecl,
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

// ══════════════════════════════════════════════════════════════════════
//  Compatibility — what a declaration has to say before it is loaded
// ══════════════════════════════════════════════════════════════════════

/**
 * What one side of a contract states about itself.
 *
 * The host offers one of these; an extension declares one in its manifest. They are
 * the same shape because they are the same question asked from two directions, and
 * the comparison between them is the only thing this module compares strings for.
 */
export interface ContractOffer {
  readonly contractId: ContractId;
  readonly contractVersion: string;
  readonly compatibilityLevel: CompatibilityLevel;
}

export type CompatibilityReason =
  | 'same-version'
  | 'backward-compatible'
  | 'forward-compatible'
  | 'identity-only'
  | 'E_CONTRACT_UNDECLARED'
  | 'E_CONTRACT_MISMATCH';

export interface CompatibilityVerdict {
  readonly compatible: boolean;
  readonly reason: CompatibilityReason;
  /** What was declared, what was offered, and which rule decided — one sentence. */
  readonly detail: string;
}

/**
 * Whether an extension's declaration is one the host has agreed to serve.
 *
 * `declared === null` is the case the whole function exists for: an extension with no
 * `stack.contract` (and no legacy `novadb` alias) is not an extension that is compatible
 * with everything, it is one whose contract nobody can read. `FAIL_CLOSED.onMissingManifest` says `REJECTED`, and
 * this is where that policy is applied — the host that wants to load one anyway says
 * so in its own offer (`allowUndeclared`), which is a sentence an operator can grep for.
 *
 * The level is the **host's**, not the extension's: the party that has to keep working
 * is the one that states how far it will bend. `exact` is the default a manifest must
 * earn its way out of, `backward` accepts a declaration at or below the offer (the host
 * is newer and keeps older extensions working), `forward` accepts one at or above it
 * (the host tolerates an extension built against a newer contract), and `none` says the
 * contract id is the whole agreement — an identity-only surface whose version carries no
 * promise, declared as such rather than inferred from a passing test.
 */
export function compatibilityOf(offered: ContractOffer, declared: ContractOffer | null): CompatibilityVerdict {
  if (declared === null) {
    return {
      compatible: false,
      reason: 'E_CONTRACT_UNDECLARED',
      detail:
        `declares no stack.contract (legacy novadb alias also absent), and the host offers ` +
        `${describeOffer(offered)} — an extension whose contract cannot be read is not one the host has agreed to serve`,
    };
  }

  if (declared.contractId !== offered.contractId) {
    return {
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      detail:
        `declares ${declared.contractId}@${declared.contractVersion}, and the host offers ` +
        `${offered.contractId}@${offered.contractVersion} — two names are two contracts`,
    };
  }

  const order = compareVersions(declared.contractVersion, offered.contractVersion);
  if (order === null) {
    // Which side failed is worth naming: a host whose own manifest was edited after the
    // gate ran reports a different incident from an extension that shipped a bad version,
    // and a message that blamed the extension for the host's mistake sends the operator
    // to the wrong repository.
    const culprit =
      parseVersion(declared.contractVersion) === null
        ? `declares ${declared.contractId}@${declared.contractVersion}, which is not a semantic version`
        : `the host's own offer, ${offered.contractId}@${offered.contractVersion}, is not a semantic version`;
    return {
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      detail: `${culprit}, so whether it is compatible has no answer`,
    };
  }

  const pair = `${offered.contractId}@${declared.contractVersion} against ${offered.contractVersion}`;

  if (offered.compatibilityLevel === 'none') {
    return {
      compatible: true,
      reason: 'identity-only',
      detail: `declares ${pair}; the host's level is 'none', so the name is the whole agreement`,
    };
  }

  if (offered.compatibilityLevel === 'exact') {
    return order === 0
      ? { compatible: true, reason: 'same-version', detail: `declares ${pair} under 'exact'` }
      : refusal(`${pair} under 'exact', which accepts only the version the host offers`);
  }

  if (offered.compatibilityLevel === 'backward') {
    return order <= 0
      ? { compatible: true, reason: 'backward-compatible', detail: `declares ${pair} under 'backward'` }
      : refusal(`${pair} under 'backward', which accepts a declaration at or below the offer`);
  }

  return order >= 0
    ? { compatible: true, reason: 'forward-compatible', detail: `declares ${pair} under 'forward'` }
    : refusal(`${pair} under 'forward', which accepts a declaration at or above the offer`);
}

function refusal(detail: string): CompatibilityVerdict {
  return { compatible: false, reason: 'E_CONTRACT_MISMATCH', detail };
}

function describeOffer(offer: ContractOffer): string {
  return `${offer.contractId}@${offer.contractVersion} (${offer.compatibilityLevel})`;
}

/**
 * Semver ordering for the two fields compatibility is decided on, or `null`.
 *
 * `null` rather than an ordering for a version that is not one: a host that guessed at
 * `1.x` would be inventing an answer to "is this newer", and the gate already refuses a
 * non-semver declaration in a manifest — reaching this means someone edited a manifest
 * after the gate ran, which is a refusal and not a comparison.
 *
 * Build metadata is ignored (it is not part of precedence), and a prerelease sorts
 * below its release, so `2.0.0-rc.1` is accepted by a host offering `2.0.0` under
 * `backward` and refused under `forward`.
 */
function compareVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return null;
  for (let index = 0; index < 3; index += 1) {
    const difference = a.release[index]! - b.release[index]!;
    if (difference !== 0) return difference;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

interface ParsedVersion {
  readonly release: readonly [number, number, number];
  /** Empty for a release; otherwise the dotted identifiers, in order. */
  readonly prerelease: string;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(text: string): ParsedVersion | null {
  const match = VERSION.exec(text);
  if (match === null) return null;
  return {
    release: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? '',
  };
}

function comparePrerelease(left: string, right: string): number {
  if (left === right) return 0;
  // A release outranks any of its prereleases.
  if (left === '') return 1;
  if (right === '') return -1;

  const a = left.split('.');
  const b = right.split('.');
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = compareIdentifier(a[index]!, b[index]!);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function compareIdentifier(left: string, right: string): number {
  const a = /^\d+$/.test(left) ? Number(left) : null;
  const b = /^\d+$/.test(right) ? Number(right) : null;
  // Numeric identifiers compare numerically and rank below alphanumeric ones. The
  // remaining case is two alphanumeric identifiers, which compare as strings — and
  // equality is not special-cased here because the three-way comparison already
  // answers it: `left === right` is the only input for which neither `<` nor `>`
  // holds, so a separate guard for it would be a second owner of the same answer
  // (and a branch no mutant could ever be caught by).
  if (a !== null && b !== null) return a - b;
  if (a !== null) return -1;
  if (b !== null) return 1;
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * The identity of one declaration, as one string.
 *
 * The catalog needs to answer "did two packages declare the same contract or two
 * different ones", and that is the same comparison the levels above are decided on —
 * so it is computed here rather than in the catalog. A second owner of this comparison
 * is how two engines end up disagreeing about whether a deployment is consistent,
 * which is exactly what rule 13 refuses.
 *
 * Every field that changes the answer is in the string, and nothing that does not is:
 * the owner and the capability list describe the same contract, so they are absent.
 */
export function contractIdentity(decl: ContractDecl): string {
  return `${decl.contractId}@${decl.contractVersion}:${decl.compatibilityLevel}/${decl.scope}`;
}

/**
 * The identity of one *offer* — a host's or an extension's statement about itself.
 *
 * Separate from `contractIdentity` because an offer carries no scope: scope is what a
 * declaration promises a *registry*, and comparing two hosts' offers is a question
 * about whether they are serving the same agreement, not about what they intend to
 * share. Two registries bound to two offers with the same identity are one deployment;
 * two with different identities are not, and saying so is this function's only job.
 */
export function offerIdentity(offer: ContractOffer): string {
  return `${offer.contractId}@${offer.contractVersion}:${offer.compatibilityLevel}`;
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
  const tied = tiedAtTop(ordered);
  const duplicated = duplicateImplIds(tied);
  const reason = decisiveKey(winner, runnerUp, input.allowTieBreakById === true);

  // A shared id only makes a decision impossible when the id was the thing left to
  // decide by. `duplicated` is computed over the **tied** group, and a numeric key
  // that separated the winner left that group with one row — so a non-empty list
  // means the set really was tied. Writing the tie first and the duplicate inside it
  // is the argument, not a rearrangement of it: the condition used to be one
  // conjunction, which reads as two independent reasons when there is one.
  if (reason === 'E_TIE_BROKEN') {
    const refusal: DecisionReason = duplicated.length > 0 ? 'E_DUPLICATE_IMPL_ID' : 'E_TIE_BROKEN';
    return complete({ ...base, selected: null, reason: refusal });
  }
  // Past the tie, `reason` is a number or the id — and if it is a number then
  // `duplicated` is empty, by the same argument. Asked once, this guard can only
  // fire under `implId`: the winner's own name is in the list, so the decision the
  // caller opted into would have selected an id that names two rows.
  if (duplicated.includes(winner.implId)) {
    return complete({ ...base, selected: null, reason: 'E_DUPLICATE_IMPL_ID' });
  }
  return complete({ ...base, selected: winner.implId, reason });
}

/**
 * The implementation ids that appear more than once in a candidate set, in first-seen
 * order.
 *
 * An id is what a decision selects and what a trace prints, so a set with two rows under
 * one id is a set whose winner cannot be named. Returned as a list rather than a boolean
 * because the caller's message names them: "two rows called `health.engine-b`" is a
 * diagnosis, and "duplicate id" is a category.
 */
export function duplicateImplIds(candidates: readonly DecisionCandidate[]): readonly string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.implId)) {
      if (!duplicates.includes(candidate.implId)) duplicates.push(candidate.implId);
      continue;
    }
    seen.add(candidate.implId);
  }
  return duplicates;
}

/**
 * The contract epochs in a candidate set that are not the host's, in first-seen order.
 *
 * A refusal message names these rather than the whole set: repeating the host's own
 * epoch among them suggests the host is part of the problem, and the operator's next
 * action — remove or upgrade the foreign candidate — is about the other numbers only.
 */
export function foreignContractEpochs(candidates: readonly DecisionCandidate[], hostEpoch: number): readonly number[] {
  const foreign: number[] = [];
  for (const candidate of candidates) {
    if (candidate.contractEpoch === hostEpoch) continue;
    if (!foreign.includes(candidate.contractEpoch)) foreign.push(candidate.contractEpoch);
  }
  return foreign;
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
      .sort((left, right) => compareImplIds(left.implId, right.implId)),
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
 * The candidates the numeric keys could not separate from the winner, winner first.
 *
 * Only this group's ids are load-bearing: the rest of the set lost on a number, so
 * whatever they are called has no bearing on who was selected.
 */
function tiedAtTop(ordered: readonly DecisionCandidate[]): readonly DecisionCandidate[] {
  const winner = ordered[0]!;
  return ordered.filter(
    (candidate) =>
      candidate.effectivePriority === winner.effectivePriority &&
      candidate.configEpoch === winner.configEpoch &&
      candidate.globalEpoch === winner.globalEpoch,
  );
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
  return compareImplIds(left.implId, right.implId);
}

/**
 * The total order over implementation ids: `-1`, `0`, or `1`, and never anything else.
 *
 * Published rather than private for the same reason the decision id is derived here:
 * rule 13 makes this module the one owner of every comparison a contract decision
 * stands on, and a second sort in a consumer — a page of implementations, a trace
 * replay — has to produce the same order or the two agree on the rows and disagree on
 * the sequence. `Array.prototype.sort` also requires all three answers: a comparator
 * that only ever returned `-1` or `0` would sort correctly on one engine's input
 * shapes and leave two hosts printing two traces for one decision.
 *
 * That last sentence is why this function is exported and directly asserted rather
 * than only measured through `adjudicate`: the positive branch is invisible to the
 * sort that consumes it (V8 never asks whether a later element is greater), so a test
 * that went through `sort` could not tell `1` from `0` — which is exactly what the
 * mutation gate said before this function was published.
 */
export function compareImplIds(left: string, right: string): number {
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
