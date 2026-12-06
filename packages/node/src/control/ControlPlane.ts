/**
 * Control-plane endpoint router.
 *
 * A named, engine-agnostic surface of privileged endpoints over a single
 * consensus-log commit point. The router interprets no command and holds no
 * SQL, driver or connection: it resolves an endpoint, rejects impure payloads
 * lexically, commits one log entry through an injected port, then asks the
 * host to execute the side effect. All capabilities arrive through optional
 * injected ports; a missing port fails closed with a named reason.
 *
 * Idempotency is keyed by `opId`: a duplicate delivery collapses to one commit
 * and one execution, and reusing an `opId` for a different endpoint is a named
 * conflict that produces no new effects.
 */

/** Stable, named refusal reasons for the endpoint surface. */
export type ControlPlaneRejectReason =
  | 'E_CAPABILITY_GAP'
  | 'E_UNKNOWN_ENDPOINT'
  | 'E_ENDPOINT_DISABLED'
  | 'E_INVALID_OP_ID'
  | 'E_OP_ID_CONFLICT'
  | 'E_PLAN_NOT_OPAQUE';

/** A named control endpoint. `enabled` defaults to true. */
export interface ControlEndpoint {
  name: string;
  enabled?: boolean;
}

/** Injected single consensus-log commit point. */
export interface ICommitLog {
  commit(opId: string, endpoint: string): number;
}

/** Injected host executor for the side effect (never called by the router itself). */
export interface IEndpointExecutor {
  execute(endpoint: string, opId: string): void;
}

/** Outcome of dispatching one control operation. */
export interface DispatchResult {
  state: 'committed' | 'duplicate' | 'rejected';
  opId: string;
  endpoint: string;
  commitIndex?: number;
  reason?: ControlPlaneRejectReason;
  detail?: string;
}

/** Execution primitives a decision payload must never carry. */
const FORBIDDEN_KEYS = new Set(['sql', 'driver', 'connection', 'connectionString', 'dsn', 'execute', 'query']);

/** Recursively find the first forbidden key in an opaque payload. */
function findForbidden(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbidden(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) return key;
      const found = findForbidden(child);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

interface CommitRecord {
  endpoint: string;
  index: number;
}

/**
 * Route named control endpoints through one commit point. Pure with respect
 * to engine state: all effects live behind injected ports.
 */
export class ControlPlaneRouter {
  private readonly endpoints = new Map<string, ControlEndpoint>();
  private readonly deliveries = new Map<string, CommitRecord>();
  private readonly commits: Array<{ opId: string; endpoint: string }> = [];

  constructor(
    private readonly log?: ICommitLog,
    private readonly executor?: IEndpointExecutor,
  ) {}

  /** Register a named endpoint. Returns false for a duplicate name. */
  register(endpoint: ControlEndpoint): boolean {
    if (endpoint.name.length === 0) throw new Error('invalid endpoint name');
    if (this.endpoints.has(endpoint.name)) return false;
    this.endpoints.set(endpoint.name, { ...endpoint });
    return true;
  }

  /** Stable insertion-order list of registered endpoint names. */
  list(): string[] {
    return [...this.endpoints.keys()];
  }

  /** Snapshot of committed log entries (a fresh array). */
  commitLog(): Array<{ opId: string; endpoint: string }> {
    return [...this.commits];
  }

  /** Resolve, commit once, then execute. Idempotent by `opId`. */
  dispatch(name: string, opId: string, payload: Record<string, unknown>): DispatchResult {
    const prior = this.deliveries.get(opId);
    if (prior !== undefined) {
      if (prior.endpoint !== name) {
        return this.rejected(opId, name, 'E_OP_ID_CONFLICT', 'opId reused with a different endpoint');
      }
      return { state: 'duplicate', opId, endpoint: name, commitIndex: prior.index };
    }

    if (opId.length === 0) {
      return this.rejected(opId, name, 'E_INVALID_OP_ID', 'opId must not be empty');
    }
    const endpoint = this.endpoints.get(name);
    if (endpoint === undefined) {
      return this.rejected(opId, name, 'E_UNKNOWN_ENDPOINT', `endpoint "${name}" is not registered`);
    }
    if (endpoint.enabled === false) {
      return this.rejected(opId, name, 'E_ENDPOINT_DISABLED', `endpoint "${name}" is disabled`);
    }
    const primitive = findForbidden(payload);
    if (primitive !== undefined) {
      return this.rejected(opId, name, 'E_PLAN_NOT_OPAQUE', `decision payload carries primitive "${primitive}"`);
    }
    if (this.log === undefined) {
      return this.rejected(opId, name, 'E_CAPABILITY_GAP', 'commit log port is not registered');
    }
    if (this.executor === undefined) {
      return this.rejected(opId, name, 'E_CAPABILITY_GAP', 'executor port is not registered');
    }

    const index = this.log.commit(opId, name);
    this.commits.push({ opId, endpoint: name });
    this.executor.execute(name, opId);
    this.deliveries.set(opId, { endpoint: name, index });
    return { state: 'committed', opId, endpoint: name, commitIndex: index };
  }

  private rejected(opId: string, endpoint: string, reason: ControlPlaneRejectReason, detail: string): DispatchResult {
    return { state: 'rejected', opId, endpoint, reason, detail };
  }
}
