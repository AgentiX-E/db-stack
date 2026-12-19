import type { ICircuitBreaker } from '../interfaces/index.js';
import type { CircuitState, CircuitBreakerConfig, CircuitBreakerStats } from '../interfaces/types.js';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';

export class InMemoryCircuitBreaker implements ICircuitBreaker {
  readonly name: string;
  private state: CircuitState = 'closed';
  private failureCount = 0;
  /** Consecutive successes in half-open; closing requires successThreshold of these. */
  private successCount = 0;
  private lastFailureTime = 0;
  private callCount = 0;
  /** Guards the single trial half-open permits at a time. */
  private halfOpenProbeInFlight = false;
  private config: CircuitBreakerConfig;
  private readonly _clock: MonotonicClock;

  constructor(name: string, config?: Partial<CircuitBreakerConfig>) {
    this.name = name;
    this.config = {
      failureThreshold: config?.failureThreshold ?? 5,
      successThreshold: config?.successThreshold ?? 2,
      timeoutMs: config?.timeoutMs ?? 30000,
    };
    this._clock = createMonotonicClock(() => (config?.clock ?? { now: Date.now }).now());
  }

  getState(): CircuitState {
    if (
      this.state === 'open' &&
      this.config.timeoutMs > 0 &&
      this._clock.now() - this.lastFailureTime >= this.config.timeoutMs
    ) {
      this.state = 'half-open';
    }
    return this.state;
  }

  getStats(): CircuitBreakerStats {
    return {
      state: this.getState(),
      failureCount: this.failureCount,
      successCount: this.successCount,
      callCount: this.callCount,
      halfOpenProbeInFlight: this.halfOpenProbeInFlight,
      lastFailureTime: this.lastFailureTime,
    };
  }

  async call<T>(fn: () => Promise<T>, fallback?: () => Promise<T>): Promise<T> {
    const currentState = this.getState();
    this.callCount++;

    if (currentState === 'open') {
      if (fallback) return fallback();
      throw new Error(`Circuit breaker '${this.name}' is OPEN`);
    }

    // Half-open is a single-probe state: a second concurrent call must be
    // refused rather than queued, so the recovering dependency sees the
    // smallest possible load. The probe slot is released in `finally` whatever
    // the outcome, including a thrown `fn`.
    if (currentState === 'half-open') {
      if (this.halfOpenProbeInFlight) {
        if (fallback) return fallback();
        throw new Error(`Circuit breaker '${this.name}' has a half-open probe in flight`);
      }
      this.halfOpenProbeInFlight = true;
    }

    try {
      const result = await fn();
      if (currentState === 'half-open') {
        this.onSuccess();
      }
      return result;
    } catch (err) {
      this.onFailure();
      if (fallback) return fallback();
      throw err;
    } finally {
      if (currentState === 'half-open') {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  onSuccess(): void {
    if (this.state === 'half-open') {
      // A probe succeeded. Close only after the configured number of
      // consecutive successes; closing on the first one made successThreshold
      // a dead config that contradicted the documented state machine.
      this.successCount++;
      if (this.successCount >= Math.max(1, this.config.successThreshold)) {
        this.successCount = 0;
        this.failureCount = 0;
        this.state = 'closed';
      }
    } else if (this.state === 'closed') {
      this.failureCount = Math.max(0, this.failureCount - 1);
    }
  }

  onFailure(): void {
    this.failureCount++;
    this.lastFailureTime = this._clock.now();
    // A failed probe during half-open reopens the circuit and restarts the
    // success streak, so successes from different probe windows cannot add up.
    if (this.state === 'half-open') {
      this.successCount = 0;
      this.state = 'open';
      return;
    }
    if (this.failureCount >= this.config.failureThreshold) {
      this.state = 'open';
    }
  }

  reset(): void {
    this.state = 'closed';
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
    this.callCount = 0;
    this.halfOpenProbeInFlight = false;
  }
}
