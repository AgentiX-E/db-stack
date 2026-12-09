/**
 * IT-249 — one owner for the question "which implementation serves this name".
 *
 * The module publishes three functions and one frozen policy. Everything else it
 * needs is a type from `@agentix-e/db-specs`, so an engine can describe itself in
 * the same vocabulary the host adjudicates in without importing the host.
 *
 * @module @agentix-e/db-node/contract
 */

export { FAIL_CLOSED, adjudicate, canonicalJson, decisionIdFor, effectivePriority } from './adjudicator.js';
export type { AdjudicationInput, DecisionFingerprint, EffectivePriority, PriorityInput } from './adjudicator.js';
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
