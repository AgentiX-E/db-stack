/**
 * Point-in-time view of volatile Raft state for testing and diagnostics.
 */
export interface VolatileStateSnapshot {
    /** Highest log index known to be committed. */
    commitIndex: number;
    /** Highest log index applied to the application state machine. */
    lastApplied: number;
}
/**
 * Contract for in-memory Raft volatile state that does not survive restarts.
 */
export interface VolatileStateInterface {
    getCommitIndex(): number;
    setCommitIndex(index: number): void;
    getLastApplied(): number;
    advanceLastApplied(): number;
    needsApplication(): boolean;
    getNextIndexToApply(): number | null;
    getPendingApplicationsCount(): number;
    reset(): void;
    snapshot(): VolatileStateSnapshot;
}
/**
 * In-memory Raft volatile state tracking commit progress and apply lag.
 *
 * @remarks
 * Not persisted. Reset to zero on each node start. commitIndex and lastApplied
 * are only allowed to advance monotonically.
 */
export declare class VolatileState implements VolatileStateInterface {
    private commitIndex;
    private lastApplied;
    /** Returns the highest log index known to be committed on this node. */
    getCommitIndex(): number;
    /**
     * Advances the commit index.
     *
     * @param index New commit index, must be >= current.
     * @throws VolatileStateError When index would decrease commitIndex.
     */
    setCommitIndex(index: number): void;
    /** Increments commit index by one. */
    advanceCommitIndex(): void;
    /** Returns the highest log index applied to the application state machine. */
    getLastApplied(): number;
    /**
     * Sets lastApplied to the provided index.
     *
     * @param index New lastApplied, must be >= current and <= commitIndex.
     * @throws VolatileStateError When index would decrease or exceed commitIndex.
     */
    setLastApplied(index: number): void;
    /**
     * Increments lastApplied by one.
     *
     * @returns New lastApplied value.
     * @throws VolatileStateError When lastApplied would exceed commitIndex.
     */
    advanceLastApplied(): number;
    /** Returns true when there are committed entries not yet applied. */
    needsApplication(): boolean;
    /** Returns the next log index to apply, or null when caught up. */
    getNextIndexToApply(): number | null;
    /** Returns the number of committed entries not yet applied. */
    getPendingApplicationsCount(): number;
    /** Resets both commitIndex and lastApplied to 0 on node start. */
    reset(): void;
    /** Returns a point-in-time snapshot of current volatile state. */
    snapshot(): VolatileStateSnapshot;
    restoreFromSnapshot(snapshot: VolatileStateSnapshot): void;
    private validateIndex;
}
//# sourceMappingURL=VolatileState.d.ts.map