import { NodeId } from "../core/Config";
import { LogManager } from "../log/LogManager";
/** Per-peer replication progress snapshot. */
export interface LeaderStateSnapshot {
    nextIndex: number;
    matchIndex: number;
}
/**
 * Leader-side replication tracking contract.
 */
export interface LeaderStateInterface {
    initialize(lastLogIndex: number): void;
    getNextIndex(peerId: NodeId): number;
    setNextIndex(peerId: NodeId, index: number): void;
    decrementNextIndex(peerId: NodeId): void;
    getMatchIndex(peerId: NodeId): number;
    updateMatchIndex(peerId: NodeId, index: number): void;
    calculateCommitIndex(currentTerm: number, logManager: LogManager, voters: NodeId[]): Promise<number>;
    isReplicatedOnMajority(index: number, voters: NodeId[]): boolean;
    getMajorityMatchIndex(leaderLastIdx: number, voters: NodeId[]): number;
    isFullyReplicated(index: number): boolean;
    getPeersBehind(targetIndex: number): NodeId[];
    snapshot(): ReadonlyMap<NodeId, LeaderStateSnapshot>;
    reset(lastLogIndex: number): void;
    getPeers(): NodeId[];
}
/**
 * Tracks per-follower nextIndex/matchIndex during leader replication.
 */
export declare class LeaderState implements LeaderStateInterface {
    private readonly nextIndex;
    private readonly matchIndex;
    private readonly peers;
    constructor(peers: NodeId[], lastLogIndex?: number);
    /** Initializes replication state for all peers from leader last log index. */
    initialize(lastLogIndex: number): void;
    /** Returns nextIndex value for a peer. */
    getNextIndex(peerId: NodeId): number;
    /** Sets peer nextIndex while preserving nextIndex > matchIndex invariant. */
    setNextIndex(peerId: NodeId, index: number): void;
    /** Decrements nextIndex for a peer with lower bound at matchIndex + 1. */
    decrementNextIndex(peerId: NodeId): void;
    /** Returns current matchIndex for a peer. */
    getMatchIndex(peerId: NodeId): number;
    /** Advances peer matchIndex and aligns nextIndex to matchIndex + 1. */
    updateMatchIndex(peerId: NodeId, index: number): void;
    /**
     * Computes highest commit index replicated on majority in current term.
     */
    calculateCommitIndex(currentTerm: number, logManager: LogManager, voters: NodeId[]): Promise<number>;
    /** Returns true when index is replicated on majority including leader. */
    isReplicatedOnMajority(index: number, voters: NodeId[]): boolean;
    /** Returns majority match index across leader plus voter followers. */
    getMajorityMatchIndex(leaderLastIdx: number, voters: NodeId[]): number;
    /** Returns true when all peers have replicated at least index. */
    isFullyReplicated(index: number): boolean;
    /** Returns peer ids that are still behind target index. */
    getPeersBehind(targetIndex: number): NodeId[];
    /** Returns immutable snapshot of replication progress for all peers. */
    snapshot(): ReadonlyMap<NodeId, LeaderStateSnapshot>;
    /** Resets replication state using provided leader last index baseline. */
    reset(lastLogIndex?: number): void;
    /** Returns copy of currently tracked peer ids. */
    getPeers(): NodeId[];
    /**
     * Updates nextIndex from follower conflict hints in AppendEntries response.
     */
    updateNextIndexWithConflict(peerId: NodeId, conflictIndex: number, conflictTerm: number, logManager: LogManager): Promise<void>;
    /** Adds new peer to replication tracking set. */
    addPeer(peerId: NodeId, lastLogIndex: number): void;
    /** Finds last local index containing given term, or null if absent. */
    private findLastIndexOfTerm;
    /** Validates that peer exists in this leader's tracking set. */
    private ensureValidPeer;
}
//# sourceMappingURL=LeaderState.d.ts.map