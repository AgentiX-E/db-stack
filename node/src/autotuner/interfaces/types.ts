export interface AutoScalerMetrics {
  cpu: number;
  qps: number;
  latency: number;
  connectionCount?: number;
}

export interface TuningRecommendation {
  parameter: string;
  currentValue: number;
  recommendedValue: number;
  confidence: number;
  reason: string;
  /**
   * Whether this recommendation was actually applied. Produced by
   * `analyze()` (false) and set to true by `apply()`; optional so callers that
   * construct recommendations by hand keep compiling.
   */
  applied?: boolean;
}

export interface TuningConfig {
  learningRate: number;
  minConfidence: number;
}
