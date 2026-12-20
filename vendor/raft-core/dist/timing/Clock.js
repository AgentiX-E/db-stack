"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SystemClock = exports.MockClock = void 0;
/**
 * Deterministic test clock with controllable time progression.
 */
class MockClock {
    constructor() {
        this.currentTime = 0;
        this.timers = new Map();
        this.nextTimerId = 1;
    }
    /** Returns current mock time in milliseconds. */
    now() {
        return this.currentTime;
    }
    /** Schedules a callback at currentTime + delayMs. */
    setTimeout(callback, delayMs) {
        const id = this.nextTimerId++;
        const fireTime = this.currentTime + delayMs;
        this.timers.set(id, { id, fireTime, callback });
        return id;
    }
    /** Clears a timer previously scheduled by MockClock. */
    clearTimeout(handle) {
        if (typeof handle !== 'number') {
            throw new Error("Invalid timer handle type");
        }
        this.timers.delete(handle);
    }
    /** Advances time by ms and fires due timers. */
    advanceMs(ms) {
        if (ms < 0) {
            throw new Error("Cannot advance time by a negative amount");
        }
        this.currentTime += ms;
        this.fireTimers();
    }
    /** Asynchronously advances time by ms and yields to microtasks. */
    async advanceAsyncMs(ms) {
        this.advanceMs(ms);
        await this.tick();
    }
    /** Advances time to next scheduled timer and returns amount advanced. */
    advanceToNextTimer() {
        const nextTimer = this.getNextTimer();
        if (!nextTimer) {
            return 0;
        }
        const timeToAdvance = Math.max(0, nextTimer.fireTime - this.currentTime);
        if (timeToAdvance > 0) {
            this.advanceMs(timeToAdvance);
        }
        return timeToAdvance;
    }
    /** Async variant of advanceToNextTimer with microtask yield. */
    async advanceToNextTimerAsync() {
        const advanced = this.advanceToNextTimer();
        await this.tick();
        return advanced;
    }
    /** Advances through all pending timers until queue is empty. */
    advanceToEnd() {
        let iterations = 0;
        const maxIterations = 1000;
        while (this.timers.size > 0 && iterations < maxIterations) {
            this.advanceToNextTimer();
            iterations++;
        }
        if (iterations === maxIterations) {
            throw new Error("Too many timers, possible infinite loop");
        }
    }
    /** Async variant of advanceToEnd with microtask yields. */
    async advanceToEndAsync() {
        let iterations = 0;
        const maxIterations = 1000;
        while (this.timers.size > 0 && iterations < maxIterations) {
            await this.advanceToNextTimerAsync();
            await this.tick();
            iterations++;
        }
        if (iterations === maxIterations) {
            throw new Error("Too many timers, possible infinite loop");
        }
    }
    /** Yields to event loop microtasks once. */
    async tick() {
        await new Promise(resolve => setImmediate(resolve));
    }
    /** Yields to microtasks multiple times. */
    async tickMultiple(times) {
        for (let i = 0; i < times; i++) {
            await this.tick();
        }
    }
    /**
     * Repeatedly fires due timers and yields until idle or max iterations.
     */
    async runUntilIdle(maxIterations = 100) {
        let iterations = 0;
        while (iterations < maxIterations) {
            const hadTimers = this.timers.size > 0;
            this.fireTimers();
            await this.tick();
            if (!hadTimers && this.timers.size === 0) {
                break;
            }
            iterations++;
        }
        if (iterations === maxIterations) {
            throw new Error("Too many timers, possible infinite loop");
        }
    }
    /** Fires all timers due at currentTime in deterministic order. */
    fireTimers() {
        const timersToFire = Array.from(this.timers.values())
            .filter(timer => timer.fireTime <= this.currentTime)
            .sort((a, b) => a.fireTime - b.fireTime);
        for (const timer of timersToFire) {
            this.timers.delete(timer.id);
            timer.callback();
        }
    }
    /** Returns next timer due, or null when no timers are scheduled. */
    getNextTimer() {
        if (this.timers.size === 0) {
            return null;
        }
        let nextTimer = null;
        for (const timer of this.timers.values()) {
            if (!nextTimer || timer.fireTime < nextTimer.fireTime) {
                nextTimer = timer;
            }
        }
        return nextTimer;
    }
    /** Returns number of currently scheduled timers. */
    getPendingTimersCount() {
        return this.timers.size;
    }
    /** Returns scheduled timers ordered by fire time. */
    getPendingTimers() {
        return Array.from(this.timers.values())
            .sort((a, b) => a.fireTime - b.fireTime);
    }
    /** Clears all timers and resets mock time state. */
    reset() {
        this.currentTime = 0;
        this.timers.clear();
        this.nextTimerId = 1;
    }
}
exports.MockClock = MockClock;
/**
 * Production clock backed by system Date and timers.
 */
class SystemClock {
    /** Returns current system wall clock time in milliseconds. */
    now() {
        return Date.now();
    }
    /** Schedules callback using global setTimeout. */
    setTimeout(callback, delayMs) {
        return global.setTimeout(callback, delayMs);
    }
    /** Clears NodeJS timeout handle returned by setTimeout. */
    clearTimeout(handle) {
        if (typeof handle === 'number') {
            throw new Error("Invalid timer handle type");
        }
        global.clearTimeout(handle);
    }
}
exports.SystemClock = SystemClock;
//# sourceMappingURL=Clock.js.map