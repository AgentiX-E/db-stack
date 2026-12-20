import { NodeId } from '../core/Config';
import { MetaStorage } from '../storage/interfaces/MetaStorage';
/**
 * Point-in-time view of durable Raft state for initialization return and testing.
 */
export interface PersistentStateSnapshot {
    /** Current term restored from storage. */
    currentTerm: number;
    /** Node voted for in currentTerm, or null. */
    votedFor: NodeId | null;
}
/**
 * Contract for durable Raft state that must survive node restarts.
 */
export interface PersistentStateInterface {
    initialize(): Promise<PersistentStateSnapshot>;
    getCurrentTerm(): number;
    getVotedFor(): NodeId | null;
    setCurrentTerm(term: number): Promise<void>;
    updateTermAndVote(term: number, votedFor: NodeId | null): Promise<void>;
    clear(): Promise<void>;
}
/**
 * Storage-backed Raft persistent state holding current term and vote grant.
 *
 * @remarks
 * Both fields must be written durably before responding to any RPC to preserve
 * the Raft safety guarantees across crashes.
 */
export declare class PersistentState implements PersistentStateInterface {
    private readonly meta;
    private currentTerm;
    private votedFor;
    private initialized;
    constructor(meta: MetaStorage);
    /**
     * Restores term and vote from persistent storage.
     *
     * @returns Restored snapshot of term and vote state.
     * @throws PersistentStateError When storage is not open.
     */
    initialize(): Promise<PersistentStateSnapshot>;
    /** Returns the current persisted term. */
    getCurrentTerm(): number;
    /** Returns the node this node voted for in the current term, or null. */
    getVotedFor(): NodeId | null;
    /**
     * Persists a new term and clears the vote grant.
     *
     * @param term New term value, must be >= current term.
     */
    setCurrentTerm(term: number): Promise<void>;
    /**
     * Atomically persists term and vote in a single storage write.
     *
     * @param term New term value, must be >= current term.
     * @param votedFor Candidate voted for in this term, or null.
     * @throws PersistentStateError When term is invalid or storage write fails.
     */
    updateTermAndVote(term: number, votedFor: NodeId | null): Promise<void>;
    /**
     * Resets term to 0 and clears vote grant in storage.
     *
     * @throws PersistentStateError When storage write fails.
     */
    clear(): Promise<void>;
    /** Throws if initialize() has not been called. */
    private ensureInitialized;
    /** Reads stored term and vote, returning defaults when storage is empty. */
    private restore;
    /** Validates that a term value is a non-negative integer. */
    private validateTerm;
    /** Asserts that a new term is valid and not a regression. */
    private assertValidNewTerm;
}
//# sourceMappingURL=PersistentState.d.ts.map