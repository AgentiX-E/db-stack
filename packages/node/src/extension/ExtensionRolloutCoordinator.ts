/**
 * IT-396 — cross-node confirmation for an extension rollout.
 *
 * A rollout advances only after the nodes named in its target have reported
 * whether the new version loaded on them. The default coordinator is an
 * in-process ledger; a host with several nodes injects its own implementation
 * of `IExtensionRolloutCoordinator` backed by whatever shared state it already
 * runs (a Raft group, a database table, a queue) so every node reads the same
 * confirmations before promoting.
 *
 * Policies are deliberately small: `all` requires every node to confirm, and
 * `quorum` requires a strict majority. A report that makes the target
 * impossible moves the rollout to `failed`; a closed or promoted rollout
 * refuses further reports instead of rewriting history.
 *
 * @module @agentix-e/db-node/extension
 */

/** How many node confirmations a rollout needs before it may be promoted. */
export type ExtensionRolloutPolicy = 'all' | 'quorum';

/** The nodes and version one rollout is collecting confirmations for. */
export interface ExtensionRolloutTarget {
  readonly slotId: string;
  readonly version: string;
  readonly nodes: readonly string[];
  readonly policy?: ExtensionRolloutPolicy;
}

/** What one node reports about loading the target version. */
export interface ExtensionRolloutReport {
  readonly nodeId: string;
  readonly ok: boolean;
  readonly reason?: string;
}

/** Lifecycle of one rollout confirmation ledger entry. */
export type ExtensionRolloutPhase = 'collecting' | 'ready' | 'promoted' | 'failed';

/** One node that reported the target version could not load. */
export interface ExtensionRolloutFailure {
  readonly nodeId: string;
  readonly reason?: string;
}

/** The current answer for one rollout target. */
export interface ExtensionRolloutVerdict {
  readonly slotId: string;
  readonly version: string;
  readonly policy: ExtensionRolloutPolicy;
  readonly phase: ExtensionRolloutPhase;
  readonly nodes: readonly string[];
  readonly confirmed: readonly string[];
  readonly failed: readonly ExtensionRolloutFailure[];
  readonly missing: readonly string[];
  readonly ready: boolean;
  readonly reason?: string;
}

/** The coordination boundary the lifecycle manager uses; a host may replace it. */
export interface IExtensionRolloutCoordinator {
  open(target: ExtensionRolloutTarget): ExtensionRolloutVerdict;
  report(slotId: string, version: string, nodeId: string, ok: boolean, reason?: string): ExtensionRolloutVerdict;
  verdict(slotId: string, version: string): ExtensionRolloutVerdict | null;
  promote(slotId: string, version: string): ExtensionRolloutVerdict;
  fail(slotId: string, version: string, reason: string): ExtensionRolloutVerdict;
  close(slotId: string, version: string): void;
  list(): readonly ExtensionRolloutVerdict[];
}

/** Why a rollout target or report was refused. */
export type ExtensionRolloutErrorCode =
  | 'E_ROLLOUT_INVALID_TARGET'
  | 'E_ROLLOUT_DUPLICATE'
  | 'E_ROLLOUT_UNKNOWN'
  | 'E_ROLLOUT_NODE_UNKNOWN'
  | 'E_ROLLOUT_CLOSED'
  | 'E_ROLLOUT_NOT_READY';

/** A coordinator refusal, named by code. */
export class ExtensionRolloutError extends Error {
  readonly code: ExtensionRolloutErrorCode;

  constructor(code: ExtensionRolloutErrorCode, message: string) {
    super(message);
    this.name = 'ExtensionRolloutError';
    this.code = code;
  }
}

interface RolloutState {
  readonly slotId: string;
  readonly version: string;
  readonly policy: ExtensionRolloutPolicy;
  readonly nodes: readonly string[];
  readonly reports: Map<string, { readonly ok: boolean; readonly reason?: string }>;
  phase: ExtensionRolloutPhase;
  reason?: string;
}

function keyOf(slotId: string, version: string): string {
  return `${slotId}\u0000${version}`;
}

function requiredConfirmations(policy: ExtensionRolloutPolicy, nodeCount: number): number {
  return policy === 'all' ? nodeCount : Math.floor(nodeCount / 2) + 1;
}

/**
 * In-process rollout confirmation ledger.
 *
 * Single-node hosts can use it directly; multi-node hosts replace it through
 * `IExtensionRolloutCoordinator` when confirmations must cross processes.
 */
export class ExtensionRolloutCoordinator implements IExtensionRolloutCoordinator {
  private readonly rollouts = new Map<string, RolloutState>();

  private snapshot(state: RolloutState): ExtensionRolloutVerdict {
    const confirmed: string[] = [];
    const failed: ExtensionRolloutFailure[] = [];
    const missing: string[] = [];
    for (const nodeId of state.nodes) {
      const report = state.reports.get(nodeId);
      if (report === undefined) missing.push(nodeId);
      else if (report.ok) confirmed.push(nodeId);
      else failed.push({ nodeId, ...('reason' in report ? { reason: report.reason } : {}) });
    }
    return {
      slotId: state.slotId,
      version: state.version,
      policy: state.policy,
      phase: state.phase,
      nodes: [...state.nodes],
      confirmed,
      failed,
      missing,
      ready: state.phase === 'ready' || state.phase === 'promoted',
      ...(state.reason === undefined ? {} : { reason: state.reason }),
    };
  }

  private stateOf(slotId: string, version: string): RolloutState {
    const state = this.rollouts.get(keyOf(slotId, version));
    if (state === undefined) {
      throw new ExtensionRolloutError(
        'E_ROLLOUT_UNKNOWN',
        `no rollout confirmation is open for "${slotId}@${version}"`,
      );
    }
    return state;
  }

  open(target: ExtensionRolloutTarget): ExtensionRolloutVerdict {
    const { slotId, version } = target;
    if (target.nodes.length === 0) {
      throw new ExtensionRolloutError('E_ROLLOUT_INVALID_TARGET', 'a rollout target needs at least one node');
    }
    if (new Set(target.nodes).size !== target.nodes.length) {
      throw new ExtensionRolloutError('E_ROLLOUT_INVALID_TARGET', 'a rollout target lists a node twice');
    }
    const key = keyOf(slotId, version);
    if (this.rollouts.has(key)) {
      throw new ExtensionRolloutError('E_ROLLOUT_DUPLICATE', `a rollout for "${slotId}@${version}" is already open`);
    }
    const state: RolloutState = {
      slotId,
      version,
      policy: target.policy ?? 'all',
      nodes: [...target.nodes],
      reports: new Map(),
      phase: 'collecting',
    };
    this.rollouts.set(key, state);
    return this.snapshot(state);
  }

  report(slotId: string, version: string, nodeId: string, ok: boolean, reason?: string): ExtensionRolloutVerdict {
    const state = this.stateOf(slotId, version);
    if (state.phase === 'promoted' || state.phase === 'failed') {
      throw new ExtensionRolloutError(
        'E_ROLLOUT_CLOSED',
        `the rollout for "${slotId}@${version}" is already ${state.phase}`,
      );
    }
    if (!state.nodes.includes(nodeId)) {
      throw new ExtensionRolloutError(
        'E_ROLLOUT_NODE_UNKNOWN',
        `node "${nodeId}" is not a target of "${slotId}@${version}"`,
      );
    }
    const report: { ok: boolean; reason?: string } = { ok };
    if (reason !== undefined) report.reason = reason;
    state.reports.set(nodeId, report);
    const required = requiredConfirmations(state.policy, state.nodes.length);
    const confirmed = state.nodes.filter((node) => state.reports.get(node)?.ok === true).length;
    // A refusal cannot be undone: the node stays unable to confirm what it refused.
    const failures = state.nodes.filter((node) => {
      const entry = state.reports.get(node);
      return entry !== undefined && !entry.ok;
    }).length;
    if (confirmed >= required) state.phase = 'ready';
    else if (state.nodes.length - failures < required) state.phase = 'failed';
    else state.phase = 'collecting';
    return this.snapshot(state);
  }

  verdict(slotId: string, version: string): ExtensionRolloutVerdict | null {
    const state = this.rollouts.get(keyOf(slotId, version));
    return state === undefined ? null : this.snapshot(state);
  }

  promote(slotId: string, version: string): ExtensionRolloutVerdict {
    const state = this.stateOf(slotId, version);
    if (state.phase === 'promoted') return this.snapshot(state);
    if (state.phase !== 'ready') {
      throw new ExtensionRolloutError(
        'E_ROLLOUT_NOT_READY',
        `the rollout for "${slotId}@${version}" is ${state.phase}, not ready to promote`,
      );
    }
    state.phase = 'promoted';
    return this.snapshot(state);
  }

  fail(slotId: string, version: string, reason: string): ExtensionRolloutVerdict {
    const state = this.stateOf(slotId, version);
    if (state.phase === 'promoted') {
      throw new ExtensionRolloutError('E_ROLLOUT_CLOSED', `the rollout for "${slotId}@${version}" is already promoted`);
    }
    state.phase = 'failed';
    state.reason = reason;
    return this.snapshot(state);
  }

  close(slotId: string, version: string): void {
    this.rollouts.delete(keyOf(slotId, version));
  }

  list(): readonly ExtensionRolloutVerdict[] {
    return [...this.rollouts.values()].map((state) => this.snapshot(state));
  }
}
