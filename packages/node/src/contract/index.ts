/**
 * IT-249 — one owner for the question "which implementation serves this name", and
 * for the question that precedes it: "is this declaration one we serve at all".
 *
 * The module publishes five functions and one frozen policy. Everything else it needs
 * is a type from `@agentix-e/db-specs`, so an engine can describe itself in the same
 * vocabulary the host adjudicates in without importing the host.
 *
 * @module @agentix-e/db-node/contract
 */

export {
  FAIL_CLOSED,
  adjudicate,
  canonicalJson,
  compatibilityOf,
  decisionIdFor,
  effectivePriority,
} from './adjudicator.js';
export type {
  AdjudicationInput,
  CompatibilityReason,
  CompatibilityVerdict,
  ContractOffer,
  DecisionFingerprint,
  EffectivePriority,
  PriorityInput,
} from './adjudicator.js';
export type {
  CapabilityDecl,
  CompatibilityLevel,
  ContractDecl,
  ContractId,
  ContractScope,
  Decision,
  DecisionCandidate,
  DecisionReason,
  FailClosedPolicy,
  ImplementationState,
  PrioritySource,
} from '@agentix-e/db-specs';
