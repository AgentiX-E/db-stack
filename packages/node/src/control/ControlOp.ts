/**
 * Generic control-operation protocol.
 *
 * A single, engine-agnostic protocol for privileged control commands. The
 * processor interprets no command and holds no SQL, driver or connection: the
 * command is an opaque value that the host executes after the protocol commits
 * it. A lexical gate rejects any plan that would carry an execution primitive.
 *
 * Every capability arrives through an optional injected port. A missing port
 * fails closed with a named `E_CAPABILITY_GAP` — control commands never degrade
 * silently to an unsafe apply. Idempotency is keyed by `opId` with a stable
 * fingerprint of the command, so duplicate deliveries collapse to one commit
 * and one materialization against a single consensus-log point.
 */

/** The eleven named lifecycle states, in forward order; `rejected` is terminal. */
export const CONTROL_STATES = [
  'received',
  'validated',
  'token_gate',
  'barrier_gate',
  'conservation_gate',
  'coverage_gate',
  'planned',
  'committed',
  'applied',
  'completed',
  'rejected',
] as const;

export type ControlState = (typeof CONTROL_STATES)[number];

/** Stable, named refusal reasons. */
export type ControlRejectReason =
  | 'E_CAPABILITY_GAP'
  | 'E_PLAN_NOT_OPAQUE'
  | 'E_OP_ID_CONFLICT'
  | 'E_TOKEN_REFUSED'
  | 'E_BARRIER_REFUSED'
  | 'E_CONSERVATION_REFUSED'
  | 'E_COVERAGE_REFUSED';

/** A privileged control command. `command` is opaque to the processor. */
export interface ControlOp {
  opId: string;
  type: string;
  command: Record<string, unknown>;
  targets?: string[];
}

/** Verdict returned by a gate port. Reasons become named refusals. */
export interface GateVerdict {
  passed: boolean;
  reason?: string;
}

/** A single transitions trace entry, for operator inspection. */
export interface ControlStateEvent {
  opId: string;
  from: ControlState;
  to: ControlState;
}

/** The outcome of submitting one control operation. */
export interface ControlReceipt {
  opId: string;
  state: ControlState;
  committedIndex?: number;
  reason?: ControlRejectReason;
  detail?: string;
}

/** Optional host-supplied capabilities. Absence fails closed by name. */
export interface IControlPorts {
  tokenGate?: (op: ControlOp) => GateVerdict;
  barrierGate?: (op: ControlOp) => GateVerdict;
  conservationGate?: (op: ControlOp) => GateVerdict;
  coverageGate?: (op: ControlOp) => GateVerdict;
  commit?: (op: ControlOp) => Promise<{ index: number }>;
  materialize?: (receipt: ControlReceipt) => void;
}

/** Execution primitives that a decision plan must never carry. */
const FORBIDDEN_KEYS = new Set(['sql', 'driver', 'connection', 'connectionString', 'dsn', 'execute', 'query']);

/** Recursively find the first forbidden key in an opaque value. */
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

/** Deterministic fingerprint: stable key order so delivery order cannot matter. */
function fingerprint(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${fingerprint(child)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

interface CachedOp {
  print: string;
  receipt: ControlReceipt;
}

/**
 * Drive control operations through four fixed gates and a single commit point.
 * Pure with respect to engine state: all effects live behind injected ports.
 */
export class ControlOpProcessor {
  private readonly states = new Map<string, ControlState>();
  private readonly cache = new Map<string, CachedOp>();
  private readonly events: ControlStateEvent[] = [];

  constructor(private readonly ports: IControlPorts = {}) {}

  async submit(op: ControlOp): Promise<ControlReceipt> {
    const print = fingerprint(op.command);
    const cached = this.cache.get(op.opId);
    if (cached !== undefined) {
      if (cached.print !== print) {
        // A conflicting re-delivery is refused by name without mutating the
        // original operation's terminal state, trace or cached receipt.
        return {
          opId: op.opId,
          state: cached.receipt.state,
          reason: 'E_OP_ID_CONFLICT',
          detail: 'opId reused with a different command',
        };
      }
      return cached.receipt;
    }

    this.enter(op, 'received');
    const primitive = findForbidden(op.command);
    if (primitive !== undefined) {
      return this.reject(op, 'E_PLAN_NOT_OPAQUE', `decision plan carries primitive "${primitive}"`);
    }
    this.enter(op, 'validated');

    const gates: Array<{
      state: ControlState;
      port: ((op: ControlOp) => GateVerdict) | undefined;
      name: string;
      reason: ControlRejectReason;
    }> = [
      {
        state: 'token_gate',
        port: this.ports.tokenGate,
        name: 'token',
        reason: 'E_TOKEN_REFUSED',
      },
      {
        state: 'barrier_gate',
        port: this.ports.barrierGate,
        name: 'barrier',
        reason: 'E_BARRIER_REFUSED',
      },
      {
        state: 'conservation_gate',
        port: this.ports.conservationGate,
        name: 'conservation',
        reason: 'E_CONSERVATION_REFUSED',
      },
      {
        state: 'coverage_gate',
        port: this.ports.coverageGate,
        name: 'coverage',
        reason: 'E_COVERAGE_REFUSED',
      },
    ];

    for (const gate of gates) {
      this.enter(op, gate.state);
      if (gate.port === undefined) {
        return this.reject(op, 'E_CAPABILITY_GAP', `${gate.name} gate port is not registered`);
      }
      const verdict = gate.port(op);
      if (!verdict.passed) {
        return this.reject(op, gate.reason, verdict.reason ?? `${gate.name} gate refused`);
      }
    }

    this.enter(op, 'planned');
    if (this.ports.commit === undefined) {
      return this.reject(op, 'E_CAPABILITY_GAP', 'commit port is not registered');
    }
    const committed = await this.ports.commit(op);
    this.enter(op, 'committed');
    this.enter(op, 'applied');
    const receipt: ControlReceipt = {
      opId: op.opId,
      state: 'completed',
      committedIndex: committed.index,
    };
    this.enter(op, 'completed');
    this.ports.materialize?.(receipt);
    this.cache.set(op.opId, { print, receipt });
    return receipt;
  }

  /** Inspect the current state of an operation by id. */
  getState(opId: string): ControlState | undefined {
    return this.states.get(opId);
  }

  /** Ordered state-entry trace, for operators and tests. */
  getEvents(): ControlStateEvent[] {
    return [...this.events];
  }

  private enter(op: ControlOp, to: ControlState): void {
    const from = this.states.get(op.opId) ?? to;
    this.states.set(op.opId, to);
    this.events.push({ opId: op.opId, from, to });
  }

  private reject(op: ControlOp, reason: ControlRejectReason, detail: string): ControlReceipt {
    this.enter(op, 'rejected');
    const receipt: ControlReceipt = { opId: op.opId, state: 'rejected', reason, detail };
    this.cache.set(op.opId, { print: fingerprint(op.command), receipt });
    return receipt;
  }
}
