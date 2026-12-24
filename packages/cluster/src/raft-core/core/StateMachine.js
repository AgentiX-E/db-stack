"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.StateMachine = exports.RaftState = void 0;
const LeaderState_1 = require("../state/LeaderState");
const Error_1 = require("../util/Error");
const AsyncLock_1 = require("../lock/AsyncLock");
const EventBus_1 = require("../events/EventBus");
const LogEntry_1 = require("../log/LogEntry");
const StorageUtil_1 = require("../storage/StorageUtil");
function baseEvent(nodeId) {
    return {
        eventId: crypto.randomUUID(),
        timestamp: performance.now(),
        wallTime: Date.now(),
        nodeId
    };
}
/**
 * Runtime role of a Raft node.
 */
var RaftState;
(function (RaftState) {
    RaftState["Follower"] = "Follower";
    RaftState["Candidate"] = "Candidate";
    RaftState["Leader"] = "Leader";
})(RaftState || (exports.RaftState = RaftState = {}));
/**
 * Core Raft protocol state machine.
 *
 * @remarks
 * Coordinates elections, leader transitions, replication, commit advancement, and
 * incoming protocol RPC handling while preserving serialized state transitions.
 */
class StateMachine {
    constructor(nodeId, configManager, config, persistentState, volatileState, logManager, snapshotManager, applicationStateMachine, rpcHandler, timerManager, logger, applyLock, onCommitIndexAdvanced, eventBus = new EventBus_1.NoOpEventBus(), onPeerDiscovered) {
        this.nodeId = nodeId;
        this.configManager = configManager;
        this.config = config;
        this.persistentState = persistentState;
        this.volatileState = volatileState;
        this.logManager = logManager;
        this.snapshotManager = snapshotManager;
        this.applicationStateMachine = applicationStateMachine;
        this.rpcHandler = rpcHandler;
        this.timerManager = timerManager;
        this.logger = logger;
        this.applyLock = applyLock;
        this.onCommitIndexAdvanced = onCommitIndexAdvanced;
        this.eventBus = eventBus;
        this.currentState = RaftState.Follower;
        this.currentLeader = null;
        this.votesReceived = new Set();
        this.votesNeeded = 0;
        this.leaderState = null;
        this.stateLock = new AsyncLock_1.AsyncLock();
        this.lastLeaderContactAt = 0;
        this.preVoteInProgress = false;
        this.preVoteTerm = 0;
        this.preVotesReceived = new Set();
        this.installSnapshotSession = null;
        this.snapshotChunkSizeBytes = 256 * 1024;
        this.maxAppendEntriesBatchEntries = 128;
        this.maxAppendEntriesBatchBytes = 512 * 1024;
        this.onPeerDiscovered = onPeerDiscovered;
        // PATCH(db-stack): peers with a snapshot already on the wire. See sendSnapshot.
        this.snapshotSends = new Set();
    }
    /**
     * Starts protocol processing as follower in the current persisted term.
     */
    async start() {
        this.logger.info(`Node ${this.nodeId} starting as ${this.currentState}`);
        await this.becomeFollower(this.persistentState.getCurrentTerm(), null);
    }
    /**
     * Stops protocol timers and clears election/leader volatile state.
     */
    async stop() {
        this.logger.info(`Node ${this.nodeId} stopping`);
        this.timerManager.stopAllTimers();
        this.currentState = RaftState.Follower;
        this.currentLeader = null;
        this.votesReceived.clear();
        this.leaderState = null;
    }
    /** Returns the current node role. */
    getCurrentState() {
        return this.currentState;
    }
    /** Returns the current known leader id, or null if unknown. */
    getCurrentLeader() {
        return this.currentLeader;
    }
    /** Returns true when current role is leader. */
    isLeader() {
        return this.currentState === RaftState.Leader;
    }
    /**
     * Transitions to follower state under lock.
     *
     * @param term Term to adopt.
     * @param leaderId Leader id associated with this follower transition.
     */
    async becomeFollower(term, leaderId) {
        await this.stateLock.runExclusive(async () => {
            await this.becomeFollowerUnlocked(term, leaderId);
        });
    }
    /**
     * Starts a new election term under lock.
     */
    async becomeCandidate() {
        await this.stateLock.runExclusive(async () => {
            await this.becomeCandidateUnlocked();
        });
    }
    /**
     * Promotes the node to leader under lock.
     */
    async becomeLeader() {
        await this.stateLock.runExclusive(async () => {
            await this.becomeLeaderUnlocked();
        });
    }
    /**
     * Handles RequestVote and pre-vote requests.
     *
     * @param from Sender node id.
     * @param request Vote request payload.
     * @returns Vote response for the sender.
     */
    async handleRequestVote(from, request) {
        return await this.stateLock.runExclusive(async () => {
            const currentTerm = this.persistentState.getCurrentTerm();
            const selfIsVoter = this.configManager.isVoter(this.nodeId);
            const candidateIsVoter = this.configManager.isVoter(request.candidateId);
            if (request.preVote) {
                if (request.term < currentTerm) {
                    return { term: currentTerm, voteGranted: false };
                }
                if (!selfIsVoter || !candidateIsVoter) {
                    return { term: currentTerm, voteGranted: false };
                }
                const noRecentLeader = this.lastLeaderContactAt === 0 ||
                    performance.now() - this.lastLeaderContactAt >= this.config.electionTimeoutMinMs;
                const isLogUpToDate = this.isLogUpToDate(request.lastLogIndex, request.lastLogTerm);
                const granted = noRecentLeader && isLogUpToDate;
                this.logger.info(`Node ${this.nodeId} ${granted ? 'granting' : 'denying'} pre-vote to ${request.candidateId} (noRecentLeader=${noRecentLeader}, logUpToDate=${isLogUpToDate})`);
                return { term: currentTerm, voteGranted: granted };
            }
            if (request.term < currentTerm) {
                this.logger.info(`Node ${this.nodeId} received RequestVote from ${from} with stale term ${request.term}, current term is ${currentTerm}`);
                this.eventBus.emit({
                    ...baseEvent(this.nodeId),
                    type: "VoteDenied",
                    term: currentTerm,
                    voterId: this.nodeId,
                    candidateId: request.candidateId,
                    reason: "outdated term"
                });
                return {
                    term: currentTerm,
                    voteGranted: false
                };
            }
            if (request.term > currentTerm) {
                this.logger.info(`Node ${this.nodeId} received RequestVote from ${from} with higher term ${request.term}, updating term and becoming Follower`);
                await this.becomeFollowerUnlocked(request.term, null);
            }
            if (!selfIsVoter || !candidateIsVoter) {
                this.logger.info(`Node ${this.nodeId} cannot grant vote to ${request.candidateId} because voter membership check failed (selfIsVoter=${selfIsVoter}, candidateIsVoter=${candidateIsVoter})`);
                return {
                    term: this.persistentState.getCurrentTerm(),
                    voteGranted: false
                };
            }
            /* no step down ?
            else if (request.term === currentTerm && this.currentState !== RaftState.Follower) {
                this.logger.info(`Node ${this.nodeId} received RequestVote from ${from} with current term ${request.term} but is not a Follower, becoming Follower`);
                await this.becomeFollowerUnlocked(request.term, null);
            }
            */
            const votedFor = this.persistentState.getVotedFor();
            const canGrantVote = votedFor === null || votedFor === request.candidateId;
            if (!canGrantVote) {
                this.logger.info(`Node ${this.nodeId} cannot grant vote to ${request.candidateId} because it has already voted for ${votedFor}`);
                this.eventBus.emit({
                    ...baseEvent(this.nodeId),
                    type: "VoteDenied",
                    term: this.persistentState.getCurrentTerm(),
                    voterId: this.nodeId,
                    candidateId: request.candidateId,
                    reason: "already voted"
                });
                return {
                    term: this.persistentState.getCurrentTerm(),
                    voteGranted: false
                };
            }
            const isLogUpToDate = this.isLogUpToDate(request.lastLogIndex, request.lastLogTerm);
            if (!isLogUpToDate) {
                this.logger.info(`Node ${this.nodeId} cannot grant vote to ${request.candidateId} because its log is not up-to-date`);
                this.eventBus.emit({
                    ...baseEvent(this.nodeId),
                    type: "VoteDenied",
                    term: this.persistentState.getCurrentTerm(),
                    voterId: this.nodeId,
                    candidateId: request.candidateId,
                    reason: "log not up-to-date"
                });
                return {
                    term: this.persistentState.getCurrentTerm(),
                    voteGranted: false
                };
            }
            await this.persistentState.updateTermAndVote(request.term, request.candidateId);
            this.logger.info(`Node ${this.nodeId} granted vote to ${request.candidateId} for term ${request.term}`);
            this.eventBus.emit({
                ...baseEvent(this.nodeId),
                type: "VoteGranted",
                term: request.term,
                voterId: this.nodeId,
                candidateId: request.candidateId
            });
            this.timerManager.resetElectionTimer();
            return {
                term: this.persistentState.getCurrentTerm(),
                voteGranted: true
            };
        });
    }
    /**
     * Triggers replication cycle when node is leader.
     */
    async triggerReplication() {
        await this.stateLock.runExclusive(async () => {
            if (this.currentState === RaftState.Leader) {
                await this.sendHeartbeatsUnlocked();
            }
        });
    }
    /**
     * Compares candidate log freshness against local log according to Raft rules.
     *
     * @param candidateLastLogIndex Candidate last log index.
     * @param candidateLastLogTerm Candidate last log term.
     * @returns True when candidate log is at least as up to date.
     */
    isLogUpToDate(candidateLastLogIndex, candidateLastLogTerm) {
        const lastLogIndex = this.logManager.getLastIndex();
        const lastLogTerm = this.logManager.getLastTerm();
        if (candidateLastLogTerm > lastLogTerm) {
            return true;
        }
        if (candidateLastLogTerm < lastLogTerm) {
            return false;
        }
        return candidateLastLogIndex >= lastLogIndex;
    }
    /**
     * Handles AppendEntries requests from leaders.
     *
     * @param from Sender node id.
     * @param request AppendEntries payload.
     * @returns AppendEntries response with success/conflict metadata.
     */
    async handleAppendEntries(from, request) {
        return await this.stateLock.runExclusive(async () => {
            const currentTerm = this.persistentState.getCurrentTerm();
            if (request.term < currentTerm) {
                this.logger.info(`Node ${this.nodeId} received AppendEntries from ${from} with stale term ${request.term}, current term is ${currentTerm}`);
                return {
                    term: currentTerm,
                    success: false
                };
            }
            if (request.term > currentTerm) {
                this.logger.info(`Node ${this.nodeId} received AppendEntries from ${from} with higher term ${request.term}, updating term and becoming Follower`);
            }
            this.lastLeaderContactAt = performance.now();
            await this.becomeFollowerUnlocked(request.term, request.leaderId);
            if (!(await this.logManager.matchesPrevLog(request.prevLogIndex, request.prevLogTerm))) {
                this.logger.info(`Node ${this.nodeId} log does not match prevLogIndex ${request.prevLogIndex} and prevLogTerm ${request.prevLogTerm} from ${from}`);
                const conflictInfo = await this.logManager.getConflictInfo(request.prevLogIndex);
                return {
                    term: this.persistentState.getCurrentTerm(),
                    success: false,
                    conflictIndex: conflictInfo.conflictIndex,
                    conflictTerm: conflictInfo.conflictTerm
                };
            }
            if (request.entries.length > 0) {
                await this.logManager.appendEntriesFrom(request.prevLogIndex, request.entries);
                this.logger.info(`Node ${this.nodeId} appended ${request.entries.length} entries from ${from}`);
                for (const entry of request.entries) {
                    if (entry.type === LogEntry_1.LogEntryType.CONFIG && entry.config) {
                        this.configManager.applyConfigEntry(entry.config);
                        this.logger.info(`Node ${this.nodeId} processing configuration entry from ${from}, new config: ${JSON.stringify(entry.config)}`);
                    }
                }
            }
            const leaderCommit = request.leaderCommit;
            const currentCommitIndex = this.volatileState.getCommitIndex();
            if (leaderCommit > currentCommitIndex) {
                const lastNewEntryIndex = request.prevLogIndex + request.entries.length;
                const newCommitIndex = Math.min(leaderCommit, lastNewEntryIndex);
                for (let i = currentCommitIndex + 1; i <= newCommitIndex; i++) {
                    const entry = await this.logManager.getEntry(i);
                    if (entry && entry.type == LogEntry_1.LogEntryType.CONFIG && entry.config) {
                        await this.configManager.commitConfig(entry.config);
                        this.logger.info(`Node ${this.nodeId} committed configuration entry at index ${i} from ${from}, new config: ${JSON.stringify(entry.config)}`);
                    }
                }
                this.volatileState.setCommitIndex(newCommitIndex);
                this.logger.info(`Node ${this.nodeId} updated commit index to ${newCommitIndex} based on leader ${from}`);
                this.eventBus.emit({
                    ...baseEvent(this.nodeId),
                    type: "CommitIndexAdvanced",
                    oldCommitIndex: currentCommitIndex,
                    newCommitIndex,
                    term: this.persistentState.getCurrentTerm()
                });
                this.onCommitIndexAdvanced?.(newCommitIndex);
            }
            const matchIndex = request.prevLogIndex + request.entries.length;
            this.logger.info(`Node ${this.nodeId} successfully processed AppendEntries from ${from}, matchIndex: ${matchIndex}`);
            return {
                term: this.persistentState.getCurrentTerm(),
                success: true,
                matchIndex
            };
        });
    }
    /**
     * Handles chunked InstallSnapshot requests and applies snapshot atomically.
     *
     * @param from Sender leader id.
     * @param request InstallSnapshot payload chunk.
     * @returns InstallSnapshot response for the sender.
     */
    async handleInstallSnapshot(from, request) {
        return await this.stateLock.runExclusive(async () => {
            const currentTerm = this.persistentState.getCurrentTerm();
            if (request.term < currentTerm) {
                return { term: currentTerm, success: false };
            }
            if (request.term > currentTerm || this.currentState !== RaftState.Follower) {
                await this.becomeFollowerUnlocked(request.term, request.leaderId);
            }
            else {
                this.currentLeader = from;
                this.timerManager.startElectionTimer(() => this.handleElectionTimeoutlocked());
            }
            this.lastLeaderContactAt = performance.now();
            // A snapshot at or below what this node has already committed is stale:
            // a chunked transfer can still be in flight after an AppendEntries
            // advanced the commit index past the snapshot's boundary. Restoring it
            // would roll the application back behind its applied state, and then
            // `setCommitIndex` below throws "Commit index cannot be decreased" with
            // that rollback already applied. Acknowledge the transfer instead: this
            // node holds everything the snapshot covers, and the leader advances
            // its match index to the boundary on the acknowledgement.
            if (request.lastIncludedIndex <= this.volatileState.getCommitIndex()) {
                this.installSnapshotSession = null;
                this.logger.info(`Node ${this.nodeId} ignored stale InstallSnapshot from ${from} at index ${request.lastIncludedIndex} (commit index ${this.volatileState.getCommitIndex()})`);
                return { term: this.persistentState.getCurrentTerm(), success: true };
            }
            const hasMatchingSession = this.installSnapshotSession !== null
                && this.installSnapshotSession.leaderId === from
                && this.installSnapshotSession.term === request.term
                && this.installSnapshotSession.lastIncludedIndex === request.lastIncludedIndex
                && this.installSnapshotSession.lastIncludedTerm === request.lastIncludedTerm;
            if (request.offset === 0) {
                this.installSnapshotSession = {
                    leaderId: from,
                    term: request.term,
                    lastIncludedIndex: request.lastIncludedIndex,
                    lastIncludedTerm: request.lastIncludedTerm,
                    config: request.config,
                    chunks: [],
                    receivedBytes: 0,
                };
            }
            else if (!hasMatchingSession) {
                this.logger.warn(`Node ${this.nodeId} received InstallSnapshot chunk with offset ${request.offset} but has no matching active snapshot session`);
                return { term: this.persistentState.getCurrentTerm(), success: false };
            }
            const session = this.installSnapshotSession;
            if (!session) {
                return { term: this.persistentState.getCurrentTerm(), success: false };
            }
            if (request.offset !== session.receivedBytes) {
                this.logger.warn(`Node ${this.nodeId} received InstallSnapshot chunk with unexpected offset ${request.offset}, expected ${session.receivedBytes}`);
                return { term: this.persistentState.getCurrentTerm(), success: false };
            }
            if (request.data.length > 0) {
                session.chunks.push(request.data);
                session.receivedBytes += request.data.length;
            }
            if (!request.done) {
                return { term: this.persistentState.getCurrentTerm(), success: true };
            }
            const snapshotData = Buffer.concat(session.chunks, session.receivedBytes);
            this.installSnapshotSession = null;
            await this.snapshotManager.saveSnapshot({
                lastIncludedIndex: request.lastIncludedIndex,
                lastIncludedTerm: request.lastIncludedTerm,
                data: snapshotData,
                config: request.config
            });
            await this.applyLock.runExclusive(async () => {
                if (request.lastIncludedIndex <= this.logManager.getLastIndex()) {
                    await this.logManager.discardEntriesUpTo(request.lastIncludedIndex, request.lastIncludedTerm);
                }
                else {
                    await this.logManager.resetToSnapshot(request.lastIncludedIndex, request.lastIncludedTerm);
                }
                await this.applicationStateMachine.installSnapshot(snapshotData);
                this.volatileState.setCommitIndex(request.lastIncludedIndex);
                this.volatileState.setLastApplied(request.lastIncludedIndex);
            });
            if (request.config.voters.length > 0) {
                this.configManager.applyConfigEntry(request.config);
                await this.configManager.commitConfig(request.config);
                this.logger.info(`Node ${this.nodeId} applied new configuration from snapshot sent by ${from}, new config: ${JSON.stringify(request.config)}`);
            }
            this.logger.info(`Installed snapshot from leader ${from} with last included index ${request.lastIncludedIndex} and term ${request.lastIncludedTerm}`);
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: "SnapshotInstalled",
                lastIncludedIndex: request.lastIncludedIndex,
                lastIncludedTerm: request.lastIncludedTerm,
                senderId: from,
            });
            return { term: this.persistentState.getCurrentTerm(), success: true };
        });
    }
    /** Runs election timeout handling inside state lock. */
    async handleElectionTimeoutlocked() {
        await this.stateLock.runExclusive(async () => {
            await this.handleElectionTimeoutUnlocked();
        });
    }
    /**
     * Handles election timeout according to current role and pre-vote progress.
     */
    async handleElectionTimeoutUnlocked() {
        if (!this.configManager.isVoter(this.nodeId)) {
            this.logger.info(`Node ${this.nodeId} is not a voter, ignoring election timeout`);
            return;
        }
        if (this.currentState === RaftState.Leader) {
            return;
        }
        if (this.preVoteInProgress) {
            this.logger.info(`Node ${this.nodeId} pre-vote timed out, restarting pre-vote`);
            this.preVoteInProgress = false;
            this.preVotesReceived.clear();
            await this.startPreVoteUnlocked();
            return;
        }
        if (this.currentState === RaftState.Candidate) {
            // A timed-out candidate must not bump the term directly: that would skip
            // the pre-vote log up-to-date check and let a stale node force up-to-date
            // peers to step down on every RequestVote. Step down at the current term
            // and restart from pre-vote, as followers and pre-voters do.
            this.logger.info(`Node ${this.nodeId} election timed out as candidate, restarting pre-vote`);
            await this.becomeFollowerUnlocked(this.persistentState.getCurrentTerm(), null);
            await this.startPreVoteUnlocked();
            return;
        }
        this.logger.info(`Node ${this.nodeId} election timeout, starting pre-vote phase`);
        await this.startPreVoteUnlocked();
    }
    /**
     * Performs follower transition and resets role-dependent volatile state.
     *
     * @param term Term to adopt.
     * @param leaderId Leader to track, if known.
     */
    async becomeFollowerUnlocked(term, leaderId) {
        this.logger.info(`Node ${this.nodeId} becoming Follower for term ${term}, leader: ${leaderId}`);
        const currentTerm = this.persistentState.getCurrentTerm();
        if (term > currentTerm) {
            await this.persistentState.updateTermAndVote(term, null);
            this.logger.info(`Node ${this.nodeId} updated term to ${term} and cleared votes`);
            this.eventBus.emit({
                ...baseEvent(this.nodeId),
                type: "TermChanged",
                oldTerm: currentTerm,
                newTerm: term,
                reason: "higher term"
            });
        }
        const wasLeader = this.currentState === RaftState.Leader;
        const oldState = this.currentState;
        this.currentState = RaftState.Follower;
        if (oldState !== RaftState.Follower) {
            this.eventBus.emit({
                ...baseEvent(this.nodeId),
                type: "NodeStateChanged",
                oldState,
                newState: RaftState.Follower,
                term: this.persistentState.getCurrentTerm()
            });
        }
        this.votesReceived.clear();
        this.preVoteInProgress = false;
        this.preVotesReceived.clear();
        this.installSnapshotSession = null;
        this.currentLeader = leaderId;
        if (wasLeader) {
            this.leaderState = null;
            this.timerManager.stopHeartbeatTimer();
            this.logger.info(`Node ${this.nodeId} was previously a Leader, now a Follower`);
        }
        this.timerManager.startElectionTimer(() => this.handleElectionTimeoutlocked());
        this.logger.info(`Node ${this.nodeId} is now a Follower with term ${this.persistentState.getCurrentTerm()}`);
    }
    /**
     * Performs candidate transition, increments term, self-votes, and requests votes.
     */
    async becomeCandidateUnlocked() {
        if (!this.configManager.isVoter(this.nodeId)) {
            this.logger.info(`Node ${this.nodeId} is not a voter, refusing transition to Candidate`);
            await this.becomeFollowerUnlocked(this.persistentState.getCurrentTerm(), null);
            return;
        }
        const oldState = this.currentState;
        this.currentState = RaftState.Candidate;
        this.currentLeader = null;
        this.leaderState = null;
        const newTerm = (this.persistentState.getCurrentTerm() + 1);
        await this.persistentState.updateTermAndVote(newTerm, this.nodeId);
        this.eventBus.emit({
            ...baseEvent(this.nodeId),
            type: "TermChanged",
            oldTerm: newTerm - 1,
            newTerm: newTerm,
            reason: "election"
        });
        this.eventBus.emit({
            ...baseEvent(this.nodeId),
            type: "NodeStateChanged",
            oldState: oldState,
            newState: RaftState.Candidate,
            term: newTerm
        });
        this.eventBus.emit({
            ...baseEvent(this.nodeId),
            type: "ElectionStarted",
            term: newTerm
        });
        this.votesReceived.clear();
        if (this.configManager.isVoter(this.nodeId)) {
            this.votesReceived.add(this.nodeId);
        }
        this.votesNeeded = this.configManager.getQuorumSize();
        this.logger.info(`Node ${this.nodeId} became Candidate for term ${newTerm}, votes needed: ${this.votesNeeded}`);
        // PATCH(db-stack): a candidate that already holds a quorum has won it.
        // With a single voter the self-vote *is* the majority, and waiting for a
        // RequestVoteResponse that no peer will ever send leaves the group in
        // Candidate for as long as it runs (measured on a one-voter group: the term
        // climbed 1 -> 11 in four seconds and no entry ever committed). The
        // pre-vote path above already makes this check before becoming a candidate;
        // the candidate path does not, which is why every suite in this repository
        // uses three nodes and none of them noticed.
        if (this.votesReceived.size >= this.votesNeeded) {
            await this.becomeLeaderUnlocked();
            return;
        }
        this.timerManager.startElectionTimer(() => this.handleElectionTimeoutlocked());
        await this.requestVotes();
    }
    /**
     * Performs leader transition and starts heartbeat/replication activity.
     */
    async becomeLeaderUnlocked() {
        if (!this.configManager.isVoter(this.nodeId)) {
            this.logger.warn(`Node ${this.nodeId} is not a voter, refusing transition to Leader`);
            await this.becomeFollowerUnlocked(this.persistentState.getCurrentTerm(), null);
            return;
        }
        const oldState = this.currentState;
        this.currentState = RaftState.Leader;
        this.currentLeader = this.nodeId;
        const currentTerm = this.persistentState.getCurrentTerm();
        const lastLogIndex = this.logManager.getLastIndex();
        this.logger.info(`Node ${this.nodeId} became Leader for term ${currentTerm}, last log index: ${lastLogIndex}`);
        this.eventBus.emit({
            ...baseEvent(this.nodeId),
            type: "NodeStateChanged",
            oldState: oldState,
            newState: RaftState.Leader,
            term: currentTerm
        });
        this.eventBus.emit({
            ...baseEvent(this.nodeId),
            type: "LeaderElected",
            term: currentTerm,
            leaderId: this.nodeId,
            voteCount: this.votesReceived.size,
            clusterSize: this.configManager.getVoters().length
        });
        this.leaderState = new LeaderState_1.LeaderState(this.configManager.getAllPeers(this.nodeId), lastLogIndex);
        try {
            await this.logManager.appendNoOpEntry(currentTerm);
            this.logger.info(`Node ${this.nodeId} appended initial no-op entry for term ${currentTerm}`);
        }
        catch (err) {
            this.logger.error(`Node ${this.nodeId} failed to append initial no-op entry as Leader: ${err instanceof Error ? err.message : String(err)}`);
        }
        this.timerManager.startHeartbeatTimer(() => this.sendHeartbeatsLocked());
        await this.sendHeartbeatsUnlocked();
    }
    /** Sends RequestVote RPCs to all current voter peers. */
    async requestVotes() {
        const currentTerm = this.persistentState.getCurrentTerm();
        const lastLogIndex = this.logManager.getLastIndex();
        const lastLogTerm = this.logManager.getLastTerm();
        const request = {
            term: currentTerm,
            candidateId: this.nodeId,
            lastLogIndex,
            lastLogTerm
        };
        this.logger.info(`Node ${this.nodeId} sending RequestVote to peers: ${this.configManager.getAllPeers(this.nodeId).join(", ")}`);
        const voters = this.configManager.getVoters().filter(peerId => peerId !== this.nodeId);
        for (const peer of voters) {
            this.sendRequestVote(peer, request);
        }
    }
    /** Starts pre-vote round to reduce disruptive elections. */
    async startPreVoteUnlocked() {
        this.preVoteInProgress = true;
        this.preVoteTerm = this.persistentState.getCurrentTerm();
        this.preVotesReceived.clear();
        if (this.configManager.isVoter(this.nodeId)) {
            this.preVotesReceived.add(this.nodeId);
        }
        const quorumSize = this.configManager.getQuorumSize();
        if (this.preVotesReceived.size >= quorumSize) {
            this.preVoteInProgress = false;
            await this.becomeCandidateUnlocked();
            return;
        }
        this.timerManager.startElectionTimer(() => this.handleElectionTimeoutlocked());
        await this.requestPreVotes();
    }
    /** Sends pre-vote requests to all voter peers except self. */
    async requestPreVotes() {
        const currentTerm = this.persistentState.getCurrentTerm();
        const lastLogIndex = this.logManager.getLastIndex();
        const lastLogTerm = this.logManager.getLastTerm();
        const request = {
            term: currentTerm + 1,
            candidateId: this.nodeId,
            lastLogIndex,
            lastLogTerm,
            preVote: true
        };
        this.logger.info(`Node ${this.nodeId} sending pre-vote requests for term ${currentTerm + 1} to peers: ${this.configManager.getVoters().filter(p => p !== this.nodeId).join(", ")}`);
        const voters = this.configManager.getVoters().filter(peerId => peerId !== this.nodeId);
        for (const peer of voters) {
            this.sendPreVote(peer, request);
        }
    }
    /** Sends one pre-vote request and dispatches response handling. */
    async sendPreVote(peer, request) {
        try {
            const response = await this.rpcHandler.sendRequestVote(peer, request);
            await this.handlePreVoteResponse(peer, response);
        }
        catch (err) {
            if (err instanceof Error) {
                this.logger.error(`Node ${this.nodeId} error sending pre-vote to ${peer}: ${err.message}`);
            }
            else {
                this.logger.error(`Node ${this.nodeId} error sending pre-vote to ${peer}: ${String(err)}`);
            }
        }
    }
    /** Handles one pre-vote response under lock and advances to election on quorum. */
    async handlePreVoteResponse(from, response) {
        await this.stateLock.runExclusive(async () => {
            if (!this.preVoteInProgress) {
                return;
            }
            if (this.currentState !== RaftState.Follower) {
                this.preVoteInProgress = false;
                return;
            }
            if (response.term > this.persistentState.getCurrentTerm()) {
                this.logger.info(`Node ${this.nodeId} received higher term ${response.term} from ${from} during pre-vote, becoming Follower`);
                await this.becomeFollowerUnlocked(response.term, null);
                return;
            }
            if (this.persistentState.getCurrentTerm() !== this.preVoteTerm) {
                this.preVoteInProgress = false;
                return;
            }
            if (response.voteGranted) {
                this.preVotesReceived.add(from);
                this.logger.info(`Node ${this.nodeId} received pre-vote from ${from}, total pre-votes: ${this.preVotesReceived.size}/${this.configManager.getQuorumSize()}`);
                if (this.preVotesReceived.size >= this.configManager.getQuorumSize()) {
                    this.logger.info(`Node ${this.nodeId} received pre-vote quorum, starting actual election`);
                    this.preVoteInProgress = false;
                    await this.becomeCandidateUnlocked();
                }
            }
            else {
                this.logger.info(`Node ${this.nodeId} received pre-vote denial from ${from}`);
            }
        });
    }
    /** Sends one RequestVote RPC and dispatches response handling. */
    async sendRequestVote(peer, request) {
        try {
            const response = await this.rpcHandler.sendRequestVote(peer, request);
            await this.handleRequestVoteResponse(peer, response);
        }
        catch (err) {
            if (err instanceof Error) {
                this.logger.error(`Node ${this.nodeId} error sending RequestVote to ${peer}: ${err.message}`);
            }
            else {
                this.logger.error(`Node ${this.nodeId} error sending RequestVote to ${peer}: ${String(err)}`);
            }
        }
    }
    /** Handles one RequestVote response and becomes leader on quorum. */
    async handleRequestVoteResponse(from, response) {
        await this.stateLock.runExclusive(async () => {
            const currentTerm = this.persistentState.getCurrentTerm();
            if (response.term > currentTerm) {
                this.logger.info(`Node ${this.nodeId} received higher term ${response.term} from ${from}, becoming Follower`);
                await this.becomeFollowerUnlocked(response.term, null);
                return;
            }
            if (this.currentState !== RaftState.Candidate) {
                this.logger.info(`Node ${this.nodeId} received RequestVoteResponse from ${from} but is no longer a Candidate`);
                return;
            }
            if (response.term !== currentTerm) {
                this.logger.info(`Node ${this.nodeId} received RequestVoteResponse from ${from} with term ${response.term} but current term is ${currentTerm}`);
                return;
            }
            if (response.voteGranted) {
                this.votesReceived.add(from);
                this.logger.info(`Node ${this.nodeId} received vote from ${from}, total votes: ${this.votesReceived.size}/${this.votesNeeded}`);
                if (this.votesReceived.size >= this.votesNeeded) {
                    this.logger.info(`Node ${this.nodeId} received majority votes, becoming Leader`);
                    await this.becomeLeaderUnlocked();
                }
            }
            else {
                this.logger.info(`Node ${this.nodeId} received vote denial from ${from}`);
            }
        });
    }
    /** Runs heartbeat send cycle inside state lock. */
    async sendHeartbeatsLocked() {
        await this.stateLock.runExclusive(async () => {
            await this.sendHeartbeatsUnlocked();
        });
    }
    /**
     * Sends heartbeats (AppendEntries with no entries) to all peers
     */
    async sendHeartbeatsUnlocked() {
        if (this.currentState !== RaftState.Leader) {
            return;
        }
        if (!this.leaderState) {
            throw new Error_1.RaftError("LeaderState is required to send heartbeats", "LEADER_STATE_REQUIRED");
        }
        const allPeers = this.configManager.getAllPeers(this.nodeId);
        for (const peer of allPeers) {
            if (!this.leaderState.getPeers().includes(peer)) {
                this.leaderState.addPeer(peer, this.logManager.getLastIndex());
                this.onPeerDiscovered?.(peer, this.logManager.getLastIndex());
                this.logger.info(`Node ${this.nodeId} added new peer ${peer} to LeaderState with nextIndex ${this.leaderState.getNextIndex(peer)}`);
            }
        }
        for (const peer of allPeers) {
            this.sendAppendEntries(peer);
        }
        // PATCH(db-stack): a leader with no other voters is its own majority, and
        // nothing else in this class advances the commit index for it — the only
        // caller of tryAdvanceCommitIndex is the AppendEntriesResponse handler, and
        // a one-voter group has no responses to receive. Measured before this
        // patch: the node won the election, appended its no-op at index 1, and then
        // every propose() reported "Failed to commit command within timeout" while
        // commitIndex stayed at 0 forever. calculateCommitIndex already counts the
        // leader's own last index, so it returns the right answer here; it simply
        // was never asked.
        if (allPeers.length === 0) {
            await this.tryAdvanceCommitIndex();
        }
    }
    /**
     * Sends AppendEntries to one peer, falling back to snapshot transfer when needed.
     *
     * @param peer Target peer id.
     */
    async sendAppendEntries(peer) {
        let request = null;
        let shouldSendSnapshot = false;
        try {
            await this.stateLock.runExclusive(async () => {
                if (!this.leaderState) {
                    // throw new RaftError("LeaderState is required to handle AppendEntriesResponse", "LEADER_STATE_REQUIRED");
                    this.logger.debug(`Node ${this.nodeId} is not a leader but trying to send AppendEntries to ${peer}`);
                    return;
                }
                const nextIndex = this.leaderState.getNextIndex(peer);
                const snapshotIndex = this.snapshotManager.getSnapshotMetadata()?.lastIncludedIndex ?? 0;
                if (nextIndex <= snapshotIndex) {
                    shouldSendSnapshot = true;
                    this.logger.debug(`Node ${this.nodeId} needs to send snapshot to ${peer} because nextIndex ${nextIndex} is <= snapshotIndex ${snapshotIndex}`);
                    return;
                }
                const currentTerm = this.persistentState.getCurrentTerm();
                const prevLogIndex = nextIndex - 1;
                const prevLogTerm = await this.logManager.getTermAtIndex(prevLogIndex) ?? 0;
                const lastIndex = this.logManager.getLastIndex();
                const entries = nextIndex > lastIndex
                    ? []
                    : this.boundAppendEntriesBySize(await this.logManager.getEntries(nextIndex, Math.min(lastIndex, nextIndex + this.maxAppendEntriesBatchEntries - 1)));
                request = {
                    term: currentTerm,
                    leaderId: this.nodeId,
                    prevLogIndex,
                    prevLogTerm,
                    entries,
                    leaderCommit: this.volatileState.getCommitIndex()
                };
            });
            if (shouldSendSnapshot) {
                await this.sendSnapshot(peer);
                return;
            }
            if (!request) {
                return;
            }
            const response = await this.rpcHandler.sendAppendEntries(peer, request);
            await this.handleAppendEntriesResponse(peer, response);
        }
        catch (err) {
            if (err instanceof Error) {
                this.logger.error(`Node ${this.nodeId} error sending AppendEntries to ${peer}: ${err.message}`);
            }
            else {
                this.logger.error(`Node ${this.nodeId} error sending AppendEntries to ${peer}: ${String(err)}`);
            }
        }
    }
    /**
     * Bounds AppendEntries batch size by configured byte limit.
     *
     * @param entries Candidate entries to send.
     * @returns Bounded entry subset.
     */
    boundAppendEntriesBySize(entries) {
        if (entries.length <= 1) {
            return entries;
        }
        let usedBytes = 0;
        const bounded = [];
        for (const entry of entries) {
            const encoded = StorageUtil_1.StorageCodec.serializeLogEntry(entry);
            const entryBytes = Buffer.byteLength(JSON.stringify(encoded));
            if (bounded.length > 0 && usedBytes + entryBytes > this.maxAppendEntriesBatchBytes) {
                break;
            }
            usedBytes += entryBytes;
            bounded.push(entry);
        }
        return bounded;
    }
    /**
     * Sends the current snapshot to a lagging follower in chunks.
     *
     * @param peer Target peer id.
     */
    async sendSnapshot(peer) {
        // PATCH(db-stack): one snapshot per peer on the wire at a time. Every
        // replication decision asks the same question — "is nextIndex at or below the
        // snapshot boundary?" — and while a peer is unreachable the answer stays yes,
        // so a leader that keeps proposing starts one full snapshot transfer per
        // decision and they all complete at once when the peer returns. Measured on a
        // follower that was down for thirty writes: thirty transfers of the same four
        // envelopes, delivered in twenty-one milliseconds, and thirty application
        // restores. The protocol does not need them: the newest snapshot supersedes
        // the older ones, and a send that fails is retried by the next decision.
        if (this.snapshotSends.has(peer)) {
            return;
        }
        this.snapshotSends.add(peer);
        try {
            await this.sendSnapshotUnlocked(peer);
        }
        finally {
            this.snapshotSends.delete(peer);
        }
    }
    async sendSnapshotUnlocked(peer) {
        const snapshotToSend = await this.stateLock.runExclusive(async () => {
            const snapshot = await this.snapshotManager.loadSnapshot();
            if (!snapshot) {
                this.logger.error(`Node ${this.nodeId} has no snapshot to send to ${peer}`);
                return null;
            }
            return {
                term: this.persistentState.getCurrentTerm(),
                lastIncludedIndex: snapshot.lastIncludedIndex,
                lastIncludedTerm: snapshot.lastIncludedTerm,
                data: snapshot.data,
                config: snapshot.config,
            };
        });
        if (!snapshotToSend) {
            return;
        }
        const { term, lastIncludedIndex, lastIncludedTerm, data, config } = snapshotToSend;
        try {
            const totalBytes = data.length;
            let offset = 0;
            while (offset < totalBytes || (totalBytes === 0 && offset === 0)) {
                const nextOffset = Math.min(offset + this.snapshotChunkSizeBytes, totalBytes);
                const chunkData = data.subarray(offset, nextOffset);
                const done = nextOffset >= totalBytes;
                const request = {
                    term,
                    leaderId: this.nodeId,
                    lastIncludedIndex,
                    lastIncludedTerm,
                    offset,
                    done,
                    data: chunkData,
                    config,
                };
                const response = await this.rpcHandler.sendInstallSnapshot(peer, request);
                let shouldAbort = false;
                await this.stateLock.runExclusive(async () => {
                    if (!this.leaderState) {
                        this.logger.debug(`Node ${this.nodeId} received InstallSnapshotResponse from ${peer} but has no LeaderState`);
                        shouldAbort = true;
                        return;
                    }
                    if (response.term > this.persistentState.getCurrentTerm()) {
                        this.logger.info(`Node ${this.nodeId} received higher term ${response.term} from ${peer} in InstallSnapshotResponse, becoming Follower`);
                        await this.becomeFollowerUnlocked(response.term, null);
                        shouldAbort = true;
                        return;
                    }
                    if (!response.success) {
                        this.logger.warn(`Node ${this.nodeId} received failed InstallSnapshotResponse from ${peer} for offset ${offset}`);
                        shouldAbort = true;
                        return;
                    }
                    if (done) {
                        this.leaderState.updateMatchIndex(peer, lastIncludedIndex);
                        // PATCH(db-stack): the snapshot is the peer's new baseline, so
                        // the next entry to send is the one after it. Advancing only
                        // matchIndex leaves nextIndex where the peer started, and the
                        // guard in sendAppendEntries is `nextIndex <= snapshotIndex` —
                        // so every heartbeat re-decides "this peer needs a snapshot" and
                        // re-installs the same one. Measured on a follower that was down
                        // for thirty writes: thirty installs of a byte-identical
                        // envelope in twenty-one milliseconds, ten per boundary the
                        // leader compacted through, each one a full-state restore the
                        // application pays for. A real engine restoring a large state
                        // ten times per compaction is the cost this line removes.
                        this.leaderState.setNextIndex(peer, lastIncludedIndex + 1);
                        this.logger.info(`Node ${this.nodeId} successfully sent snapshot to ${peer}, advanced to ${lastIncludedIndex}`);
                    }
                });
                if (shouldAbort) {
                    return;
                }
                if (done) {
                    break;
                }
                offset = nextOffset;
            }
        }
        catch (err) {
            if (err instanceof Error) {
                this.logger.error(`Node ${this.nodeId} error sending snapshot to ${peer}: ${err.message}`);
            }
            else {
                this.logger.error(`Node ${this.nodeId} error sending snapshot to ${peer}: ${String(err)}`);
            }
        }
    }
    /**
     * Handles AppendEntries responses, updating leader replication progress.
     *
     * @param from Responding follower id.
     * @param response AppendEntries response payload.
     */
    async handleAppendEntriesResponse(from, response) {
        await this.stateLock.runExclusive(async () => {
            if (!this.leaderState) {
                // throw new RaftError("LeaderState is required to handle AppendEntriesResponse", "LEADER_STATE_REQUIRED");
                this.logger.debug(`Node ${this.nodeId} received AppendEntriesResponse from ${from} but has no LeaderState`);
                return;
            }
            const currentTerm = this.persistentState.getCurrentTerm();
            if (response.term > currentTerm) {
                this.logger.info(`Node ${this.nodeId} received higher term ${response.term} from ${from}, becoming Follower`);
                await this.becomeFollowerUnlocked(response.term, null);
                return;
            }
            if (response.term !== currentTerm) {
                this.logger.info(`Node ${this.nodeId} received AppendEntriesResponse from ${from} with term ${response.term} but current term is ${currentTerm}`);
                return;
            }
            if (this.currentState !== RaftState.Leader) {
                this.logger.info(`Node ${this.nodeId} received AppendEntriesResponse from ${from} but is no longer a Leader`);
                return;
            }
            if (response.success) {
                if (response.matchIndex === undefined) {
                    this.logger.error(`Node ${this.nodeId} received AppendEntriesResponse from ${from} with undefined matchIndex`);
                    return;
                }
                const prevMatchIndex = this.leaderState.getMatchIndex(from);
                this.leaderState.updateMatchIndex(from, response.matchIndex);
                this.logger.info(`Node ${this.nodeId} received successful AppendEntriesResponse from ${from}, matchIndex: ${response.matchIndex}`);
                this.eventBus.emit({
                    ...baseEvent(this.nodeId),
                    type: "MatchIndexUpdated",
                    followerId: from,
                    prevMatchIndex: prevMatchIndex,
                    newMatchIndex: response.matchIndex,
                    term: currentTerm
                });
                await this.tryAdvanceCommitIndex();
            }
            else {
                const prevNextIndex = this.leaderState.getNextIndex(from);
                if (response.conflictTerm !== undefined && response.conflictIndex !== undefined) {
                    this.logger.debug('using conflict info to backtrack nextIndex for peer', { peer: from, conflictTerm: response.conflictTerm, conflictIndex: response.conflictIndex, oldNextIndex: this.leaderState.getNextIndex(from) });
                    this.leaderState.updateNextIndexWithConflict(from, response.conflictIndex, response.conflictTerm, this.logManager);
                    this.logger.debug('updated nextIndex for peer after conflict', { peer: from, newNextIndex: this.leaderState.getNextIndex(from) });
                }
                else {
                    this.logger.debug('no conflict info provided, simply decrementing nextIndex for peer', { peer: from, oldNextIndex: this.leaderState.getNextIndex(from) });
                    this.leaderState.decrementNextIndex(from);
                    this.logger.debug('decremented nextIndex for peer', { peer: from, newNextIndex: this.leaderState.getNextIndex(from) });
                }
                this.eventBus.emit({
                    ...baseEvent(this.nodeId),
                    type: "NextIndexDecremented",
                    followerId: from,
                    prevNextIndex: prevNextIndex,
                    newNextIndex: this.leaderState.getNextIndex(from),
                    term: currentTerm
                });
            }
        });
    }
    /**
     * Attempts to advance commit index using current voter match indexes.
     */
    async tryAdvanceCommitIndex() {
        if (!this.leaderState) {
            throw new Error_1.RaftError("LeaderState is required to advance commit index", "LEADER_STATE_REQUIRED");
        }
        const currentTerm = this.persistentState.getCurrentTerm();
        const voters = this.configManager.getVoters().filter((peerId) => peerId !== this.nodeId);
        const newCommitIndex = await this.leaderState.calculateCommitIndex(currentTerm, this.logManager, voters);
        const currentCommitIndex = this.volatileState.getCommitIndex();
        if (newCommitIndex > currentCommitIndex) {
            for (let i = currentCommitIndex + 1; i <= newCommitIndex; i++) {
                const entry = await this.logManager.getEntry(i);
                if (entry && entry.type === LogEntry_1.LogEntryType.CONFIG && entry.config) {
                    await this.configManager.commitConfig(entry.config);
                    this.logger.info(`Node ${this.nodeId} committed configuration entry at index ${i} while advancing commit index, new config: ${JSON.stringify(entry.config)}`);
                    if (this.leaderState) {
                        const allPeers = this.configManager.getAllPeers(this.nodeId);
                        for (const peer of allPeers) {
                            this.leaderState.addPeer(peer, this.logManager.getLastIndex());
                        }
                    }
                }
            }
            this.volatileState.setCommitIndex(newCommitIndex);
            this.logger.info(`Node ${this.nodeId} advanced commit index to ${newCommitIndex}`);
            this.eventBus.emit({
                ...baseEvent(this.nodeId),
                type: "CommitIndexAdvanced",
                oldCommitIndex: currentCommitIndex,
                newCommitIndex: newCommitIndex,
                term: currentTerm
            });
            this.onCommitIndexAdvanced?.(newCommitIndex);
            if (!this.configManager.isVoter(this.nodeId)) {
                this.logger.info(`Node ${this.nodeId} is not a voter, skipping check for configuration changes at new commit index ${newCommitIndex}`);
                await this.becomeFollowerUnlocked(currentTerm, null);
            }
        }
    }
}
exports.StateMachine = StateMachine;
