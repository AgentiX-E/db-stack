/**
 * Decisions that are ordered by the log rather than agreed on by clients.
 *
 * Two halves, and a deployment needs both: {@link DecisionRegister} computes the answer
 * when an entry is applied, and {@link RaftDecisionLog} turns a decision into that entry.
 * {@link DecisionReplica} is the seam between them for an `IShardReplica`, and the two
 * port factories let a host that drives the consensus layer directly hand in its own four
 * functions.
 *
 * @module consensus/decisions
 */

export {
  DECISION_ENTRY_TYPE,
  DECISION_MARKER,
  DECISION_VERSION,
  canonical,
  decisionPayload,
  decodeDecision,
  encodeDecision,
  sameValue,
} from './DecisionCommand';
export type { DecisionCommand, DecisionDecodeFailure, DecisionOperation } from './DecisionCommand';

export { DecisionRegister, DecisionTimeoutError } from './DecisionRegister';
export type { DecisionEntryView, DecisionRegisterState, PendingDecision } from './DecisionRegister';

export { DecisionReplica, frameDecisions, unframeDecisions, withDecisions } from './DecisionReplica';
export type { DecisionSnapshot } from './DecisionReplica';

export {
  DEFAULT_DECISION_TIMEOUT_MS,
  DecisionNotOrderedByMemberError,
  NOT_ORDERED,
  RaftDecisionLog,
  raftAdapterPort,
  raftGroupPort,
} from './RaftDecisionLog';
export type { DecisionProposal, DecisionReplicationPort, RaftDecisionLogOptions } from './RaftDecisionLog';
