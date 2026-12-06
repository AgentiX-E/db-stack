/**
 * AutoTunerWorker — Production-grade background auto-tuning service.
 *
 * Features:
 *   - Periodic analysis at configurable intervals
 *   - Smoothing: EMA smoothing of raw metrics to reduce oscillation
 *   - Cooldown: skip recommendation if same param was changed recently
 *   - Feedback: tracks whether applied recommendations improved the metric
 *   - Configurable min confidence and learning rate
 *
 * @module @agentix-e/db-node/autotuner/impl
 */

import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';
import type { IAutoTuner } from '../interfaces/index.js';
import type { TuningRecommendation, AutoScalerMetrics } from '../interfaces/types.js';

// ── Config ───────────────────────────────────────────────────

export interface AutoTunerWorkerConfig {
  /** Analysis interval in ms (default: 60s). */
  analysisIntervalMs?: number;
  /** EMA alpha for metric smoothing (0-1, default: 0.3). */
  smoothingAlpha?: number;
  /** Cooldown in ms before re-tuning the same parameter (default: 300s). */
  cooldownMs?: number;
  /** Maximum recommendations per cycle (default: 3). */
  maxRecommendations?: number;
  /** Metric history window (number of samples, default: 10). */
  metricWindowSize?: number;
  /** Minimum confidence to auto-apply a recommendation (default: 0.7). */
  minConfidence?: number;
  /** Epoch source for cooldown durations (wrapped in a monotonic clamp). */
  clock?: MonotonicClock;
}

export interface AppliedRecommendation {
  parameter: string;
  appliedAt: number;
  oldValue: number;
  newValue: number;
  metricBefore: { cpu: number; latency: number; qps: number };
  metricAfter?: { cpu: number; latency: number; qps: number };
}

// ══════════════════════════════════════════════════════════════
//  AutoTunerWorker
// ══════════════════════════════════════════════════════════════

export class AutoTunerWorker {
  readonly name = 'autotuner-worker';

  private readonly tuner: IAutoTuner;
  private readonly config: Required<Omit<AutoTunerWorkerConfig, 'clock'>>;

  /** Smoothed metrics (EMA). */
  private smoothed: AutoScalerMetrics = { cpu: 0, latency: 0, qps: 0 };

  /** Metric history for trend analysis. */
  private metricHistory: AutoScalerMetrics[] = [];

  /** Recently applied recommendations (cooldown tracking). */
  private appliedHistory: AppliedRecommendation[] = [];

  /** Running timer. */
  private timer: ReturnType<typeof setInterval> | null = null;

  /** One clamped domain for the cooldown check and its stamp. */
  private _clock: MonotonicClock | undefined;
  private readonly _clockSource: AutoTunerWorkerConfig['clock'];

  constructor(tuner: IAutoTuner, config?: AutoTunerWorkerConfig) {
    this.tuner = tuner;
    this.config = {
      analysisIntervalMs: config?.analysisIntervalMs ?? 60_000,
      smoothingAlpha: config?.smoothingAlpha ?? 0.3,
      cooldownMs: config?.cooldownMs ?? 300_000,
      maxRecommendations: config?.maxRecommendations ?? 3,
      metricWindowSize: config?.metricWindowSize ?? 10,
      minConfidence: config?.minConfidence ?? 0.7,
    };
    this._clockSource = config?.clock;
  }

  /**
   * Anchor the clamp on the first timing read rather than on construction: the
   * raw clock was previously read at analysis time, and a caller may install
   * a different epoch source in between. Even an injected source is wrapped so
   * it cannot opt out of the clamp.
   */
  private _now(): number {
    if (!this._clock) {
      this._clock = createMonotonicClock(() => (this._clockSource ?? { now: Date.now }).now());
    }
    return this._clock.now();
  }

  // ── Metric smoothing ──────────────────────────────────────

  /**
   * Update raw metrics. Applies EMA smoothing internally.
   * Feed this from your monitoring pipeline.
   */
  feedMetrics(raw: AutoScalerMetrics): void {
    // The smoothed value an analysis sees is the EMA *over the configured
    // window* (docs/autotuner/api/tuning.md). Keep the raw samples bounded by
    // metricWindowSize and recompute the EMA from the oldest retained sample,
    // so a spike older than the window cannot remain in the smoothed value.
    this.metricHistory.push({ ...raw });
    if (this.metricHistory.length > this.config.metricWindowSize) {
      this.metricHistory.shift();
    }

    const alpha = this.config.smoothingAlpha;
    let smoothed = { ...this.metricHistory[0]! };
    for (let i = 1; i < this.metricHistory.length; i++) {
      const sample = this.metricHistory[i]!;
      smoothed = {
        cpu: alpha * sample.cpu + (1 - alpha) * smoothed.cpu,
        latency: alpha * sample.latency + (1 - alpha) * smoothed.latency,
        qps: alpha * sample.qps + (1 - alpha) * smoothed.qps,
      };
    }
    this.smoothed = smoothed;
  }

  /**
   * Get current smoothed metrics.
   */
  getSmoothedMetrics(): AutoScalerMetrics {
    return { ...this.smoothed };
  }

  // ── Background analysis ───────────────────────────────────

  /**
   * Start periodic analysis.
   */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.runAnalysis().catch((err) => {
        console.error('[AutoTunerWorker] Analysis failed:', err);
      });
    }, this.config.analysisIntervalMs);
  }

  /**
   * Stop periodic analysis.
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Run a single analysis cycle.
   */
  async runAnalysis(): Promise<TuningRecommendation[]> {
    const metrics = this.smoothed;
    const raw = await this.tuner.analyze(metrics);

    // Filter by cooldown and confidence
    const now = this._now();
    const applied: TuningRecommendation[] = [];

    for (const rec of raw) {
      if (applied.length >= this.config.maxRecommendations) break;

      // Check cooldown against the MOST RECENT application of this parameter.
      // The cooldown separates a decision from the measurement of that same
      // decision, so the earliest record is irrelevant once the parameter has
      // been tuned again.
      const lastApplied = [...this.appliedHistory].reverse().find((h) => h.parameter === rec.parameter);
      if (lastApplied && now - lastApplied.appliedAt < this.config.cooldownMs) {
        continue;
      }

      // Check confidence
      if (rec.confidence < this.config.minConfidence) {
        continue;
      }

      // Apply
      await this.tuner.apply(rec);

      this.appliedHistory.push({
        parameter: rec.parameter,
        appliedAt: now,
        oldValue: rec.currentValue,
        newValue: rec.recommendedValue,
        metricBefore: { ...metrics },
      });

      applied.push(rec);
    }

    // What was applied, not what cleared the confidence bar. The old return was
    // `raw.filter((r) => r.confidence >= minConfidence)`, which included every
    // recommendation the cooldown and the per-cycle cap had *skipped* — a caller
    // that logged the result reported three changes and made one.
    return applied;
  }

  /**
   * Feed back metrics after recommendation was applied.
   * Used for learning: was the recommendation effective?
   */
  feedbackEffect(parameter: string, currentMetrics: AutoScalerMetrics): void {
    const lastApplied = this.appliedHistory.find((h) => h.parameter === parameter && !h.metricAfter);
    if (lastApplied) {
      lastApplied.metricAfter = { ...currentMetrics };
    }
  }

  /**
   * Get applied recommendation history.
   */
  getAppliedHistory(): AppliedRecommendation[] {
    return [...this.appliedHistory];
  }
}
