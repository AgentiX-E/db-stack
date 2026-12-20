/**
 * LeaderTransferHandler — R3: Graceful leadership transfer
 *
 * Implements the LeaderTransfer RPC as specified in the Raft paper (§8 —
 * Cluster Membership Changes) and extended in etcd Raft.
 *
 * The protocol:
 *   1. Leader confirms target is up-to-date (matchIndex ≈ commitIndex)
 *   2. Leader sends a TimeoutNow message to the target node
 *   3. Target immediately starts an election (no election timeout delay)
 *   4. Target wins the election (since it's up-to-date and other nodes
 *      haven't started their own elections)
 *   5. Original leader steps down when it discovers the new term
 *
 * The LeaderTransferHandler wraps the @agentix-e/db-raft-core's transferLeadership
 * with additional safety checks and fallback mechanisms:
 *   - Pre-transfer no-op entry to ensure safety
 *   - TimeoutNow-based immediate election
 *   - Campaign-based fallback when transferLeadership is unavailable
 */

import { LeaderTransferResult } from '../../interfaces/types';

import pino from 'pino';
import { getErrorMessage } from '../helpers/errorUtils';
import { resolveLogLevel } from '../../observability/logLevel';
const logger = pino({ level: resolveLogLevel() });

// ──────────────────────────────────────────
//  Types
// ──────────────────────────────────────────

export interface LeaderTransferHandlerConfig {
  /** Enable leader transfer (default: true). */
  enabled: boolean;
  /** Max time to wait for transfer to complete (ms, default: 10000). */
  timeoutMs: number;
  /** Poll interval for leader change verification (ms, default: 200). */
  pollIntervalMs: number;
  /** Max poll attempts before giving up (default: 30). */
  maxPollAttempts: number;
  /** Whether to append a no-op entry before transfer (default: true). */
  appendNoopEntry: boolean;
  /**
   * Optional source of the target's replication progress. When supplied, the
   * handler confirms the target is up-to-date (matchIndex ≈ commitIndex)
   * before any side effect, as the protocol requires. Returning null or a
   * lagging target fails the transfer closed. When omitted, the historical
   * best-effort path is preserved for callers without progress visibility.
   */
  getTargetProgress?: (targetNodeId: string) => Promise<{ matchIndex: number; commitIndex: number } | null>;
  /** Allowed lag (commit - match) that still counts as up-to-date (default: 0). */
  allowedLag?: number;
}

const DEFAULT_CONFIG: LeaderTransferHandlerConfig = {
  enabled: true,
  timeoutMs: 10_000,
  pollIntervalMs: 200,
  maxPollAttempts: 30,
  appendNoopEntry: true,
};

// ──────────────────────────────────────────
//  LeaderTransferHandler
// ──────────────────────────────────────────

export class LeaderTransferHandler {
  private config: LeaderTransferHandlerConfig;
  /** True if a transfer is currently in progress. */
  private transferInProgress: boolean = false;

  constructor(config?: Partial<LeaderTransferHandlerConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Check if a transfer is in progress.
   */
  isTransferInProgress(): boolean {
    return this.transferInProgress;
  }

  /**
   * Transfer leadership to a target node.
   *
   * @param raftNode — The underlying @agentix-e/db-raft-core RaftNode instance
   * @param currentLeaderId — Current leader's node ID
   * @param targetNodeId — Target node ID to transfer to
   * @param proposeFn — Function to propose a no-op entry (pre-transfer safety)
   * @param getLeaderFn — Function to get current leader ID
   * @param isLeaderFn — Function to check if local node is leader
   * @returns LeaderTransferResult
   */
  async transfer(
    raftNode: any,
    currentLeaderId: number | string,
    targetNodeId: string,
    proposeFn: () => Promise<{ index: string; term: string }>,
    getLeaderFn: () => Promise<number | null>,
    isLeaderFn: () => Promise<boolean>,
  ): Promise<LeaderTransferResult> {
    // IT-145 D3: `enabled` is documented as "Enable leader transfer" but was
    // never read — a handler built with enabled:false still proposed a no-op,
    // called transferLeadership and started an election. Honour the flag by
    // name before any side effect.
    if (!this.config.enabled) {
      return {
        success: false,
        newLeader: undefined,
        durationMs: 0,
        error: 'Leader transfer is disabled',
      };
    }

    if (this.transferInProgress) {
      return {
        success: false,
        newLeader: undefined,
        durationMs: 0,
        error: 'A leader transfer is already in progress',
      };
    }

    if (!(await isLeaderFn())) {
      return {
        success: false,
        newLeader: undefined,
        durationMs: 0,
        error: 'Only the leader can transfer leadership',
      };
    }

    const startTime = Date.now();
    this.transferInProgress = true;

    try {
      // Step 0 (contract step 1): confirm the target is up-to-date before any
      // side effect. When a progress source is available, a lagging or unknown
      // target is refused outright — starting an election on a target that has
      // not committed the leader's log is exactly the availability wobble this
      // check exists to prevent. Fail closed here, without the campaign
      // fallback below (which is for transport-level failures, not eligibility).
      if (this.config.getTargetProgress) {
        const progress = await this.config.getTargetProgress(targetNodeId);
        const allowedLag = this.config.allowedLag ?? 0;
        const upToDate = progress !== null && progress.matchIndex >= progress.commitIndex - allowedLag;
        if (!upToDate) {
          this.transferInProgress = false;
          return {
            success: false,
            newLeader: undefined,
            durationMs: Date.now() - startTime,
            error:
              progress === null
                ? 'Cannot confirm target is up-to-date: progress unknown'
                : `Target is not up-to-date (lagging): matchIndex ${progress.matchIndex} < commitIndex ${progress.commitIndex}`,
          };
        }
      }

      // Step 1: Append a no-op entry to ensure all prior entries are committed
      if (this.config.appendNoopEntry) {
        try {
          await proposeFn();
        } catch (err: unknown) {
          logger.warn(`[LeaderTransfer] No-op entry failed (non-fatal): ${getErrorMessage(err)}`);
        }
      }

      // Step 2: Send TimeoutNow via @agentix-e/db-raft-core's transferLeadership
      if (raftNode && typeof raftNode.transferLeadership === 'function') {
        const targetId = Number(targetNodeId);
        await raftNode.transferLeadership(targetId, this.config.timeoutMs);
      } else {
        // Fallback: step a TimeoutNow message (MsgTimeoutNow = type 13)
        await this.sendTimeoutNow(raftNode, targetNodeId);
      }

      // Step 3: Wait for leadership change
      const result = await this.waitForNewLeader(currentLeaderId, getLeaderFn, startTime);

      this.transferInProgress = false;
      return result;
    } catch (err: any) {
      this.transferInProgress = false;
      const durationMs = Date.now() - startTime;

      // Try campaign-based fallback
      if (raftNode && typeof raftNode.stepDown === 'function') {
        logger.info('[LeaderTransfer] Trying campaign-based fallback');
        try {
          await raftNode.stepDown(this.config.timeoutMs);
          const result = await this.waitForNewLeader(currentLeaderId, getLeaderFn, startTime);
          if (result.success) return result;
        } catch {
          // Fallback also failed
        }
      }

      return {
        success: false,
        newLeader: undefined,
        durationMs,
        error: `Leadership transfer failed: ${getErrorMessage(err)}`,
      };
    }
  }

  /**
   * Send a TimeoutNow message to the target node via @agentix-e/db-raft-core step().
   * TimeoutNow = MsgType 13 in tikv/raft-rs.
   */
  private async sendTimeoutNow(raftNode: any, targetNodeId: string): Promise<void> {
    if (raftNode && typeof raftNode.step === 'function') {
      raftNode.step({
        msgType: 13,
        to: Number(targetNodeId),
        from: Number(raftNode.id),
      });
    }
  }

  /**
   * Wait for the new leader to be elected.
   *
   * @param currentLeaderId — The previous leader's ID
   * @param getLeaderFn — Function to poll for leader
   * @param startTime — Transfer start time
   * @returns LeaderTransferResult
   */
  private async waitForNewLeader(
    currentLeaderId: number | string,
    getLeaderFn: () => Promise<number | null>,
    startTime: number,
  ): Promise<LeaderTransferResult> {
    const currentLeader = Number(currentLeaderId);

    for (let i = 0; i < this.config.maxPollAttempts; i++) {
      // The wait is bounded by the wall clock, not only by the poll budget:
      // a target that cannot win must not freeze the group for the full poll
      // count when timeoutMs says to give up sooner.
      const remainingMs = startTime + this.config.timeoutMs - Date.now();
      if (remainingMs <= 0) break;
      const newLeader = await getLeaderFn();
      if (newLeader !== null && newLeader !== currentLeader) {
        const durationMs = Date.now() - startTime;
        return {
          success: true,
          newLeader: String(newLeader),
          durationMs,
        };
      }
      // Never sleep past the deadline, even if the poll interval is larger.
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.config.pollIntervalMs, remainingMs)));
    }

    // Timeout — leadership didn't change
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      newLeader: undefined,
      durationMs,
      error: 'Timed out waiting for new leader',
    };
  }

  /**
   * Reset transfer state.
   */
  reset(): void {
    this.transferInProgress = false;
  }

  /** Get current config. */
  getConfig(): LeaderTransferHandlerConfig {
    return { ...this.config };
  }

  /** Update config at runtime. */
  setConfig(config: Partial<LeaderTransferHandlerConfig>): void {
    Object.assign(this.config, config);
  }
}
