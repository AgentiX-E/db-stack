/**
 * IT-229 — the extension surface of the single-node host.
 *
 * Two exports matter to an extension author: the `ExtensionContext` type it is
 * handed, and the `SharedStore` it reads and writes through. Two matter to the
 * host: `createExtensionContext`, which is how the single instances are made, and
 * `loadExtension`, which is what refuses an extension that would make its own.
 *
 * @module @agentix-e/db-node/extension
 */

export {
  CORE_PACKAGE,
  ExtensionLoadError,
  createExtensionContext,
  extensionRoot,
  findCoreImport,
  importExtension,
  loadExtension,
  scanModule,
  storeKeyFor,
} from './ExtensionContext.js';
export type {
  CoreImport,
  ExtensionContext,
  ExtensionContextOptions,
  ExtensionIdentity,
  ExtensionLoadErrorCode,
  HostContractOffer,
  IExtensionIo,
  LoadedExtension,
  ModuleScan,
} from './ExtensionContext.js';

export {
  NOT_ORDERED,
  DecisionNotOrderedError,
  SHARED_STORE_KEY,
  MirroredStore,
  SharedStore,
  compareRowStamps,
  rowStamp,
  sharedStore,
  stampClock,
} from './shared-store.js';
export type {
  IExtensionStore,
  IStoreAdoption,
  IStoreBackend,
  IStoreSnapshot,
  MirroredStoreOptions,
  RowClock,
  RowStamp,
  StoreConflict,
  StoreRow,
  StoreWriteFailure,
} from './shared-store.js';

export { FileStoreBackend, StoreBackendError } from './file-store-backend.js';
export type { FileStoreBackendOptions, StoreBackendErrorCode } from './file-store-backend.js';

export { ExtensionHostError, PROCESS_LOCAL_STORE, startExtensionHost } from './host.js';
export type {
  ExtensionHost,
  ExtensionHostContract,
  ExtensionHostErrorCode,
  ExtensionHostOptions,
  ExtensionToLoad,
  StartedExtension,
  StoreMembership,
  StorePolicy,
} from './host.js';

export { ExtensionRegistry } from './ExtensionRegistry.js';
export type {
  IExtensionConfigSource,
  IReferenceGuard,
  RegistrationResult,
  ReloadResult,
  RollbackResult,
  SlotInfo,
  SlotState,
} from './ExtensionRegistry.js';

export { ExtensionUpgradeError, ExtensionUpgradeOrchestrator } from './ExtensionUpgradeOrchestrator.js';
export type {
  ExtensionDisposer,
  ExtensionRetireResult,
  ExtensionRollbackStats,
  ExtensionUpgradeCallOptions,
  ExtensionUpgradeErrorCode,
  ExtensionUpgradeEvent,
  ExtensionUpgradeEventType,
  ExtensionUpgradeLoadOptions,
  ExtensionUpgradeLoadResult,
  ExtensionUpgradeOptions,
  ExtensionUpgradePhase,
  ExtensionUpgradePlan,
  ExtensionUpgradeStats,
} from './ExtensionUpgradeOrchestrator.js';

export {
  ExtensionReleaseManifestError,
  ExtensionReleaseWatcher,
  parseExtensionReleaseManifest,
} from './ExtensionReleaseWatcher.js';
export type {
  ExtensionRelease,
  ExtensionReleaseApplyResult,
  ExtensionReleaseEvent,
  ExtensionReleaseEventType,
  ExtensionReleaseManifest,
  ExtensionReleaseManifestErrorCode,
  ExtensionReleaseSlotOutcome,
  ExtensionReleaseWatcherOptions,
} from './ExtensionReleaseWatcher.js';

export { ExtensionResourceError, ExtensionResourceTracker } from './ExtensionResourceTracker.js';
export type {
  ExtensionResourceErrorCode,
  ExtensionResourceTrackerOptions,
  ExtensionTrackedResource,
} from './ExtensionResourceTracker.js';

export { ExtensionDownloadError, NpmExtensionDownloader } from './ExtensionDownloader.js';
export type {
  DownloadedExtension,
  ExtensionDownloadErrorCode,
  ExtensionDownloader,
  ExtensionDownloadOptions,
  ExtensionFetch,
  ExtensionFetchResponse,
  ExtensionPackageRef,
  NpmExtensionDownloaderOptions,
  NpmRegistryAuth,
  NpmRegistryConfig,
} from './ExtensionDownloader.js';

export { ExtensionRolloutCoordinator, ExtensionRolloutError } from './ExtensionRolloutCoordinator.js';
export type {
  ExtensionRolloutErrorCode,
  ExtensionRolloutFailure,
  ExtensionRolloutPhase,
  ExtensionRolloutPolicy,
  ExtensionRolloutReport,
  ExtensionRolloutTarget,
  ExtensionRolloutVerdict,
  IExtensionRolloutCoordinator,
} from './ExtensionRolloutCoordinator.js';

export { ExtensionLifecycleError, ExtensionLifecycleManager } from './ExtensionLifecycleManager.js';
export type {
  ExtensionInstallRequest,
  ExtensionLifecycleAction,
  ExtensionLifecycleErrorCode,
  ExtensionLifecycleEvent,
  ExtensionLifecycleEventType,
  ExtensionLifecycleManagerOptions,
  ExtensionLifecycleRollingUpdateResult,
  ExtensionLifecycleSnapshot,
  ExtensionLifecycleState,
  ExtensionRollingUpdateRequest,
} from './ExtensionLifecycleManager.js';
