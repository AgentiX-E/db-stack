"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.VolatileState = void 0;
const Error_1 = require("../util/Error");
/**
 * In-memory Raft volatile state tracking commit progress and apply lag.
 *
 * @remarks
 * Not persisted. Reset to zero on each node start. commitIndex and lastApplied
 * are only allowed to advance monotonically.
 */
class VolatileState {
    constructor() {
        this.commitIndex = 0;
        this.lastApplied = 0;
    }
    /** Returns the highest log index known to be committed on this node. */
    getCommitIndex() {
        return this.commitIndex;
    }
    /**
     * Advances the commit index.
     *
     * @param index New commit index, must be >= current.
     * @throws VolatileStateError When index would decrease commitIndex.
     */
    setCommitIndex(index) {
        this.validateIndex(index, 'Commit index');
        if (index < this.commitIndex) {
            throw new Error_1.VolatileStateError(`Commit index cannot be decreased (current: ${this.commitIndex}, attempted: ${index})`);
        }
        this.commitIndex = index;
    }
    /** Increments commit index by one. */
    advanceCommitIndex() {
        this.validateIndex(this.commitIndex + 1, 'Commit index');
        this.commitIndex++;
    }
    /** Returns the highest log index applied to the application state machine. */
    getLastApplied() {
        return this.lastApplied;
    }
    /**
     * Sets lastApplied to the provided index.
     *
     * @param index New lastApplied, must be >= current and <= commitIndex.
     * @throws VolatileStateError When index would decrease or exceed commitIndex.
     */
    setLastApplied(index) {
        this.validateIndex(index, 'Last applied index');
        if (index < this.lastApplied) {
            throw new Error_1.VolatileStateError(`Last applied index cannot be decreased (current: ${this.lastApplied}, attempted: ${index})`);
        }
        if (index > this.commitIndex) {
            throw new Error_1.VolatileStateError(`Last applied index cannot be greater than commit index (commitIndex: ${this.commitIndex}, attempted: ${index})`);
        }
        this.lastApplied = index;
    }
    /**
     * Increments lastApplied by one.
     *
     * @returns New lastApplied value.
     * @throws VolatileStateError When lastApplied would exceed commitIndex.
     */
    advanceLastApplied() {
        if (this.lastApplied >= this.commitIndex) {
            throw new Error_1.VolatileStateError(`Cannot advance last applied index beyond commit index (commitIndex: ${this.commitIndex}, attempted: ${this.lastApplied + 1})`);
        }
        this.lastApplied++;
        return this.lastApplied;
    }
    /** Returns true when there are committed entries not yet applied. */
    needsApplication() {
        return this.lastApplied < this.commitIndex;
    }
    /** Returns the next log index to apply, or null when caught up. */
    getNextIndexToApply() {
        if (!this.needsApplication()) {
            return null;
        }
        return this.lastApplied + 1;
    }
    /** Returns the number of committed entries not yet applied. */
    getPendingApplicationsCount() {
        return this.commitIndex - this.lastApplied;
    }
    /** Resets both commitIndex and lastApplied to 0 on node start. */
    reset() {
        this.commitIndex = 0;
        this.lastApplied = 0;
    }
    /** Returns a point-in-time snapshot of current volatile state. */
    snapshot() {
        return {
            commitIndex: this.commitIndex,
            lastApplied: this.lastApplied,
        };
    }
    restoreFromSnapshot(snapshot) {
        this.validateIndex(snapshot.commitIndex, 'Commit index');
        this.validateIndex(snapshot.lastApplied, 'Last applied index');
        if (snapshot.commitIndex < this.commitIndex) {
            throw new Error_1.VolatileStateError(`Cannot restore from snapshot with lower commit index (current: ${this.commitIndex}, snapshot: ${snapshot.commitIndex})`);
        }
        if (snapshot.lastApplied > snapshot.commitIndex) {
            throw new Error_1.VolatileStateError(`Snapshot last applied index cannot be greater than commit index (commitIndex: ${snapshot.commitIndex}, lastApplied: ${snapshot.lastApplied})`);
        }
        this.commitIndex = snapshot.commitIndex;
        this.lastApplied = snapshot.lastApplied;
    }
    validateIndex(value, name) {
        if (!Number.isInteger(value) || value < 0) {
            throw new Error_1.VolatileStateError(`${name} must be a non-negative integer (got ${value})`);
        }
    }
}
exports.VolatileState = VolatileState;
//# sourceMappingURL=VolatileState.js.map