/**
 * IT-249 — one owner for the question "which implementation serves this name", and
 * for the question that precedes it: "is this declaration one we serve at all".
 *
 * The module publishes six functions and one frozen policy. Everything else it needs
 * is a type from `@agentix-e/db-specs`, so an engine can describe itself in the same
 * vocabulary the host adjudicates in without importing the host.
 *
 * @module @agentix-e/db-node/contract
 */

export {
  FAIL_CLOSED,
  adjudicate,
  canonicalJson,
  compareImplIds,
  compatibilityOf,
  contractIdentity,
  decisionIdFor,
  duplicateImplIds,
  effectivePriority,
  foreignContractEpochs,
  offerIdentity,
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
export { ContractCatalog } from './catalog.js';
export type {
  ContractEntry,
  ContractSource,
  ContractWarning,
  DeclarationOutcome,
  ExtensionRecord,
  ImplementationRecord,
} from './catalog.js';

export { DEFAULT_TRACE_CAPACITY, DecisionTrace, MAX_TRACE_PAGE } from './trace.js';
export type { TraceEntry } from './trace.js';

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
