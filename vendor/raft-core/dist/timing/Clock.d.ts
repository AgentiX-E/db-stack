/** Opaque timer handle type returned by clock implementations. */
export type TimerHandle = number | NodeJS.Timeout;
/**
 * Clock abstraction for time reads and timer scheduling.
 */
export interface Clock {
    now(): number;
    setTimeout(callback: () => void, delayMs: number): TimerHandle;
    clearTimeout(handle: TimerHandle): void;
}
/** Internal timer record used by MockClock scheduler. */
export interface MockTimer {
    id: number;
    fireTime: number;
    callback: () => void;
}
/**
 * Deterministic test clock with controllable time progression.
 */
export declare class MockClock implements Clock {
    private currentTime;
    private timers;
    private nextTimerId;
    /** Returns current mock time in milliseconds. */
    now(): number;
    /** Schedules a callback at currentTime + delayMs. */
    setTimeout(callback: () => void, delayMs: number): number;
    /** Clears a timer previously scheduled by MockClock. */
    clearTimeout(handle: number): void;
    /** Advances time by ms and fires due timers. */
    advanceMs(ms: number): void;
    /** Asynchronously advances time by ms and yields to microtasks. */
    advanceAsyncMs(ms: number): Promise<void>;
    /** Advances time to next scheduled timer and returns amount advanced. */
    advanceToNextTimer(): number;
    /** Async variant of advanceToNextTimer with microtask yield. */
    advanceToNextTimerAsync(): Promise<number>;
    /** Advances through all pending timers until queue is empty. */
    advanceToEnd(): void;
    /** Async variant of advanceToEnd with microtask yields. */
    advanceToEndAsync(): Promise<void>;
    /** Yields to event loop microtasks once. */
    tick(): Promise<void>;
    /** Yields to microtasks multiple times. */
    tickMultiple(times: number): Promise<void>;
    /**
     * Repeatedly fires due timers and yields until idle or max iterations.
     */
    runUntilIdle(maxIterations?: number): Promise<void>;
    /** Fires all timers due at currentTime in deterministic order. */
    private fireTimers;
    /** Returns next timer due, or null when no timers are scheduled. */
    private getNextTimer;
    /** Returns number of currently scheduled timers. */
    getPendingTimersCount(): number;
    /** Returns scheduled timers ordered by fire time. */
    getPendingTimers(): MockTimer[];
    /** Clears all timers and resets mock time state. */
    reset(): void;
}
/**
 * Production clock backed by system Date and timers.
 */
export declare class SystemClock implements Clock {
    /** Returns current system wall clock time in milliseconds. */
    now(): number;
    /** Schedules callback using global setTimeout. */
    setTimeout(callback: () => void, delayMs: number): TimerHandle;
    /** Clears NodeJS timeout handle returned by setTimeout. */
    clearTimeout(handle: TimerHandle): void;
}
//# sourceMappingURL=Clock.d.ts.map