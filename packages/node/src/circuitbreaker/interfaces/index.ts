import type { CircuitState, CircuitBreakerConfig, CircuitBreakerStats } from './types.js';

export type { CircuitState, CircuitBreakerConfig, CircuitBreakerStats };

export interface ICircuitBreaker {
  readonly name: string;
  getState(): CircuitState;
  /** Optional so a pre-existing ICircuitBreaker implementation stays valid; the built-in one exposes it. */
  getStats?(): CircuitBreakerStats;
  call<T>(fn: () => Promise<T>, fallback?: () => Promise<T>): Promise<T>;
  onSuccess(): void;
  onFailure(): void;
  reset(): void;
}
