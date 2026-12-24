/**
 * @agentix-e/db-cluster — public API.
 *
 * Layering (bottom → top):
 *
 *   storage      SqliteStorage / SqliteNodeStorage — durable Raft log + metadata
 *   transport    RaftTcpTransport (+ mTLS), batching, compression, circuit breaker
 *   consensus    RaftAdapter, RaftGroup(Manager), joint consensus, read index,
 *                leader transfer, snapshots, sessions, watches
 *   cluster      sharding, HA failover + fencing, PITR, WAL streaming
 *   observability metrics, health probes, structured logging
 *
 * Everything exported here is loadable from the published ESM build; the
 * test harnesses live in the separate `@agentix-e/db-cluster/testing` entry.
 */

// ── Consensus ─────────────────────────────────────────────
export { RaftAdapter } from './consensus/core/RaftAdapter';
export type {
  RaftConfig,
  ReadProof,
  ReadProofAbsence,
  CommittedEntry,
  QuorumHealth,
  Membership,
  MembershipChangeReason,
  MembershipChangeResult,
  ShardSnapshotMeta,
  ApplyFailure,
} from './consensus/core/RaftAdapter';
export { RaftGroup } from './consensus/core/RaftGroup';
export type {
  MajorityEvidence,
  MajoritySource,
  ProposedEntry,
  ProposedPosition,
  RaftGroupQuorumResult,
} from './consensus/core/RaftGroup';
export { RaftGroupManager, ReadNotProvenError } from './consensus/core/RaftGroupManager';
export type {
  RaftGroupDescriptor,
  RaftHealthStatus,
  RaftPeerStatus,
  ReadModeOptions,
  TransportReconnectConfig,
} from './consensus/core/RaftGroupManager';
export { ShardStateMachine } from './consensus/core/ShardStateMachine';
export type { ShardStateMachineCallbacks, ShardStateMachineSnapshot } from './consensus/core/ShardStateMachine';
export { RaftJointConsensusEngine } from './consensus/joint-consensus/RaftJointConsensusEngine';
export type {
  TransitionPhase,
  TransitionResult,
  TransitionOptions,
  MembershipChangeEvent,
  PeerConfig,
  TransitionProgress,
} from './consensus/joint-consensus/IClusterMembershipTransition';

// ── Consensus extensions ──────────────────────────────────
export { InstallSnapshotHandler } from './consensus/extensions/InstallSnapshotHandler';
export type { InstallSnapshotHandlerConfig, SnapshotChunkResult } from './consensus/extensions/InstallSnapshotHandler';
export { LeaderTransferHandler } from './consensus/extensions/LeaderTransferHandler';
export type { LeaderTransferHandlerConfig } from './consensus/extensions/LeaderTransferHandler';
export { LeaseReadManager } from './consensus/extensions/LeaseReadManager';
export { ReadIndexManager } from './consensus/extensions/ReadIndexManager';
export type { ReadIndexRequest } from './consensus/extensions/ReadIndexManager';
// ── Decisions ordered by the log ──────────────────────────
// An extension's budget is a decision, not a row: two members that each read 0 and each
// write 60 have written one row and authorised 120. These exports let the cluster order
// the decision itself, engine-agnostically: a decision is an entry, the register computes
// the answer on every replica, and a member that does not order refuses instead of
// inventing one.
export {
  DECISION_ENTRY_TYPE,
  DECISION_MARKER,
  DECISION_VERSION,
  DEFAULT_DECISION_TIMEOUT_MS,
  DecisionNotOrderedByMemberError,
  DecisionRegister,
  DecisionReplica,
  DecisionTimeoutError,
  NOT_ORDERED,
  RaftDecisionLog,
  canonical,
  decisionPayload,
  decodeDecision,
  encodeDecision,
  frameDecisions,
  raftAdapterPort,
  raftGroupPort,
  sameValue,
  unframeDecisions,
  withDecisions,
} from './consensus/decisions';
export type {
  DecisionCommand,
  DecisionDecodeFailure,
  DecisionEntryView,
  DecisionOperation,
  DecisionProposal,
  DecisionRegisterState,
  DecisionReplicationPort,
  DecisionSnapshot,
  PendingDecision,
  RaftDecisionLogOptions,
} from './consensus/decisions';
export { FencingManager } from './consensus/fencing/FencingManager';
export type { FencingConfig, FencingShardStatus, FencingStatus, FenceState } from './consensus/fencing/FencingManager';
export {
  FencingTokenGuard,
  compareFencingTokens,
  formatFencingToken,
  mintFencingToken,
  parseFencingToken,
  stampFencingTokenOnEntry,
} from './consensus/fencing/FencingToken';
export type {
  FencingRefusalObserver,
  FencingToken,
  FencingTokenGuardOptions,
  WriteAdmission,
  WriteRefusalReason,
} from './consensus/fencing/FencingToken';
export { SessionManager } from './consensus/session/SessionManager';
export type { SessionConfig, SessionEntry, ISessionManager } from './consensus/session/SessionManager';
export { EventBus } from './consensus/events/EventBus';
export type {
  ConsensusEvent,
  RaftEvent,
  RaftRole,
  LeaderElectedEvent,
  LeaderLostEvent,
  StepDownEvent,
  ProposalCommittedEvent,
  ProposalAppliedEvent,
  SnapshotCreatedEvent,
  SnapshotRestoredEvent,
  RoleChangedEvent,
  MembershipChangedEvent,
  IEventBus,
  IDisposable,
  EventBusOptions,
} from './consensus/events/EventBus';
export { WatchApi, InMemoryWatchHistorySource } from './consensus/watch/WatchApi';
export type { WatchOptions, WatchEvent, WatchHistoryEntry, IWatchHistorySource } from './consensus/watch/WatchApi';
export { AdaptiveElectionTimeout } from './consensus/opt/AdaptiveElectionTimeout';
export { PeerCircuitBreakerWrapper } from './consensus/opt/CircuitBreaker';
export type { CircuitBreakerMetric, PeerCircuitBreakerOptions } from './consensus/opt/CircuitBreaker';

// ── Transport ─────────────────────────────────────────────
export { RaftTcpTransport, TlsConfigurationError } from './consensus/transport/RaftTcpTransport';
export type {
  RaftTcpTransportConfig,
  RaftTcpTransportTlsConfig,
  TlsConfigurationErrorCode,
  RaftNodeConfig,
  FramesDroppedEvent,
} from './consensus/transport/RaftTcpTransport';
export { BatchedRaftTransport } from './consensus/transport/BatchedRaftTransport';
export type { TransportPeerStats } from './consensus/transport/BatchedRaftTransport';
export { SharedBatchedTransport } from './consensus/transport/SharedBatchedTransport';
export { NodeTransport } from './consensus/transport/NodeTransport';
export { MessageCodec } from './consensus/transport/MessageCodec';
export type { RaftMessage, RaftEntry } from './consensus/transport/MessageCodec';
export { ConnectionPool, PeerConnection } from './consensus/transport/ConnectionPool';
export { PeerFilter } from './consensus/transport/PeerFilter';
export type { BlockedPeer, PartitionSeam } from './consensus/transport/PeerFilter';
export type { PeerInfo, PeerTlsVerifyOptions, ConnectionPoolConfig } from './consensus/transport/ConnectionPool';
export { MessageCompressor } from './consensus/helpers/MessageCompressor';
export { crc32 } from './consensus/helpers/crc32';
export { createMonotonicClock } from './consensus/helpers/MonotonicClock';
export type { MonotonicClock, MonotonicClockOptions } from './consensus/helpers/MonotonicClock';

// ── Storage ───────────────────────────────────────────────
export { SqliteStorage } from './consensus/storage/SqliteStorage';
export type {
  SqliteStorageOptions,
  CompactionConfig,
  RaftLogEntry,
  RaftSnapshotMeta,
  StorageStats,
} from './consensus/storage/SqliteStorage';
export {
  SqliteNodeStorage,
  SqliteMetaStorage,
  SqliteLogStorage,
  SqliteSnapshotStorage,
  SqliteConfigStorage,
} from './consensus/storage/SqliteNodeStorage';

// ── Logical primary name ──────────────────────────────────
// A stable address resolved through the cluster's own membership, so failover
// is a protocol event rather than a DNS change. Engine-agnostic: only the
// elected leader id and a live member set are read, through injected callbacks.
export { LogicalPrimaryResolver, resolveLogicalPrimary } from './consensus/routing/LogicalPrimaryResolver';
export type {
  LogicalPrimaryDeps,
  PrimaryMember,
  PrimaryResolution,
  PrimaryResolutionCore,
  PrimaryResolutionInput,
  PrimaryResolutionReason,
} from './consensus/routing/LogicalPrimaryResolver';

// ── Idempotent writes ─────────────────────────────────────
// A retry of the same msgId returns the first attempt's result instead of
// becoming a second write. The dedup window is injected (P3-83's dedupMs), and
// the write callback is engine-agnostic.
export { IdempotencyTable, IdempotentWriteCoordinator } from './consensus/idempotency/Idempotency';
export type {
  IdempotencyRecord,
  IdempotencyTableOptions,
  IdempotentOutcome,
  IdempotentWriteCoordinatorOptions,
} from './consensus/idempotency/Idempotency';

// ── High availability ─────────────────────────────────────
export { HAFailoverDetector } from './ha/HAFailoverDetector';
export type { FailoverEvent, FailoverEventType } from './ha/HAFailoverDetector';
export { HAFailoverCoordinator } from './ha/HAFailoverCoordinator';
export type { HAStatus } from './ha/HAFailoverCoordinator';
export { HAClientManager } from './ha/HAClientManager';
export type { HAClientConfig } from './ha/HAClientManager';
export { HAConsistencyVerifier } from './ha/HAConsistencyVerifier';
export { ClockCompensator } from './ha/ClockCompensator';
export type { ClockCompensatorConfig } from './ha/ClockCompensator';

// ── Sharding ──────────────────────────────────────────────
export { ShardManager } from './shard/ShardManager';
export type { ShardAssignedCallback, ShardRemovedCallback } from './shard/ShardManager';
export { ReshardPlanner } from './shard/ReshardPlanner';
export { ReshardShapeExecutor } from './shard/ReshardShapeExecutor';
export type { ReshardShapeOptions } from './shard/ReshardShapeExecutor';
export type {
  IReshardShapeExecutor,
  ReshardShapeOutcome,
  ReshardShapeRequest,
} from './interfaces/shard/IReshardShapeExecutor';
export { OnlineShardMigration } from './shard/OnlineShardMigration';
export { HashShardStrategy, RangeShardStrategy, ConsistentHashStrategy } from './shard/ShardStrategy';
export type { RangeShardBoundary } from './shard/ShardStrategy';

// ── Snapshots / streaming / PITR ──────────────────────────
export { SnapshotManager } from './snapshot/SnapshotManager';
export type { SnapshotDescriptor, VerificationResult } from './snapshot/ISnapshotManager';
export { runSnapshotEnvelopeDrill } from './snapshot/SnapshotDrill';
export type { SnapshotDrillDeps, SnapshotDrillInput, SnapshotDrillReport } from './snapshot/SnapshotDrill';

// ── Consistency drills ────────────────────────────────────
export { runLinearizabilityDrill } from './consistency/LinearizabilityDrill';
export type { LinearizabilityDrillInput, LinearizabilityDrillReport } from './consistency/LinearizabilityDrill';
export { WalStreamer } from './stream/WalStreamer';
export { GroupWatermarkSource, MultiGroupWatermarks } from './stream/GroupWatermarkSource';
export { GroupPosition } from './multiraft/GroupPosition';
export type { GroupProgressView } from './stream/GroupWatermarkSource';
export { WalStreamError } from './stream/StreamErrors';
export type { WalStreamErrorCode, WatermarkNotReachedDetail, NonGlobalSnapshotDetail } from './stream/StreamErrors';
export type {
  StreamAck,
  StreamEvent,
  StreamFilter,
  StreamHandler,
  StreamSubscription,
  WalStreamConfig,
  WatermarkSource,
  GroupWatermark,
} from './stream/IWalStreamer';
export { PITRManager } from './pitr/PITRManager';
export type { PITRCheckpoint, PITRRestoreResult, WALEntry } from './pitr/PITRManager';

// ── Observability ─────────────────────────────────────────
export { HealthProbe, DEFAULT_PROBE_TIMEOUT_MS } from './observability/HealthProbe';
export type {
  HealthStatus,
  ProbeResult,
  ProbeAnswer,
  ProbeTimer,
  HealthProbeOptions,
  ListenerFailure,
} from './observability/HealthProbe';
export { createHealthFailureReporter, ignoreListenerFailure } from './observability/ListenerFailureReporter';
export type { ListenerFailureEvent, ListenerFailureReporter } from './observability/ListenerFailureReporter';
export { createClusterHealth } from './observability/ClusterHealth';
export type { ClusterHealth, ClusterHealthOptions } from './observability/ClusterHealth';
export { LoggingAdapter, traceContext } from './observability/LoggingAdapter';
export type { ILogger } from './observability/interfaces';
export { RaftMetricsCollector } from './observability/RaftMetricsCollector';
export type { RaftMetricsSnapshot } from './observability/RaftMetricsCollector';

// ── Storage engines (engine-agnostic SPI) ─────────────────
export { MemoryStorageEngine } from './engines/MemoryStorageEngine';
export {
  EngineBackedReplica,
  encodeSnapshotEnvelope,
  decodeSnapshotEnvelope,
  SNAPSHOT_ENVELOPE_VERSION,
} from './engines/EngineBackedReplica';
export type { EngineBackedReplicaOptions, SnapshotEnvelope } from './engines/EngineBackedReplica';
export type { IStorageEngine, EngineApplyContext } from './interfaces/IStorageEngine';
export type { IShardReplica, ApplyEntry } from './interfaces/IShardReplica';
// The read path, stated once: the optional SQL port a replica may offer, the resolver
// that decides between it and an installed engine handler, and the error that names
// which of the three absences applies.
export {
  ReadPathUnavailableError,
  isSqlReadable,
  resolveReadPath,
  type ReadPath,
  type ReadPathAbsence,
  type SqlReadPort,
  type SqlReadableReplica,
} from './consensus/core/ReadPath';
export type {
  EngineReadRequest,
  EngineReadResponse,
  EngineReadHandler,
  EntryForwardHandler,
  LeaderLocalityResolver,
  EngineIOHooks,
} from './interfaces/EngineIO';
// A bounded-stale read: the fact a follower can prove about the leader's log, the
// policy that decides whether it is enough, and the error that names the shortfall.
export {
  BoundedStaleReadError,
  ClosedTimestampTracker,
  closedTimestampFrom,
  resolveClosedTimestampMarginMs,
  MINIMUM_CLOSED_TIMESTAMP_MARGIN_MS,
  type ClosedTimestamp,
  type StalenessWitness,
} from './consensus/core/ClosedTimestamp';
export type { IPITRHook } from './interfaces/IPITRHook';
export type { Entry, IMerkleTreeSync } from './interfaces/IMerkleTreeSync';

// ── Interfaces & shared types ─────────────────────────────
export { IConsensusLayer, TopologyChange, IClusterTopology } from './consensus/interfaces/interfaces';
export type { IOutboxWriter, OutboxRecord } from './interfaces/IOutboxWriter';
export { IWalStorage } from './interfaces/wal/IWalStorage';
export { adapterLogSource, RaftLogWalStorage } from './stream/RaftLogWalStorage';
export type { RaftLogAdapterView, RaftLogSourceEntry, RaftLogSource } from './stream/RaftLogWalStorage';
export { IShardManager } from './interfaces/shard/IShardManager';
export { IShardStrategy } from './interfaces/shard/IShardStrategy';
export { IReshardPlanner, ReshardPlan, IMigrationProgress } from './interfaces/shard/IReshardPlanner';
export { IOnlineShardMigration, IMigrationConfig, IMigrationStatus } from './interfaces/shard/IOnlineShardMigration';
export { IShardMigrationSource, ShardScanEntry, ShardVolumeStats } from './interfaces/shard/IShardMigrationSource';
export { IShardMigrationSink } from './interfaces/shard/IShardMigrationSink';
export { IFailoverDetector, FailoverDetectorConfig } from './interfaces/ha/IFailoverDetector';
export {
  IFailoverCoordinator,
  FailoverAction,
  FailoverState,
  FailoverCoordinatorConfig,
} from './interfaces/ha/IFailoverCoordinator';
export { IHAClientManager } from './interfaces/ha/IHAClientManager';
export { IHAConsistencyVerifier, IVerificationResult } from './interfaces/ha/IHAConsistencyVerifier';
export { IFencingManager } from './interfaces/ha/IFencingManager';
export { MerkleTree } from './consensus/anti-entropy/MerkleTree';
export {
  ConsensusRole,
  MembershipChange,
  LogEntry,
  SnapshotMeta,
  NodeHealth,
  OperationResult,
  ClusterError,
  RaftConsensusPhase,
  ClusterErrorCode,
} from './interfaces/types';
export type {
  AdaptiveElectionConfig,
  CompressionConfig,
  FlexibleQuorumConfig,
  InstallSnapshotRequest,
  InstallSnapshotResponse,
  LeaderTransferResult,
  LearnerInfo,
  SharedTransport,
  TransitionalConfig,
} from './interfaces/types';

// ── Multi-group read safety and log coordinates ───────────
export { FollowerReadBarrier } from './multiraft/FollowerReadBarrier';
export type {
  FollowerReadBarrierOptions,
  FollowerReadRejectReason,
  FollowerReadRequest,
  FollowerReadVerdict,
  FollowerReadWitness,
  IFollowerReadSignals,
  ReadIndexObservation,
  ReadMode,
} from './multiraft/FollowerReadBarrier';

// ── Replicated content-addressed artifacts ────────────────
// The artifact registry that survives a failover: a manifest is committed together with
// its bytes as an ordinary log entry, so every replica computes `stored` from the same
// position and a node that never held the artifact answers for its digest after a restart.
export { ArtifactStore, computeDigest } from './tiering/ArtifactStore';
export type {
  ArtifactDigest,
  ArtifactManifest,
  ArtifactResult,
  IArtifactByteSource,
  ArtifactVerificationResult,
} from './tiering/ArtifactStore';
export {
  ARTIFACT_ENTRY_TYPE,
  ARTIFACT_MARKER,
  ARTIFACT_VERSION,
  artifactPayload,
  decodeArtifact,
  encodeArtifact,
} from './tiering/ArtifactCommand';
export type { ArtifactCommand, ArtifactDecodeFailure } from './tiering/ArtifactCommand';
export { ArtifactRegister, ArtifactTimeoutError } from './tiering/ArtifactRegister';
export type {
  ArtifactEntryView,
  ArtifactRegisterState,
  ArtifactWriteAnswer,
  PendingArtifact,
} from './tiering/ArtifactRegister';
export { ArtifactReplica, frameArtifacts, unframeArtifacts, withArtifacts } from './tiering/ArtifactReplica';
export type { ArtifactSnapshot } from './tiering/ArtifactReplica';
export {
  ARTIFACT_NOT_ORDERED,
  ArtifactDigestMismatchError,
  ArtifactMalformedError,
  ArtifactNotOrderedByMemberError,
  ClusterArtifactStore,
  DEFAULT_ARTIFACT_TIMEOUT_MS,
  raftAdapterArtifactPort,
  raftGroupArtifactPort,
} from './tiering/ClusterArtifactStore';
export type {
  ArtifactProposal,
  ArtifactReplicationPort,
  ClusterArtifactStoreOptions,
} from './tiering/ClusterArtifactStore';

// ── Replicated audit trail ────────────────────────────────
// The audit chain over Raft: the entry's bytes and its 13-element pre-image stay exactly
// what the node-side stores seal, while LSN, epoch, idempotency key and causal parent
// travel in the envelope around it. Every replica computes the same global order and the
// same writer heads from the same log.
export {
  AUDIT_ENTRY_TYPE,
  AUDIT_MARKER,
  AUDIT_VERSION,
  auditPayload,
  decodeAudit,
  encodeAudit,
} from './audit/AuditCommand';
export type { AuditCommand, AuditDecodeFailure, AuditEntryDraft } from './audit/AuditCommand';
export { AuditRegister, AuditTimeoutError, verifyAuditEnvelopes } from './audit/AuditRegister';
export type {
  AuditAnchorMismatch,
  AuditAppendAnswer,
  AuditCarrierVerification,
  AuditEnvelope,
  AuditEntryView,
  AuditExternalVerification,
  AuditRegisterState,
  AuditVerifyOptions,
  PendingAudit,
} from './audit/AuditRegister';
export { AuditReplica, frameAudits, unframeAudits, withAudits } from './audit/AuditReplica';
export type { AuditSnapshot } from './audit/AuditReplica';
export {
  AUDIT_CAUSAL_MISSING,
  AUDIT_EPOCH_STALE,
  AUDIT_KEY_CONFLICT,
  AUDIT_NOT_ORDERED,
  AuditCausalParentError,
  AuditEpochStaleError,
  AuditKeyConflictError,
  AuditNotOrderedByMemberError,
  ClusterAuditTrail,
  DEFAULT_AUDIT_TIMEOUT_MS,
  raftAdapterAuditPort,
  raftGroupAuditPort,
} from './audit/ClusterAuditTrail';
export type {
  AuditAppendInput,
  AuditAppendResult,
  AuditProposal,
  AuditReplicationPort,
  ClusterAuditTrailOptions,
  IAuditCarrier,
} from './audit/ClusterAuditTrail';
export {
  AUDIT_PROJECTION_DOMAIN,
  AUDIT_PROJECTION_VERSION,
  AUDIT_VOCABULARY_DOMAIN,
  AuditProjectionError,
  DEFAULT_PROJECTION_VOCABULARY,
  PROJECTION_REJECT_CODES,
  PROJECTION_RESULTS,
  normalizeProjectionVocabulary,
  projectAudit,
  projectVocabularyIdentity,
} from './audit/AuditProjection';
export type {
  AuditNumericCount,
  AuditNumericFieldCount,
  AuditNumericFieldSelector,
  AuditProjection,
  AuditProjectionErrorCode,
  AuditProjectionFailure,
  AuditProjectionOptions,
  AuditProjectionVocabulary,
  AuditProjectionVocabularyIdentity,
  NormalizedAuditProjectionVocabulary,
  ProjectionRejectCode,
  ProjectionRejectLabel,
  ProjectionResult,
  ProjectionResultLabel,
} from './audit/AuditProjection';
export {
  ANCHOR_CONFLICT,
  ANCHOR_RECORD,
  ANCHOR_ROLLBACK,
  ANCHOR_TRAIL_INVALID,
  AnchorConflictError,
  AnchorRecordError,
  AnchorRollbackError,
  AnchorTrailInvalidError,
  AnchorWitness,
  AuditAnchorPublisher,
} from './audit/AuditAnchors';
export type {
  AnchorWitnessOptions,
  AuditAnchorPublication,
  AuditAnchorPublisherOptions,
  IAnchorWitness,
} from './audit/AuditAnchors';
// ── Embedded Raft core types ──────────────────────────────
// The patched Raft core ships inside this package instead of a separate
// published dependency, and its shapes appear in the public signatures above
// (`RaftAdapter.transport`, `SqliteNodeStorage.meta/log/snapshot/config`).
// Re-export them so a consumer can name what it is handed. Three names collide
// with the cluster's own types (`LogEntry`, `InstallSnapshotRequest`,
// `InstallSnapshotResponse`) and are published under a `Core` alias.
export type { Transport, MessageHandler } from './raft-core/transport/Transport';
export type {
  RPCMessage,
  RequestVoteRequest,
  RequestVoteResponse,
  AppendEntriesRequest,
  AppendEntriesResponse,
  InstallSnapshotRequest as CoreInstallSnapshotRequest,
  InstallSnapshotResponse as CoreInstallSnapshotResponse,
  RequestVoteRequestMessage,
  RequestVoteResponseMessage,
  AppendEntriesRequestMessage,
  AppendEntriesResponseMessage,
  InstallSnapshotRequestMessage,
  InstallSnapshotResponseMessage,
} from './raft-core/rpc/RPCTypes';
export type { LogEntry as CoreLogEntry, Command } from './raft-core/log/LogEntry';
export { LogEntryType } from './raft-core/log/LogEntry';
export type { ClusterConfig, ClusterMember } from './raft-core/config/ClusterConfig';
export type { MetaStorage, MetaData } from './raft-core/storage/interfaces/MetaStorage';
export type { LogStorage, LogStorageMeta } from './raft-core/storage/interfaces/LogStorage';
export type { SnapshotStorage, SnapshotMetaData, Snapshot } from './raft-core/storage/interfaces/SnapshotStorage';
export type { ConfigStorage, ConfigStorageData } from './raft-core/storage/interfaces/ConfigStorage';
