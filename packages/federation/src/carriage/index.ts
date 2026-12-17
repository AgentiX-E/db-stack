export {
  CARRIAGE_MARKER,
  CARRIAGE_VERSION,
  CARRIAGE_ENTRY_TYPE,
  CARRIAGE_WIRE,
  CarriageWireError,
} from './CarriedRecord';
export type { CarriedArtifact, CarriedPayload, CarriedRecord, CarriageWireReason } from './CarriedRecord';
export { encodeCarriedRecord, decodeCarriedRecord } from './CarriedRecord';

export {
  CARRIAGE_NOT_HOME,
  CARRIAGE_EPOCH_STALE,
  CARRIAGE_EPOCH_UNLEASED,
  CARRIAGE_PROMOTION,
  CarriageNotHomeError,
  CarriageEpochStaleError,
  CarriageEpochUnleasedError,
  CarriagePromotionError,
  CarriageFence,
} from './CarriageFence';
export type { CarriageFenceState } from './CarriageFence';

export {
  CARRIAGE_AUDIT_ORDER,
  CARRIAGE_CONFLICT,
  CARRIAGE_ARTIFACT_MISMATCH,
  CarriageAuditOrderError,
  CarriageConflictError,
  CarriageArtifactMismatchError,
  CarriageInbox,
} from './CarriageInbox';
export type {
  CarriageSink,
  CarriageOutcome,
  CarriageHomeSummary,
  CarriageMirrorVerification,
  CarriageInboxState,
  CarriageInboxOptions,
} from './CarriageInbox';

export { CARRIAGE_DELIVERY_REFUSED, CARRIAGE_ACK_TIMEOUT, CarriageRelay } from './CarriageRelay';
export type {
  CarriageVerdict,
  CarriagePublishResult,
  CarriageRelayStatus,
  CarriageRelayOptions,
} from './CarriageRelay';
