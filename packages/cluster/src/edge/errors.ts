/**
 * Named edge errors.
 *
 * Every refusal an access face can produce is one of these codes. The reason is
 * operational, not stylistic: a caller that receives `E_NOT_LEADER` plus a
 * `leaderPort` can retry somewhere useful, while a caller that receives
 * `Error: request failed` can only page a human. The set is closed — a new
 * failure mode gets a new code, and adding one is a deliberate act.
 *
 * `EdgeError` carries hints (the leader's port and id) as separate fields
 * rather than folded into the message, because they are machine-readable
 * routing information; a peer must be able to follow them without parsing text.
 */

/** Every reason an edge operation can be refused. Wire values, not free text. */
export type EdgeErrorCode =
  /** The state owner is not reachable: refused socket, reset connection, exhausted retries. */
  | 'E_UPSTREAM_UNAVAILABLE'
  /** This upstream is not the leader; `leaderPort` names where to go instead. */
  | 'E_NOT_LEADER'
  /** No majority answered, so the entry was not committed. */
  | 'E_QUORUM_UNAVAILABLE'
  /** The face's in-flight window and its queue are both full. */
  | 'E_PIPELINE_FULL'
  /** The face's own catch-all: an unexpected fault, still answered. */
  | 'E_FACE_FAULT'
  /** The face is draining and no longer admitting new work. */
  | 'E_FACE_DRAINING'
  /** The host has no handler for the command. */
  | 'E_UNKNOWN_COMMAND'
  /** Two settings that must agree do not. */
  | 'E_CONFIG_INCONSISTENT'
  /** The request did not complete inside its deadline. */
  | 'E_TIMEOUT'
  /** The frame is larger than the protocol ceiling. */
  | 'E_FRAME_TOO_LARGE'
  /** The bytes were not a frame this version understands. */
  | 'E_PROTOCOL'
  /** A command handler threw something that was not an `EdgeError`. */
  | 'E_COMMAND_FAILED'
  // Read-safety refusals. These mirror `FollowerReadRejectReason` in
  // `multiraft/`: a verdict that refuses on the state owner's side has to be
  // expressible on the wire, or the face would have to invent a coarser code for
  // a decision it did not make.
  | 'E_FOLLOWER_BEHIND'
  | 'E_QUORUM_UNCONFIRMED'
  | 'E_STALE_BOUND_EXCEEDED'
  | 'E_NO_CLOSED_TS'
  | 'E_CAPABILITY_GAP';

/** Machine-readable routing hints that travel beside the code. */
export interface EdgeErrorHints {
  /** Port of the node that does hold leadership, when the sender knows it. */
  readonly leaderPort?: number;
  /** Id of that node, for logs and for matching against a topology. */
  readonly leaderId?: string;
}

/** An error with a wire code and optional routing hints. */
export class EdgeError extends Error {
  readonly code: EdgeErrorCode;
  readonly hints: EdgeErrorHints;

  constructor(code: EdgeErrorCode, detail: string, hints: EdgeErrorHints = {}) {
    super(detail);
    this.name = 'EdgeError';
    this.code = code;
    this.hints = hints;
  }
}

/** Narrowing helper for `catch` blocks, which receive `unknown`. */
export function isEdgeError(value: unknown): value is EdgeError {
  return value instanceof EdgeError;
}

/**
 * Coerce anything a handler threw into an `EdgeError`.
 *
 * An `EdgeError` passes through untouched; anything else becomes `fallback`
 * (by default `E_COMMAND_FAILED`) with its message preserved, because losing the
 * message is the difference between a diagnosable refusal and a shrug. A caller
 * that owns a more specific catch-all — the face uses `E_FACE_FAULT` — supplies
 * its own code rather than duplicating the coercion.
 */
export function asEdgeError(value: unknown, fallback: EdgeErrorCode = 'E_COMMAND_FAILED'): EdgeError {
  if (isEdgeError(value)) return value;
  const detail = value instanceof Error ? value.message : String(value);
  return new EdgeError(fallback, detail);
}

/** The `ok:false` half of a response frame. */
export interface FrameErrorResponse {
  readonly id: unknown;
  readonly ok: false;
  readonly error: EdgeErrorCode;
  readonly detail: string;
  readonly leaderPort?: number;
  readonly leaderId?: string;
}

/** Render an error as the response frame a peer expects. */
export function toErrorFrame(id: unknown, error: EdgeError): FrameErrorResponse {
  const frame: {
    id: unknown;
    ok: false;
    error: EdgeErrorCode;
    detail: string;
    leaderPort?: number;
    leaderId?: string;
  } = { id, ok: false, error: error.code, detail: error.message };
  if (error.hints.leaderPort !== undefined) frame.leaderPort = error.hints.leaderPort;
  if (error.hints.leaderId !== undefined) frame.leaderId = error.hints.leaderId;
  return frame;
}
