"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LeaderState = void 0;
const Error_1 = require("../util/Error");
/**
 * Tracks per-follower nextIndex/matchIndex during leader replication.
 */
class LeaderState {
    constructor(peers, lastLogIndex = 0) {
        this.nextIndex = new Map();
        this.matchIndex = new Map();
        this.peers = [...peers];
        this.initialize(lastLogIndex);
    }
    /** Initializes replication state for all peers from leader last log index. */
    initialize(lastLogIndex) {
        this.nextIndex.clear();
        this.matchIndex.clear();
        for (const peerId of this.peers) {
            this.nextIndex.set(peerId, lastLogIndex + 1);
            this.matchIndex.set(peerId, 0);
        }
    }
    /** Returns nextIndex value for a peer. */
    getNextIndex(peerId) {
        this.ensureValidPeer(peerId);
        return this.nextIndex.get(peerId);
    }
    /** Sets peer nextIndex while preserving nextIndex > matchIndex invariant. */
    setNextIndex(peerId, index) {
        this.ensureValidPeer(peerId);
        if (!Number.isInteger(index) || index < 0) {
            throw new Error_1.LeaderStateError(`Next index must be a non-negative integer, got ${index}`);
        }
        const matchIdx = this.matchIndex.get(peerId);
        if (index <= matchIdx) {
            // throw new LeaderStateError(`Next index must be greater than match index (${matchIdx}), got ${index}`);
            index = matchIdx + 1;
        }
        this.nextIndex.set(peerId, index);
    }
    /** Decrements nextIndex for a peer with lower bound at matchIndex + 1. */
    decrementNextIndex(peerId) {
        this.ensureValidPeer(peerId);
        const currentNextIdx = this.getNextIndex(peerId);
        // PATCH(db-stack): a rejection is evidence that matchIndex is wrong.
        // The invariant "nextIndex > matchIndex" is derived from matchIndex, and a
        // follower that answered "my log does not match at nextIndex - 1" does not
        // hold the entries this leader believed it held. Clamping the decrement at
        // the stale matchIndex pins nextIndex forever: a follower restarted on empty
        // storage (match 4, log empty) leaves the leader at {next: 5, match: 4} for
        // as long as it runs, because every rejection resolves back to 5.
        // Lowering the bound first lets the probe walk back to where the follower
        // actually is. It never raises matchIndex, so a healthy peer is unaffected.
        const bound = Math.max(0, currentNextIdx - 2);
        if (matchIdx > bound) this.matchIndex.set(peerId, bound);
        const newNextIdx = Math.max(bound + 1, currentNextIdx - 1);
        this.nextIndex.set(peerId, newNextIdx);
    }
    /** Returns current matchIndex for a peer. */
    getMatchIndex(peerId) {
        this.ensureValidPeer(peerId);
        return this.matchIndex.get(peerId);
    }
    /** Advances peer matchIndex and aligns nextIndex to matchIndex + 1. */
    updateMatchIndex(peerId, index) {
        this.ensureValidPeer(peerId);
        if (!Number.isInteger(index) || index < 0) {
            throw new Error_1.LeaderStateError(`Match index must be non-negative integer, got ${index}`);
        }
        const currentMatchIdx = this.matchIndex.get(peerId);
        if (index <= currentMatchIdx) {
            // throw new LeaderStateError(`Match index must be greater than current match index (${currentMatchIdx}), got ${index}`);
            return;
        }
        this.matchIndex.set(peerId, index);
        this.nextIndex.set(peerId, index + 1);
    }
    /**
     * Computes highest commit index replicated on majority in current term.
     */
    async calculateCommitIndex(currentTerm, logManager, voters) {
        const leaderLastIdx = logManager.getLastIndex();
        const voterMatchIndices = [leaderLastIdx];
        for (const voter of voters) {
            voterMatchIndices.push(this.matchIndex.get(voter) ?? 0);
        }
        const majorityCount = Math.floor((voters.length + 1) / 2) + 1;
        const sortedIndices = [...new Set(voterMatchIndices)]
            .filter(idx => idx > 0)
            .sort((a, b) => b - a);
        for (const idx of sortedIndices) {
            const termAtIdx = await logManager.getTermAtIndex(idx);
            if (termAtIdx !== currentTerm) {
                continue;
            }
            const replicatedCount = voterMatchIndices.filter(matchIdx => matchIdx >= idx).length;
            if (replicatedCount >= majorityCount) {
                return idx;
            }
        }
        return 0;
    }
    /** Returns true when index is replicated on majority including leader. */
    isReplicatedOnMajority(index, voters) {
        const majorityCount = Math.floor((voters.length + 1) / 2) + 1;
        let count = 1;
        for (const voter of voters) {
            if (this.matchIndex.has(voter) && this.matchIndex.get(voter) >= index) {
                count++;
            }
        }
        return count >= majorityCount;
    }
    /** Returns majority match index across leader plus voter followers. */
    getMajorityMatchIndex(leaderLastIdx, voters) {
        const majorityCount = Math.floor((voters.length + 1) / 2) + 1;
        const values = [leaderLastIdx];
        for (const voter of voters) {
            if (this.matchIndex.has(voter)) {
                values.push(this.matchIndex.get(voter));
            }
        }
        values.sort((a, b) => b - a);
        const result = values[majorityCount - 1];
        if (result === undefined) {
            throw new Error_1.LeaderStateError(`Not enough match indices to determine majority. Cluster size: ${voters.length + 1}, majority count: ${majorityCount}`);
        }
        return result;
    }
    /** Returns true when all peers have replicated at least index. */
    isFullyReplicated(index) {
        return this.peers.every(peerId => this.getMatchIndex(peerId) >= index);
    }
    /** Returns peer ids that are still behind target index. */
    getPeersBehind(targetIndex) {
        return this.peers.filter(peer => this.getMatchIndex(peer) < targetIndex);
    }
    /** Returns immutable snapshot of replication progress for all peers. */
    snapshot() {
        const snapshotMap = new Map();
        for (const peer of this.peers) {
            snapshotMap.set(peer, {
                nextIndex: this.getNextIndex(peer),
                matchIndex: this.getMatchIndex(peer)
            });
        }
        return new Map(snapshotMap);
    }
    /** Resets replication state using provided leader last index baseline. */
    reset(lastLogIndex = 0) {
        this.initialize(lastLogIndex);
    }
    /** Returns copy of currently tracked peer ids. */
    getPeers() {
        return [...this.peers];
    }
    /**
     * Updates nextIndex from follower conflict hints in AppendEntries response.
     */
    async updateNextIndexWithConflict(peerId, conflictIndex, conflictTerm, logManager) {
        this.ensureValidPeer(peerId);
        // PATCH(db-stack): the conflict hint is the follower telling us where its log
        // ends. Anything this leader still believes it acknowledged above that point
        // is wrong, and setNextIndex() refuses to go below matchIndex - so lower the
        // bound before asking to move. Without this a follower that lost its storage
        // can never be back-filled (see decrementNextIndex for the same argument).
        const conflictBound = Math.max(0, conflictIndex - 1);
        if (this.matchIndex.get(peerId) > conflictBound) this.matchIndex.set(peerId, conflictBound);
        if (conflictTerm === 0) {
            this.setNextIndex(peerId, conflictIndex);
        }
        else {
            const lastIndexOfTerm = await this.findLastIndexOfTerm(conflictTerm, logManager);
            if (lastIndexOfTerm !== null) {
                this.setNextIndex(peerId, lastIndexOfTerm + 1);
            }
            else {
                this.setNextIndex(peerId, conflictIndex);
            }
        }
        const newNextIndex = this.getNextIndex(peerId);
        if (newNextIndex < 1) {
            this.setNextIndex(peerId, 1);
        }
    }
    /** Adds new peer to replication tracking set. */
    addPeer(peerId, lastLogIndex) {
        if (this.peers.includes(peerId)) {
            return;
        }
        this.peers.push(peerId);
        this.nextIndex.set(peerId, lastLogIndex + 1);
        this.matchIndex.set(peerId, 0);
    }
    /** Finds last local index containing given term, or null if absent. */
    async findLastIndexOfTerm(term, logManager) {
        const lastIndex = logManager.getLastIndex();
        for (let idx = lastIndex; idx >= 1; idx--) {
            const entryTerm = await logManager.getTermAtIndex(idx) ?? 0;
            if (entryTerm === term) {
                return idx;
            }
            if (entryTerm < term) {
                break;
            }
        }
        return null;
    }
    /** Validates that peer exists in this leader's tracking set. */
    ensureValidPeer(peerId) {
        if (!this.peers.includes(peerId)) {
            throw new Error_1.LeaderStateError(`Invalid peer ID: ${peerId}`);
        }
    }
}
exports.LeaderState = LeaderState;
//# sourceMappingURL=LeaderState.js.map