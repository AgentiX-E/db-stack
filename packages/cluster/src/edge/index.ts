/**
 * `@agentix-e/db-cluster/edge` — the protocol face, its client, and the host
 * that answers it.
 *
 * The three pieces are separable on purpose:
 *
 *   - {@link FrameFace} is an independent process that fronts a state owner. It
 *     holds the queue, and nothing else.
 *   - {@link FramedClient} is what a face (or any other client) uses to speak to
 *     an upstream: multiplexed, reconnecting, deadline-bounded.
 *   - {@link FrameHost} is what a state owner runs to be reachable over frames;
 *     it maps command names onto a caller-supplied port and knows nothing about
 *     Raft, SQL or storage.
 *
 * The wire itself is four bytes of length and a JSON body. That is small enough
 * to reimplement in any language and strict enough that a reader never has to
 * guess where a frame ends.
 */

export { EdgeError, isEdgeError, type EdgeErrorCode, type EdgeErrorHints } from './errors';
export { encodeFrame, FrameDecoder, MAX_FRAME_BYTES } from './framing';
export {
  DEFAULT_QUEUE_SETTINGS,
  resolveEdgeConfig,
  type EdgeConfigInput,
  type EdgeQueueSettings,
  type OverflowPolicy,
} from './config';
export {
  FramedClient,
  type FramedClientOptions,
  type FramedClientReconnectOptions,
  type FramedClientStats,
} from './client';
export {
  FrameFace,
  type FaceReloadOptions,
  type FaceReloadOutcome,
  type FaceStats,
  type FrameFaceOptions,
} from './face';
export {
  FrameHost,
  type FrameCommandPort,
  type FrameCommandRequest,
  type FrameHostOptions,
  type FrameHostStats,
} from './host';
export {
  RaftGroupCommandPort,
  type FrameHealthReport,
  type FrameQuorumHealth,
  type FrameRaftGroup,
  type FrameReplicaCodec,
  type FrameReplicaSurface,
  type FrameRoleReport,
  type FrameSnapshotIntegrityReport,
  type FramePosition,
  type FrameSnapshotReport,
  type FrameWrite,
  type RaftGroupCommandPortOptions,
  type ReadSafetyBarrier,
} from './raftGroupPort';
