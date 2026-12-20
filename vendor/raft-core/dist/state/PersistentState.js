"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PersistentState = void 0;
const Error_1 = require("../util/Error");
/**
 * Storage-backed Raft persistent state holding current term and vote grant.
 *
 * @remarks
 * Both fields must be written durably before responding to any RPC to preserve
 * the Raft safety guarantees across crashes.
 */
class PersistentState {
    constructor(meta) {
        this.meta = meta;
        this.currentTerm = 0;
        this.votedFor = null;
        this.initialized = false;
    }
    /**
     * Restores term and vote from persistent storage.
     *
     * @returns Restored snapshot of term and vote state.
     * @throws PersistentStateError When storage is not open.
     */
    async initialize() {
        if (this.initialized) {
            return {
                currentTerm: this.currentTerm,
                votedFor: this.votedFor,
            };
        }
        if (!this.meta.isOpen()) {
            throw new Error_1.PersistentStateError('Storage must be open before initializing PersistentState');
        }
        const snapshot = await this.restore();
        this.currentTerm = snapshot.currentTerm;
        this.votedFor = snapshot.votedFor;
        this.initialized = true;
        return snapshot;
    }
    /** Returns the current persisted term. */
    getCurrentTerm() {
        this.ensureInitialized();
        return this.currentTerm;
    }
    /** Returns the node this node voted for in the current term, or null. */
    getVotedFor() {
        this.ensureInitialized();
        return this.votedFor;
    }
    /**
     * Persists a new term and clears the vote grant.
     *
     * @param term New term value, must be >= current term.
     */
    async setCurrentTerm(term) {
        await this.updateTermAndVote(term, null);
    }
    /**
     * Atomically persists term and vote in a single storage write.
     *
     * @param term New term value, must be >= current term.
     * @param votedFor Candidate voted for in this term, or null.
     * @throws PersistentStateError When term is invalid or storage write fails.
     */
    async updateTermAndVote(term, votedFor) {
        this.ensureInitialized();
        this.assertValidNewTerm(term);
        if (term === this.currentTerm && votedFor === this.votedFor) {
            return;
        }
        try {
            await this.meta.write(term, votedFor);
            this.currentTerm = term;
            this.votedFor = votedFor;
        }
        catch (error) {
            throw new Error_1.PersistentStateError('Failed to update term and vote', error instanceof Error_1.StorageError ? error : undefined);
        }
    }
    /**
     * Resets term to 0 and clears vote grant in storage.
     *
     * @throws PersistentStateError When storage write fails.
     */
    async clear() {
        this.ensureInitialized();
        try {
            await this.meta.write(0, null);
            this.currentTerm = 0;
            this.votedFor = null;
        }
        catch (error) {
            throw new Error_1.PersistentStateError('Failed to clear persistent state', error instanceof Error_1.StorageError ? error : undefined);
        }
    }
    /** Throws if initialize() has not been called. */
    ensureInitialized() {
        if (!this.initialized) {
            throw new Error_1.PersistentStateError('PersistentState must be initialized before use');
        }
    }
    /** Reads stored term and vote, returning defaults when storage is empty. */
    async restore() {
        try {
            const data = await this.meta.read();
            if (data) {
                this.validateTerm(data.term);
                this.currentTerm = data.term;
                this.votedFor = data.votedFor;
            }
            return {
                currentTerm: this.currentTerm,
                votedFor: this.votedFor,
            };
        }
        catch (error) {
            throw new Error_1.PersistentStateError('Failed to restore persistent state', error);
        }
    }
    /** Validates that a term value is a non-negative integer. */
    validateTerm(term) {
        if (!Number.isInteger(term) || term < 0) {
            throw new Error_1.PersistentStateError(`Invalid term value in storage: ${term}`);
        }
    }
    /** Asserts that a new term is valid and not a regression. */
    assertValidNewTerm(newTerm) {
        this.validateTerm(newTerm);
        if (newTerm < this.currentTerm) {
            throw new Error_1.PersistentStateError(`New term ${newTerm} must be greater than or equal to current term ${this.currentTerm}`);
        }
    }
}
exports.PersistentState = PersistentState;
//# sourceMappingURL=PersistentState.js.map