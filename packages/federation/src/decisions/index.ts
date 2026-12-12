/**
 * Decisions across datacenters: the routing half and the wire half.
 *
 * Two modules, because they answer two different questions. {@link RoutedDecisionLog} says
 * *where* a key is decided and refuses when that place cannot be reached;
 * {@link RemoteDecisionLog} says *what a question looks like* on a wire this package does not
 * own. A deployment composes them — a directory, one remote link per site, a routed log in
 * front of the store — and gains the property issue #4 measured the absence of: one budget,
 * whichever datacenter asks.
 *
 * @module decisions
 */

export {
  RoutedDecisionLog,
  RingDecisionSites,
  DecisionNotOrderedAtSiteError,
  decisionRingIndex,
  decisionSiteRing,
  NOT_ORDERED,
} from './RoutedDecisionLog';
export type { DecisionSiteDirectory, RingDecisionSitesOptions } from './RoutedDecisionLog';

export {
  RemoteDecisionLog,
  DecisionWireError,
  decodeDecisionCasReply,
  decodeDecisionReadReply,
  DECISION_WIRE_ERROR,
} from './RemoteDecisionLog';

export {
  migrateDecision,
  decodeDecisionSnapshot,
  DecisionMigrationFailed,
  DECISION_MIGRATION_ERROR,
} from './DecisionMigration';
export type { DecisionSnapshot, DecisionTransferPort, DecisionMove, DecisionMigrationStage } from './DecisionMigration';
export type {
  DecisionTransport,
  DecisionRequest,
  DecisionReadRequest,
  DecisionCasRequest,
  DecisionReadReply,
  DecisionCasReply,
} from './RemoteDecisionLog';
