/**
 * Minimal FIFO async mutual exclusion lock.
 */
export declare class AsyncLock {
    private locked;
    private queue;
    /**
     * Acquires lock when available or waits until current holder releases.
     */
    acquire(): Promise<void>;
    /**
     * Releases lock and wakes next queued waiter if present.
     *
     * @throws Error When lock is not currently held.
     */
    release(): void;
    /**
     * Executes callback while holding lock and always releases afterwards.
     *
     * @param callback Async critical section body.
     * @returns Callback result.
     */
    runExclusive<T>(callback: () => Promise<T>): Promise<T>;
    /** Returns true when lock is currently held. */
    isLocked(): boolean;
    /** Returns number of waiters queued for lock acquisition. */
    getQueueLength(): number;
}
//# sourceMappingURL=AsyncLock.d.ts.map