/**
 * Control plane — the privileged surface, in three layers.
 *
 *   contract  `controlApi.ts`      what exists, and what it promises
 *   protocol  `ControlOp.ts`       one opaque command through four gates
 *   routing   `ControlPlane.ts`    named endpoints over one commit point
 *   transport `server/`            HTTP over mTLS, deriving from the contract
 *
 * The layers are independent: the contract is data, the protocol and routing
 * layers hold no engine handle, and the transport binds them to a socket. A
 * host adopts as much as it needs and supplies the rest through ports.
 */

export {
  CONTROL_ROUTES,
  buildControlOpenApi,
  countControlRoutes,
  pathParametersOf,
  renderControlApiMarkdown,
} from './controlApi.js';
export type { ControlMethod, ControlRoute, ControlScope } from './controlApi.js';

export { CONTROL_STATES, ControlOpProcessor } from './ControlOp.js';
export type {
  ControlOp,
  ControlReceipt,
  ControlRejectReason,
  ControlState,
  ControlStateEvent,
  GateVerdict,
  IControlPorts,
} from './ControlOp.js';

export { ControlPlaneRouter } from './ControlPlane.js';
export type {
  ControlEndpoint,
  ControlPlaneRejectReason,
  DispatchResult,
  ICommitLog,
  IEndpointExecutor,
} from './ControlPlane.js';

export {
  ControlServer,
  PortConflictError,
  PortRejectionError,
  isControlProblem,
  problem,
  renderPrometheus,
} from './server/index.js';
export { DEPENDENCY_NOTES, describeManifest, manifestDependencies } from './server/index.js';
export type {
  ControlDependency,
  ControlHandler,
  ControlPeer,
  ControlProblem,
  ControlProblemCode,
  ControlReply,
  ControlRequestContext,
  ControlServerOptions,
  ControlTlsOptions,
  ManifestShape,
} from './server/index.js';

export { CONTROL_CAPABILITIES, buildControlHandlers } from './surface.js';

export type {
  AuditEventView,
  ApplyFailure,
  AuditPage,
  AuditPort,
  AuditQuery,
  Awaitable,
  BurstOptions,
  BurstReport,
  CheckpointReport,
  ClusterPort,
  ConfigApply,
  ContractQuery,
  ContractSummary,
  ContractWarningSummary,
  ContractsPort,
  ConfigPort,
  ConfigRejection,
  ControlHostPorts,
  ConvergenceReport,
  DecisionPage,
  DecisionQuery,
  DecisionSummary,
  ErrorDocument,
  ErrorsPort,
  ExperimentAssertion,
  ExperimentReport,
  ExperimentRequest,
  ExperimentsPort,
  ExtensionInstallRequest,
  ExtensionLifecyclePort,
  ExtensionLifecycleSnapshot,
  ExtensionLifecycleRollingUpdateResult,
  ExtensionRollbackOutcome,
  ExtensionRolloutPolicy,
  ExtensionRolloutReportRequest,
  ExtensionRolloutVerdict,
  ExtensionRollingUpdateRequest,
  ExtensionSummary,
  ExtensionUpgradeOutcome,
  ExtensionUpgradeRequest,
  ExtensionsPort,
  FaceDetail,
  FaceDrain,
  FaceReload,
  FaceRestart,
  FaceSummary,
  FacesPort,
  FederationCounters,
  FederationKeyDivergence,
  FederationOutbox,
  FederationPeerPosition,
  FederationPeerView,
  FederationPort,
  FederationReport,
  FederationSweepReport,
  GroupClosedTimestamp,
  GroupDetail,
  GroupSummary,
  ImplementationQuery,
  ImplementationSummary,
  JsonRecord,
  LeaderInfo,
  LinearizabilityInput,
  LinearizabilityReport,
  NodeStatus,
  PartitionReceipt,
  PartitionRequest,
  PersistenceOptions,
  PersistenceReport,
  PoliciesPort,
  QuotaLimits,
  QuotasPort,
  QueueStatus,
  ReplicaInfo,
  ReplicaProgress,
  SnapshotDrill,
  StatusPort,
  TenancyPort,
  TenantDetail,
  TenantMetrics,
  TenantResourceQuery,
  TenantResourceView,
  TenantSummary,
  UpgradesPort,
  UsageSummary,
  ViewPolicy,
} from './ports.js';

export { selectTenantResources, tenantSummaryOf } from './tenancy.js';

export {
  CONTROL_ERROR_DOCUMENTS,
  auditStorePort,
  configWatcherPort,
  contractsPort,
  errorCataloguePort,
  experimentRunsPort,
  extensionLifecyclePort,
  extensionUpgradesPort,
  quotaScopesPort,
  rollingUpgradesPort,
  viewPoliciesPort,
} from './adapters.js';
export type { ConfigWatcherAdapterOptions } from './adapters.js';
