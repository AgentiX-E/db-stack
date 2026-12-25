/**
 * IT-394 — One orchestrated rollout exposed as a host-side controller.
 *
 * `RollingUpgradeOrchestrator` validates a plan and runs it. An operator on the
 * control surface needs a small state machine on top: start one plan, read its
 * live status by id, pause, resume and roll back by id, with a refusal when a
 * second plan tries to start while the first is still in flight. This class is
 * that state machine and nothing else — it owns no HTTP and no engine handle.
 *
 * @module @agentix-e/db-node/rollingupgrade/impl/RollingUpgradeController
 */

import type { RollingUpgradePlan, RollingUpgradeStatus, UpgradePhase } from '../interfaces/types.js';
import type { RollingUpgradeOrchestrator } from './RollingUpgradeOrchestrator.js';

export type UpgradeControlErrorCode = 'E_UPGRADE_IN_PROGRESS';

/** A controller refusal an operator can branch on. */
export class UpgradeControlError extends Error {
  constructor(
    readonly code: UpgradeControlErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'UpgradeControlError';
  }
}

interface ActiveRun {
  readonly plan: RollingUpgradePlan;
  readonly startedAt: number;
  done: boolean;
  error?: string;
}

export class RollingUpgradeController {
  private active: ActiveRun | null = null;

  constructor(private readonly orchestrator: RollingUpgradeOrchestrator) {}

  /** Start a plan in the background and return its first status snapshot. */
  start(plan: RollingUpgradePlan): RollingUpgradeStatus {
    if (this.active !== null && !this.active.done) {
      throw new UpgradeControlError(
        'E_UPGRADE_IN_PROGRESS',
        `plan "${this.active.plan.id}" is still running and only one rollout may run per node`,
      );
    }
    const run: ActiveRun = { plan, startedAt: Date.now(), done: false };
    this.active = run;
    // The rejection is captured on the run rather than left unhandled: a plan
    // that fails validation still has to be readable through `get(planId)`.
    void this.orchestrator.execute(plan).then(
      () => {
        run.done = true;
      },
      (error: unknown) => {
        run.done = true;
        run.error = error instanceof Error ? error.message : String(error);
      },
    );
    return this._snapshot(run);
  }

  /** Live status of the named plan, or `null` when this controller has not seen it. */
  get(planId: string): RollingUpgradeStatus | null {
    return this.active === null || this.active.plan.id !== planId ? null : this._snapshot(this.active);
  }

  /** Pause a running plan at its next batch boundary. */
  async pause(planId: string): Promise<RollingUpgradeStatus | null> {
    const run = this._find(planId);
    if (run === null) return null;
    if (!run.done) await this.orchestrator.pause();
    return this._snapshot(run);
  }

  /** Resume a paused plan. */
  async resume(planId: string): Promise<RollingUpgradeStatus | null> {
    const run = this._find(planId);
    if (run === null) return null;
    if (!run.done) await this.orchestrator.resume();
    return this._snapshot(run);
  }

  /** Roll back a plan and return the status after the rollback pass. */
  async rollback(planId: string): Promise<RollingUpgradeStatus | null> {
    const run = this._find(planId);
    if (run === null) return null;
    await this.orchestrator.rollback();
    return this._snapshot(run);
  }

  private _find(planId: string): ActiveRun | null {
    return this.active === null || this.active.plan.id !== planId ? null : this.active;
  }

  private _snapshot(run: ActiveRun): RollingUpgradeStatus {
    const batches = this.orchestrator.getBatches();
    const nodes = batches.flatMap((batch) => batch.nodes);
    const phase: UpgradePhase = run.error === undefined ? this.orchestrator.getPhase() : 'failed';
    const stats = this.orchestrator.getStats();
    const terminal = phase === 'completed' || phase === 'failed' || phase === 'aborted';
    const finished = terminal && stats?.completedAt !== undefined;
    return {
      planId: run.plan.id,
      phase,
      totalNodes: run.plan.nodes.length,
      upgradedNodes: nodes.filter((node) => node.status === 'completed').length,
      failedNodes: nodes.filter((node) => node.status === 'failed').length,
      rolledBackNodes: nodes.filter((node) => node.status === 'rolled_back').length,
      totalBatches: batches.length,
      completedBatches: batches.filter((batch) => batch.status === 'completed').length,
      startedAt: run.startedAt,
      ...(finished ? { completedAt: stats.completedAt, durationMs: stats.durationMs } : {}),
      ...(run.error === undefined ? {} : { error: run.error }),
      batches,
      events: this.orchestrator.getEvents(),
    };
  }
}
