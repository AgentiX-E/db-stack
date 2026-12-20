import { NodeId, RaftConfig } from "./Config";
import { RequestVoteRequest, RequestVoteResponse, AppendEntriesRequest, AppendEntriesResponse, InstallSnapshotRequest, InstallSnapshotResponse } from "../rpc/RPCTypes";
import { PersistentState } from "../state/PersistentState";
import { VolatileState } from "../state/VolatileState";
import { LogManager } from "../log/LogManager";
import { RPCHandler } from "../rpc/RPCHandler";
import { TimerManager } from "../timing/TimerManager";
import { Logger } from "../util/Logger";
import { AsyncLock } from "../lock/AsyncLock";
import { RaftEventBus } from "../events/RaftEvents";
import { SnapshotManager } from "../snapshot/SnapshotManager";
import { ApplicationStateMachine } from "./RaftNode";
import { ConfigManager } from "../config/ConfigManager";
/**
 * Runtime role of a Raft node.
 */
export declare enum RaftState {
    Follower = "Follower",
    Candidate = "Candidate",
    Leader = "Leader"
}
/**
 * State machine contract responsible for Raft role transitions and RPC processing.
 */
export interface StateMachineInterface {
    start(): Promise<void>;
    stop(): Promise<void>;
    getCurrentState(): RaftState;
    getCurrentLeader(): NodeId | null;
    isLeader(): boolean;
    becomeFollower(term: number, leaderId: NodeId | null): Promise<void>;
    becomeCandidate(): Promise<void>;
    becomeLeader(): Promise<void>;
    handleRequestVote(from: NodeId, request: RequestVoteRequest): Promise<RequestVoteResponse>;
    handleAppendEntries(from: NodeId, request: AppendEntriesRequest): Promise<AppendEntriesResponse>;
    handleInstallSnapshot(from: NodeId, request: InstallSnapshotRequest): Promise<InstallSnapshotResponse>;
}
/**
 * Core Raft protocol state machine.
 *
 * @remarks
 * Coordinates elections, leader transitions, replication, commit advancement, and
 * incoming protocol RPC handling while preserving serialized state transitions.
 */
export declare class StateMachine implements StateMachineInterface {
    private nodeId;
    private configManager;
    private config;
    private persistentState;
    private volatileState;
    private logManager;
    private snapshotManager;
    private applicationStateMachine;
    private rpcHandler;
    private timerManager;
    private logger;
    private applyLock;
    private onCommitIndexAdvanced?;
    private eventBus;
    private currentState;
    private currentLeader;
    private votesReceived;
    private votesNeeded;
    private leaderState;
    private stateLock;
    private lastLeaderContactAt;
    private preVoteInProgress;
    private preVoteTerm;
    private preVotesReceived;
    private installSnapshotSession;
    private readonly snapshotChunkSizeBytes;
    private readonly maxAppendEntriesBatchEntries;
    private readonly maxAppendEntriesBatchBytes;
    private onPeerDiscovered?;
    constructor(nodeId: NodeId, configManager: ConfigManager, config: RaftConfig, persistentState: PersistentState, volatileState: VolatileState, logManager: LogManager, snapshotManager: SnapshotManager, applicationStateMachine: ApplicationStateMachine, rpcHandler: RPCHandler, timerManager: TimerManager, logger: Logger, applyLock: AsyncLock, onCommitIndexAdvanced?: ((newCommitIndex: number) => void) | undefined, eventBus?: RaftEventBus, onPeerDiscovered?: (peerId: NodeId, lastLogIndex: number) => void);
    /**
     * Starts protocol processing as follower in the current persisted term.
     */
    start(): Promise<void>;
    /**
     * Stops protocol timers and clears election/leader volatile state.
     */
    stop(): Promise<void>;
    /** Returns the current node role. */
    getCurrentState(): RaftState;
    /** Returns the current known leader id, or null if unknown. */
    getCurrentLeader(): NodeId | null;
    /** Returns true when current role is leader. */
    isLeader(): boolean;
    /**
     * Transitions to follower state under lock.
     *
     * @param term Term to adopt.
     * @param leaderId Leader id associated with this follower transition.
     */
    becomeFollower(term: number, leaderId: NodeId | null): Promise<void>;
    /**
     * Starts a new election term under lock.
     */
    becomeCandidate(): Promise<void>;
    /**
     * Promotes the node to leader under lock.
     */
    becomeLeader(): Promise<void>;
    /**
     * Handles RequestVote and pre-vote requests.
     *
     * @param from Sender node id.
     * @param request Vote request payload.
     * @returns Vote response for the sender.
     */
    handleRequestVote(from: NodeId, request: RequestVoteRequest): Promise<RequestVoteResponse>;
    /**
     * Triggers replication cycle when node is leader.
     */
    triggerReplication(): Promise<void>;
    /**
     * Compares candidate log freshness against local log according to Raft rules.
     *
     * @param candidateLastLogIndex Candidate last log index.
     * @param candidateLastLogTerm Candidate last log term.
     * @returns True when candidate log is at least as up to date.
     */
    private isLogUpToDate;
    /**
     * Handles AppendEntries requests from leaders.
     *
     * @param from Sender node id.
     * @param request AppendEntries payload.
     * @returns AppendEntries response with success/conflict metadata.
     */
    handleAppendEntries(from: NodeId, request: AppendEntriesRequest): Promise<AppendEntriesResponse>;
    /**
     * Handles chunked InstallSnapshot requests and applies snapshot atomically.
     *
     * @param from Sender leader id.
     * @param request InstallSnapshot payload chunk.
     * @returns InstallSnapshot response for the sender.
     */
    handleInstallSnapshot(from: NodeId, request: InstallSnapshotRequest): Promise<InstallSnapshotResponse>;
    /** Runs election timeout handling inside state lock. */
    private handleElectionTimeoutlocked;
    /**
     * Handles election timeout according to current role and pre-vote progress.
     */
    private handleElectionTimeoutUnlocked;
    /**
     * Performs follower transition and resets role-dependent volatile state.
     *
     * @param term Term to adopt.
     * @param leaderId Leader to track, if known.
     */
    private becomeFollowerUnlocked;
    /**
     * Performs candidate transition, increments term, self-votes, and requests votes.
     */
    private becomeCandidateUnlocked;
    /**
     * Performs leader transition and starts heartbeat/replication activity.
     */
    private becomeLeaderUnlocked;
    /** Sends RequestVote RPCs to all current voter peers. */
    private requestVotes;
    /** Starts pre-vote round to reduce disruptive elections. */
    private startPreVoteUnlocked;
    /** Sends pre-vote requests to all voter peers except self. */
    private requestPreVotes;
    /** Sends one pre-vote request and dispatches response handling. */
    private sendPreVote;
    /** Handles one pre-vote response under lock and advances to election on quorum. */
    private handlePreVoteResponse;
    /** Sends one RequestVote RPC and dispatches response handling. */
    private sendRequestVote;
    /** Handles one RequestVote response and becomes leader on quorum. */
    private handleRequestVoteResponse;
    /** Runs heartbeat send cycle inside state lock. */
    private sendHeartbeatsLocked;
    /**
     * Sends heartbeats (AppendEntries with no entries) to all peers
     */
    private sendHeartbeatsUnlocked;
    /**
     * Sends AppendEntries to one peer, falling back to snapshot transfer when needed.
     *
     * @param peer Target peer id.
     */
    private sendAppendEntries;
    /**
     * Bounds AppendEntries batch size by configured byte limit.
     *
     * @param entries Candidate entries to send.
     * @returns Bounded entry subset.
     */
    private boundAppendEntriesBySize;
    /**
     * Sends the current snapshot to a lagging follower in chunks.
     *
     * @param peer Target peer id.
     */
    private sendSnapshot;
    /**
     * Handles AppendEntries responses, updating leader replication progress.
     *
     * @param from Responding follower id.
     * @param response AppendEntries response payload.
     */
    private handleAppendEntriesResponse;
    /**
     * Attempts to advance commit index using current voter match indexes.
     */
    private tryAdvanceCommitIndex;
}
//# sourceMappingURL=StateMachine.d.ts.map