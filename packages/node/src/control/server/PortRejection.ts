/**
 * The exception a host port uses to blame the caller.
 *
 * A port is the boundary between the control plane and whatever answers behind
 * it — an audit store, a configuration watcher, an engine. Most ways a port can
 * fail belong to the node: the disk filled up, the engine went away, a file
 * handle was revoked. Those become `500 E_HANDLER_FAILED` and should page
 * somebody.
 *
 * One way does not. A port that has to *decode* a value the caller supplied — an
 * audit cursor, for example — can discover that the value is not one it ever
 * issued. That is the caller's mistake, and reporting it as a server failure is
 * wrong in three separate ways:
 *
 *   - the client retries the same request, because a 5xx reads as transient;
 *   - the 5xx counter and every alert built on it fires for a typo;
 *   - an operator reading the node's error rate cannot tell a bad client from a
 *     sick node, which is the one distinction the error rate exists to make.
 *
 * ## Why a class and not a status field
 *
 * The mapping keys on `instanceof`, not on a `status` property. A duck-typed
 * check would let any thrown object that happens to carry `status: 400` become a
 * 400 — including an engine client's error, whose status is about *its* upstream
 * and not about this request. Only a port that deliberately raises this class is
 * saying "the blame is the caller's", and the type is the way it says so.
 *
 * ## What it does not do
 *
 * It carries no HTTP status and no problem code of its own. Both are decided at
 * the listener: `PortRejectionError` means `400 E_PROTOCOL` today, and if a
 * future refusal needs `409` the listener decides that without every port
 * learning about HTTP.
 *
 * @module @agentix-e/db-node/control
 */

/**
 * Raised by a port when the request it was handed is not one it can answer.
 *
 * The message is the `detail` of the resulting problem document, so it must be
 * a sentence about the request, quoting the offending value. It never includes
 * a stack trace, a file path or anything else that describes this process: the
 * audience is the caller, who cannot act on any of it.
 */
export class PortRejectionError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'PortRejectionError';
  }
}

/**
 * Raised by a port when the request is well formed but conflicts with state the
 * node already holds — a second upgrade plan while one is in flight.
 *
 * A separate class from `PortRejectionError` because the status differs: replaying
 * the request unchanged cannot succeed, so `400` would invite the caller to fix
 * the body instead of waiting for the current operation to finish. The listener
 * answers `409 E_CONFLICT` and the message says what is in the way.
 */
export class PortConflictError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'PortConflictError';
  }
}
