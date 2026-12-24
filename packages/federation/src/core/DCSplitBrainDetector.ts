/**
 * DCSplitBrainDetector — Detects and recovers from DC-level split-brain.
 *
 * During a network partition, two DCs may independently accept writes
 * and elect leaders. When the partition heals, inconsistent states
 * merge via ConflictResolver, but the cluster also needs to:
 *   1. Detect that a split-brain occurred
 *   2. Determine which DC's writes should take precedence
 *   3. Rollback or fence the losing DC's entries
 *   4. Notify consumers of the split-brain event
 *
 * Detection mechanism:
 *   - Each DC broadcasts heartbeats with vector clocks
 *   - If a DC's clock diverges from the global view, split-brain
 *   - Recovery: compare HLC chains, choose highest-committed DC as winner
 *
 * Invariants:
 *   MA6 — Split-brain detected within heartbeat-timeout × 3
 *   MA7 — Losing DC fenced before winner's writes propagate
 *   MA8 — No data loss from winning DC
 *   MA9 — Consumers notified of split-brain resolution
 */

import type { IHLCTimestamp } from '../interfaces/hlc/IHLCTimestamp';
import { HLC, compareHLC, makeHLC } from '../hlc/HLC';
import { createMonotonicClock, type MonotonicClock } from './MonotonicClock';
import { EventEmitter } from 'events';

export interface DCHeartbeat {
  dcId: string;
  nodeId: string;
  hlc: { wallTime: number; logical: number; nodeId: string };
  appliedCount: number;
  timestamp: number;
}

export interface SplitBrainEvent {
  detectedAt: number;
  divergedDcs: string[];
  winningDc: string;
  losingDcs: string[];
  conflictCount: number;
  resolution: 'fenced' | 'merged' | 'manual';
}

export interface DCSplitBrainConfig {
  nodeId: string;
  dcId: string;
  hlc: HLC;
  /** How often (ms) to broadcast heartbeats */
  heartbeatIntervalMs?: number;
  /** How many missed heartbeats before declaring split-brain */
  missedHeartbeatThreshold?: number;
  /** Auto-recovery: if true, automatically fence losing DCs */
  autoRecover?: boolean;
  /**
   * Epoch clock for every duration the detector measures: heartbeat silence
   * and the detected-at stamp. Defaults to a monotonic clamp over `Date.now()`,
   * so a backwards wall-clock step cannot hide a silent datacenter. An engine
   * may inject its own epoch source; it is clamped too.
   */
  clock?: MonotonicClock;
}

export class DCSplitBrainDetector {
  private readonly config: Omit<Required<DCSplitBrainConfig>, 'clock'> & { clock: MonotonicClock };
  private readonly hlc: HLC;
  private readonly clock: MonotonicClock;
  private readonly emitter = new EventEmitter();

  /** Last heartbeats received from each DC */
  private readonly remoteHeartbeats = new Map<string, DCHeartbeat>();
  /** DC-level HLC chains for divergence detection */
  private readonly dcHlcChains = new Map<string, { wallTime: number; logical: number }[]>();
  /** Currently detected split-brain events */
  private readonly activeSplitBrains = new Map<string, SplitBrainEvent>();

  private started = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private appliedCount = 0;

  /**
   * Datacenters already reported missing since they last spoke.
   *
   * Without this the expiry scan emitted the same event on every tick for as long
   * as the peer stayed down — a signal that says "still down" in a shape that
   * subscribers treat as "just went down". The recovery is the peer speaking
   * again, which clears the entry.
   */
  private readonly expiredDcs = new Set<string>();

  private readonly maxHlcChainLength = 100;

  constructor(config: DCSplitBrainConfig) {
    this.config = {
      nodeId: config.nodeId,
      dcId: config.dcId,
      hlc: config.hlc,
      heartbeatIntervalMs: config.heartbeatIntervalMs ?? 1000,
      missedHeartbeatThreshold: config.missedHeartbeatThreshold ?? 3,
      autoRecover: config.autoRecover ?? true,
      // Even an injected epoch source is wrapped: the contract promises the
      // clamp applies to a caller-supplied clock too, so a backwards step
      // cannot hide a silent datacenter through the documented seam.
      clock: createMonotonicClock(() => (config.clock ?? { now: Date.now }).now()),
    };
    this.hlc = config.hlc;
    this.clock = this.config.clock;
  }

  start(): void {
    if (this.started) return;

    this.heartbeatTimer = setInterval(() => {
      this.broadcastHeartbeat();
    }, this.config.heartbeatIntervalMs);

    this.started = true;
  }

  stop(): void {
    this.started = false;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.remoteHeartbeats.clear();
    // The chains are evidence, and a stopped detector was told to forget it. They
    // were the one thing this method left behind: a restart followed by a single
    // heartbeat from the local datacenter compared that new frame against chains
    // gathered before the stop, found both sides advancing, and fenced a peer on
    // the strength of history the caller had already discarded. Every other piece
    // of state here is cleared for the same reason, and this one is the piece that
    // decides the verdict.
    this.dcHlcChains.clear();
    this.activeSplitBrains.clear();
    // `expiredDcs` is deliberately not cleared. It is only ever read for a
    // datacenter in `remoteHeartbeats`, which is cleared above, and the arrival
    // path deletes the id before recording a new chain — so an entry left here
    // is a name nothing looks up, and clearing it was a statement about the
    // field rather than about the silence.
    this.emitter.removeAllListeners();
  }

  /** True while the detector is tracking heartbeats. */
  get isRunning(): boolean {
    return this.started;
  }

  /**
   * Register a callback for a datacenter that stopped speaking.
   *
   * Fires once per silence, not once per tick — `HeartbeatProtocol` counts these,
   * and a counter that grows while nothing changes is not a measurement.
   */
  onHeartbeatExpired(callback: (event: { dcId: string; lastSeen: number; silenceMs: number }) => void): () => void {
    this.emitter.on('heartbeat-expired', callback);
    return () => {
      this.emitter.off('heartbeat-expired', callback);
    };
  }

  /**
   * Receive a heartbeat from a remote DC node.
   * MA6: Track heartbeats for split-brain detection.
   *
   * The frame that carries a heartbeat is lossy, so an absent one is data: it is
   * handled by `broadcastHeartbeat`'s expiry scan, not here. This method's job is
   * the arrival side only.
   */
  receiveHeartbeat(heartbeat: DCHeartbeat): void {
    if (!this.started) return;

    this.remoteHeartbeats.set(heartbeat.dcId, heartbeat);
    // A datacenter that speaks again is no longer missing, so the next silence is
    // reported as a new event rather than suppressed as a repeat of the old one.
    this.expiredDcs.delete(heartbeat.dcId);

    // Update HLC chain for this DC. The chain opens with the heartbeat that
    // created it, so no entry can precede the first real sample.
    let chain = this.dcHlcChains.get(heartbeat.dcId);
    if (!chain) {
      chain = [{ wallTime: heartbeat.hlc.wallTime, logical: heartbeat.hlc.logical }];
      this.dcHlcChains.set(heartbeat.dcId, chain);
    } else {
      chain.push({
        wallTime: heartbeat.hlc.wallTime,
        logical: heartbeat.hlc.logical,
      });
    }
    // A non-positive delete count removes nothing, so the cap needs no guard.
    chain.splice(0, chain.length - this.maxHlcChainLength);

    // Check for HLC divergence (split-brain signal)
    this.checkDivergence();
  }

  /**
   * Generate and return a local heartbeat for broadcasting.
   */
  generateHeartbeat(): DCHeartbeat {
    const now = this.hlc.now();
    return {
      dcId: this.config.dcId,
      nodeId: this.config.nodeId,
      hlc: {
        wallTime: Number(now.wallTime),
        logical: now.logical,
        nodeId: now.nodeId,
      },
      appliedCount: this.appliedCount,
      timestamp: this.clock.now(),
    };
  }

  /**
   * Record that a local write was applied (increment applied count).
   */
  recordApply(): void {
    this.appliedCount++;
  }

  /**
   * Check for active split-brain.
   * MA6: Split-brain detected within heartbeat-timeout × missedThreshold.
   */
  hasSplitBrain(): boolean {
    return this.activeSplitBrains.size > 0;
  }

  /**
   * Get active split-brain events.
   */
  getActiveSplitBrains(): SplitBrainEvent[] {
    return Array.from(this.activeSplitBrains.values());
  }

  /**
   * Manually resolve a split-brain by designating the winner.
   * MA7: Losing DC fenced immediately on resolution.
   */
  resolveSplitBrain(winningDc: string): SplitBrainEvent | null {
    let resolved: SplitBrainEvent | null = null;

    for (const [, event] of this.activeSplitBrains) {
      if (event.divergedDcs.includes(winningDc)) {
        const losingDcs = event.divergedDcs.filter((d) => d !== winningDc);
        const resolution: SplitBrainEvent = {
          ...event,
          winningDc,
          losingDcs,
          resolution: this.config.autoRecover ? 'fenced' : 'manual',
        };
        this.emitter.emit('split-brain-resolved', resolution);

        // MA7: Remove from active — losing DCs are fenced
        this.activeSplitBrains.delete(winningDc);
        for (const dc of losingDcs) {
          this.activeSplitBrains.delete(dc);
        }

        resolved = resolution;
      }
    }

    return resolved;
  }

  /**
   * Register split-brain detection callback.
   */
  onSplitBrainDetected(callback: (event: SplitBrainEvent) => void): () => void {
    this.emitter.on('split-brain-detected', callback);
    return () => {
      this.emitter.off('split-brain-detected', callback);
    };
  }

  /**
   * Register split-brain resolution callback.
   */
  onSplitBrainResolved(callback: (event: SplitBrainEvent) => void): () => void {
    this.emitter.on('split-brain-resolved', callback);
    return () => {
      this.emitter.off('split-brain-resolved', callback);
    };
  }

  // ── Private ──────────────────────────────────────────────

  private broadcastHeartbeat(): void {
    if (!this.started) return;
    const heartbeat = this.generateHeartbeat();
    this.emitter.emit('heartbeat', heartbeat);

    // Check for expired heartbeats (MA6). A monotonic now keeps the silence
    // duration non-negative across a backwards wall-clock step.
    const now = this.clock.now();
    const timeout = this.config.heartbeatIntervalMs * this.config.missedHeartbeatThreshold;
    for (const [dcId, lastHb] of this.remoteHeartbeats) {
      if (now - lastHb.timestamp > timeout) {
        if (this.expiredDcs.has(dcId)) continue;
        this.expiredDcs.add(dcId);
        this.emitter.emit('heartbeat-expired', {
          dcId,
          lastSeen: lastHb.timestamp,
          silenceMs: now - lastHb.timestamp,
        });
      }
    }
  }

  private checkDivergence(): void {
    const dcIds = Array.from(this.dcHlcChains.keys());
    const divergedDcs = new Set<string>([this.config.dcId]);

    // Compare every unordered pair of distinct DCs for chain divergence
    for (const [index, leftId] of dcIds.entries()) {
      for (const rightId of dcIds.slice(index + 1)) {
        const chainA = this.dcHlcChains.get(leftId)!;
        const chainB = this.dcHlcChains.get(rightId)!;

        if (this.hasChainsDiverged(chainA, chainB)) {
          divergedDcs.add(leftId);
          divergedDcs.add(rightId);
        }
      }
    }

    const divergedList = Array.from(divergedDcs);
    if (divergedList.length >= 2) {
      // Determine winner: the causally latest HLC, compared with the same
      // ordering the rest of the stack uses. `wallTime * 1000 + logical`
      // overflows into the wall-time field once logical passes 999, which
      // lets an older datacenter win a fence and drops the newer one's
      // acknowledged writes (MA8). Compare the full timestamp instead.
      let winningDc = divergedList[0]!;
      // Keep the winning DC's identity alongside its clock: compareHLC's final
      // tiebreak is nodeId, so on a wallTime/logical tie the two sides must carry
      // their *own* dcId or the tiebreak collapses to equality and the first DC
      // in iteration order wins by accident.
      let latest: { wallTime: number; logical: number; dcId: string } | null = null;

      for (const dcId of divergedList) {
        const chain = this.dcHlcChains.get(dcId);
        if (chain) {
          const last = chain[chain.length - 1]!;
          if (
            latest === null ||
            compareHLC(
              makeHLC(BigInt(last.wallTime), last.logical, dcId),
              makeHLC(BigInt(latest.wallTime), latest.logical, latest.dcId),
            ) === 1
          ) {
            latest = { ...last, dcId };
            winningDc = dcId;
          }
        }
      }

      const event: SplitBrainEvent = {
        detectedAt: this.clock.now(),
        divergedDcs: divergedList,
        winningDc,
        losingDcs: divergedList.filter((d) => d !== winningDc),
        conflictCount: Math.abs(divergedList.length - 1),
        resolution: this.config.autoRecover ? 'fenced' : 'manual',
      };

      // Store the event (keyed by winningDc for resolution)
      for (const dc of divergedList) {
        this.activeSplitBrains.set(dc, event);
      }

      this.emitter.emit('split-brain-detected', event);

      // MA9: Auto-recover if configured
      if (this.config.autoRecover) {
        this.resolveSplitBrain(winningDc);
      }
    }
  }

  /**
   * Heuristic: two HLC chains have diverged if both have
   * independent entries that progress their logical clocks.
   * Simplified: check last N entries in A have advancing logical
   * values not seen in B, and vice versa — indicating independent
   * write activity on both sides.
   */
  private hasChainsDiverged(
    chainA: { wallTime: number; logical: number }[],
    chainB: { wallTime: number; logical: number }[],
  ): boolean {
    if (chainA.length < 3 || chainB.length < 3) return false;

    const tailA = chainA.slice(-3);
    const tailB = chainB.slice(-3);

    // Check that chain A has advancing logical counters
    const aProgressing = tailA[0]!.logical < tailA[2]!.logical && tailA[2]!.logical > 0;
    // Check that chain B has advancing logical counters
    const bProgressing = tailB[0]!.logical < tailB[2]!.logical && tailB[2]!.logical > 0;

    // Both chains are independently advancing — split-brain
    return aProgressing && bProgressing;
  }
}
