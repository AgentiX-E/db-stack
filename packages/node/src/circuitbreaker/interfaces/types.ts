import type { MonotonicClock } from '../../core/index.js';

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerConfig {
  failureThreshold: number;
  successThreshold: number;
  timeoutMs: number;
  /** Monotonic epoch clock for the open→half-open duration; a backwards step cannot pin the circuit open. */
  clock?: MonotonicClock;
}
