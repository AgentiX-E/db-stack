/**
 * Problem documents for the control surface.
 *
 * Every refusal is an RFC 9457 document with a stable `code`. The code is what
 * a client branches on; the title and detail are for the operator. Returning
 * `{ error: "..." }` with a 200 would make a refusal indistinguishable from an
 * answer, which is the failure mode this type exists to prevent.
 */

/** Stable refusal codes the control listener can emit. */
export type ControlProblemCode =
  /** No route matches the request path. */
  | 'E_UNKNOWN_ENDPOINT'
  /** The path exists, the method does not apply to it. */
  | 'E_METHOD_NOT_ALLOWED'
  /** The caller authenticated but lacks the scope the endpoint requires. */
  | 'E_SCOPE_DENIED'
  /** The endpoint requires a principal materialised as a SuperAdmin. */
  | 'E_SUPERADMIN_REQUIRED'
  /** The resource named in the path does not exist on this node. */
  | 'E_NOT_FOUND'
  /** The host did not supply the port this endpoint needs. */
  | 'E_CAPABILITY_GAP'
  /** The host supplied the port, but the subsystem it reads from is not running. */
  | 'E_NOT_READY'
  /** The request body is not the JSON the endpoint accepts. */
  | 'E_PROTOCOL'
  /** The request conflicts with state the node already holds. */
  | 'E_CONFLICT'
  /** The request body exceeded the configured limit. */
  | 'E_REQUEST_TOO_LARGE'
  /** The endpoint's own handler threw. */
  | 'E_HANDLER_FAILED';

/** An RFC 9457 problem document, narrowed to the fields this surface uses. */
export interface ControlProblem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: ControlProblemCode;
  readonly detail: string;
  readonly instance?: string;
}

const TITLES: Record<ControlProblemCode, string> = {
  E_UNKNOWN_ENDPOINT: 'Unknown endpoint',
  E_METHOD_NOT_ALLOWED: 'Method not allowed',
  E_SCOPE_DENIED: 'Insufficient scope',
  E_SUPERADMIN_REQUIRED: 'SuperAdmin required',
  E_NOT_FOUND: 'Resource not found',
  E_CAPABILITY_GAP: 'Capability not registered',
  E_NOT_READY: 'Subsystem not running',
  E_PROTOCOL: 'Malformed request',
  E_CONFLICT: 'Conflict with current state',
  E_REQUEST_TOO_LARGE: 'Request body too large',
  E_HANDLER_FAILED: 'Handler failed',
};

/** Build a problem document; `status` is the HTTP status it must be sent with. */
export function problem(code: ControlProblemCode, status: number, detail: string, instance?: string): ControlProblem {
  const document: ControlProblem = { type: 'about:blank', title: TITLES[code], status, code, detail };
  return instance === undefined ? document : { ...document, instance };
}

/** Whether a value is a problem document, for handlers that forward one. */
export function isControlProblem(value: unknown): value is ControlProblem {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<ControlProblem>;
  return (
    typeof candidate.code === 'string' &&
    typeof candidate.status === 'number' &&
    typeof candidate.title === 'string' &&
    typeof candidate.detail === 'string'
  );
}
