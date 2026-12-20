"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AsyncLock = void 0;
/**
 * Minimal FIFO async mutual exclusion lock.
 */
class AsyncLock {
    constructor() {
        this.locked = false;
        this.queue = [];
    }
    /**
     * Acquires lock when available or waits until current holder releases.
     */
    async acquire() {
        if (!this.locked) {
            this.locked = true;
            return;
        }
        await new Promise(resolve => this.queue.push(resolve));
    }
    /**
     * Releases lock and wakes next queued waiter if present.
     *
     * @throws Error When lock is not currently held.
     */
    release() {
        if (!this.locked) {
            throw new Error('Cannot release an unlocked lock');
        }
        if (this.queue.length > 0) {
            const nextResolve = this.queue.shift();
            nextResolve();
        }
        else {
            this.locked = false;
        }
    }
    /**
     * Executes callback while holding lock and always releases afterwards.
     *
     * @param callback Async critical section body.
     * @returns Callback result.
     */
    async runExclusive(callback) {
        await this.acquire();
        try {
            return await callback();
        }
        finally {
            this.release();
        }
    }
    /** Returns true when lock is currently held. */
    isLocked() {
        return this.locked;
    }
    /** Returns number of waiters queued for lock acquisition. */
    getQueueLength() {
        return this.queue.length;
    }
}
exports.AsyncLock = AsyncLock;
//# sourceMappingURL=AsyncLock.js.map