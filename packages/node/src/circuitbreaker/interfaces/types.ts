import type { MonotonicClock } from '../../core/index.js';

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerConfig {
  failureThreshold: number;
  successThreshold: number;
  timeoutMs: number;
  /** Monotonic epoch clock for the open→half-open duration; a backwards step cannot pin the circuit open. */
  clock?: MonotonicClock;
}

/**
 * A point-in-time read of every decision input and counter the breaker keeps.
 *
 * Exposed so the control plane can report the breaker's state without reaching
 * into private fields, and so a caller can tell an open circuit from one whose
 * probe window is currently occupied.
 */
export interface CircuitBreakerStats {
  state: CircuitState;
  failureCount: number;
  successCount: number;
  callCount: number;
  halfOpenProbeInFlight: boolean;
  lastFailureTime: number;
}
