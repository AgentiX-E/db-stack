/**
 * AdaptiveElectionTimeout — G4: Dynamic election timeout based on RTT
 *
 * Standard Raft uses a fixed election timeout. In real-world deployments,
 * network latency varies. This implementation dynamically adjusts the
 * election timeout based on moving average RTT measurements.
 *
 * Algorithm:
 *  1. Collect RTT samples from each gossip round
 *  2. Maintain a sliding window of the last N RTT samples
 *  3. Calculate moving average RTT
 *  4. Apply multiplier to derive recommended election tick
 *  5. Clamp within [minTick, maxTick] bounds
 *
 * Integration:
 *  - RaftGroupManager calls getRecommendedTick() to get the dynamic tick
 *  - If the tick changes, the RaftGroup node is notified
 *  - This is independent of the election jitter (which adds randomness)
 */

import { AdaptiveElectionConfig, DEFAULT_ADAPTIVE_ELECTION_CONFIG } from '../../interfaces/types';

import pino from 'pino';
import { resolveLogLevel } from '../../observability/logLevel';
const logger = pino({ level: resolveLogLevel() });

export class AdaptiveElectionTimeout {
  private config: AdaptiveElectionConfig;
  private rttSamples: number[] = [];
  private currentTick: number;
  private recalcTimer: ReturnType<typeof setInterval> | null = null;
  private onChange?: (newTick: number, oldTick: number) => void;

  constructor(config?: Partial<AdaptiveElectionConfig>, onChange?: (newTick: number, oldTick: number) => void) {
    this.config = { ...DEFAULT_ADAPTIVE_ELECTION_CONFIG, ...config };
    // The written interface (src/interfaces/types.ts) declares `multiplier`
    // and `windowSize` as the canonical fields and `rttMultiplier` /
    // `rttSampleWindow` as compatibility aliases. Honour both: an explicitly
    // supplied alias wins, otherwise the canonical field seeds it. This keeps
    // every alias-based caller working while making the documented fields
    // actually drive the algorithm.
    if (this.config.rttMultiplier === undefined && config?.multiplier !== undefined) {
      this.config.rttMultiplier = config.multiplier;
    }
    if (this.config.rttSampleWindow === undefined && config?.windowSize !== undefined) {
      this.config.rttSampleWindow = config.windowSize;
    }
    this.currentTick = this.config.baseElectionTick;
    this.onChange = onChange;
  }

  /**
   * Start the periodic recalculation timer. An explicit `enabled: false` is a
   * real opt-out: no timer is installed and the recommended tick stays put.
   */
  start(): void {
    if (this.recalcTimer || !this.config.enabled) return;
    this.recalcTimer = setInterval(() => this.recalculate(), this.config.recalculationIntervalMs);
  }

  /**
   * Stop the recalculation timer.
   */
  stop(): void {
    if (this.recalcTimer) {
      clearInterval(this.recalcTimer);
      this.recalcTimer = null;
    }
  }

  /**
   * Record an RTT sample (in ms).
   * Updates the sliding window.
   */
  recordRtt(rttMs: number): void {
    this.rttSamples.push(rttMs);
    if (this.rttSamples.length > (this.config.rttSampleWindow ?? 10)) {
      this.rttSamples.shift();
    }
  }

  /**
   * Get the moving average RTT.
   */
  getAvgRtt(): number {
    if (this.rttSamples.length === 0) return 0;
    return this.rttSamples.reduce((a, b) => a + b, 0) / this.rttSamples.length;
  }

  /**
   * Get the current recommended election tick.
   */
  getRecommendedTick(): number {
    return this.currentTick;
  }

  /**
   * Get the current configuration.
   */
  getConfig(): AdaptiveElectionConfig {
    return { ...this.config };
  }

  /**
   * Update configuration at runtime.
   */
  setConfig(config: Partial<AdaptiveElectionConfig>): void {
    if (config.enabled !== undefined) {
      this.config.enabled = config.enabled;
      // Turning the feature off mid-flight must also stop the running timer;
      // turning it back on leaves it to the next start() call.
      if (!config.enabled) this.stop();
    }
    if (config.baseElectionTick !== undefined) this.config.baseElectionTick = config.baseElectionTick;
    // An explicit alias takes precedence; the canonical field is the fallback,
    // mirroring the constructor so both names keep working after construction.
    const multiplier = config.rttMultiplier ?? config.multiplier;
    if (multiplier !== undefined) this.config.rttMultiplier = Math.max(1, multiplier);
    if (config.minTick !== undefined) this.config.minTick = Math.max(1, config.minTick);
    if (config.maxTick !== undefined) this.config.maxTick = Math.max(this.config.minTick, config.maxTick);
    const window = config.rttSampleWindow ?? config.windowSize;
    if (window !== undefined) this.config.rttSampleWindow = Math.max(2, window);
  }

  /**
   * Recalculate the election tick based on the RTT samples collected so far.
   *
   * Public API (see docs/api-reference.md): operators and the periodic timer
   * both drive the same recomputation on demand.
   */
  recalculate(): void {
    const avgRtt = this.getAvgRtt();
    if (avgRtt <= 0) return;

    // Convert RTT to tick count: RTT / tickInterval * multiplier
    const tickMs = this.config.tickIntervalMs ?? 10;
    const rttInTicks = avgRtt / tickMs;
    const recommended = Math.round(rttInTicks * (this.config.rttMultiplier ?? 2));

    // Clamp within bounds
    const newTick = Math.max(this.config.minTick, Math.min(this.config.maxTick, recommended));

    if (newTick !== this.currentTick) {
      const oldTick = this.currentTick;
      this.currentTick = newTick;
      logger.info(
        `[AdaptiveElection] Tick changed: ${oldTick} → ${newTick} ` +
          `(avgRTT=${avgRtt.toFixed(1)}ms, multiplier=${this.config.rttMultiplier})`,
      );
      this.onChange?.(newTick, oldTick);
    }
  }

  getSampleCount(): number {
    return this.rttSamples.length;
  }
}
