import { NodeId, RaftConfig } from "./Config";
import { Command, LogEntry } from "../log/LogEntry";
import { RaftState } from "./StateMachine";
import { Logger } from "../util/Logger";
import { Random } from "../util/Random";
import { Clock } from "../timing/Clock";
import { NodeStorage } from "../storage/interfaces/NodeStorage";
import { Transport } from "../transport/Transport";
import { RaftEventBus } from "../events/RaftEvents";
/**
 * Result returned by command submission APIs.
 */
export interface CommandResult {
    /** Indicates whether the operation completed successfully. */
    success: boolean;
    /** Index where the command was appended or committed when available. */
    index?: number;
    /** Current known leader when the receiver is not leader. */
    leaderId?: NodeId;
    /** Human-readable reason for failure when success is false. */
    error?: string;
}
/**
 * Application state machine contract used by the Raft node.
 *
 * @remarks
 * Implementations must be deterministic for replicated commands in order to keep
 * state consistent across all nodes.
 */
export interface ApplicationStateMachine {
    /** Applies a replicated command to application state. */
    apply(command: Command): Promise<any>;
    /** Returns an observable view of the current application state. */
    getState(): any;
    /** Serializes current application state into snapshot bytes. */
    takeSnapshot(): Promise<Buffer>;
    /** Replaces current application state from snapshot bytes. */
    installSnapshot(data: Buffer): Promise<void>;
}
/**
 * Public operational interface of a Raft node.
 */
export interface RaftNodeInterface {
    start(): Promise<void>;
    stop(): Promise<void>;
    submitCommand(command: Command): Promise<CommandResult>;
    getState(): RaftState;
    isLeader(): boolean;
    getLeaderId(): NodeId | null;
    getCurrentTerm(): number;
    getCommittedIndex(): number;
    getLastApplied(): number;
    getLastLogIndex(): number;
    getNodeId(): NodeId;
    getApplicationState(): any;
    isStarted(): boolean;
    getEntries(startIndex: number, endIndex: number): Promise<LogEntry[]>;
}
/**
 * Construction options for a Raft node instance.
 */
export interface RaftNodeOptions {
    /** Static local and cluster configuration. */
    config: RaftConfig;
    /** Node storage bundle for log, metadata, snapshots, and configuration. */
    storage: NodeStorage;
    /** Transport implementation used for Raft RPC communication. */
    transport: Transport;
    /** Application state machine receiving committed commands. */
    stateMachine: ApplicationStateMachine;
    /** Optional logger. Defaults to ConsoleLogger. */
    logger?: Logger;
    /** Optional event bus. Defaults to NoOpEventBus. */
    eventBus?: RaftEventBus;
    /** Internal/testing override for clock source. */
    _clock?: Clock;
    /** Internal/testing override for random source. */
    _random?: Random;
}
/**
 * Raft node runtime coordinating storage, replication, membership, and command application.
 *
 * @remarks
 * This class owns node lifecycle and integrates all core components. Public methods
 * provide operational APIs while internal methods enforce leader checks, commit waiting,
 * and apply-loop consistency.
 */
export declare class RaftNode implements RaftNodeInterface {
    private config;
    private nodeStorage;
    private transport;
    private applicationStateMachine;
    private clock;
    private random;
    private bus;
    private persistentState;
    private volatileState;
    private logManager;
    private stateMachine;
    private rpcHandler;
    private timerManager;
    private logger;
    private started;
    private applyLoopRunning;
    private applyLock;
    private commandLock;
    private commitWaiters;
    private snapshotThreshold;
    private snapshotManager;
    private configManager;
    /**
     * Creates a node with configured storage, transport, state machine, and runtime dependencies.
     *
     * @param options Complete node construction options.
     * @throws RaftError When configuration validation fails.
     */
    constructor(options: RaftNodeOptions);
    /**
     * Starts node services and restores persisted state.
     *
     * @remarks
     * Startup opens storage, initializes persistent/log/snapshot/config managers,
     * restores snapshot state when present, wires transport handlers, starts the
     * state machine, and launches the apply loop.
     *
     * @throws RaftError When node is already started.
     * @throws RaftError When any startup phase fails.
     */
    start(): Promise<void>;
    /**
     * Stops node services and releases runtime resources.
     *
     * @throws RaftError When node is not started.
     * @throws RaftError When shutdown fails.
     */
    stop(): Promise<void>;
    /**
     * Submits a client command through the leader path and waits for commit.
     *
     * @param command Command payload to replicate.
     * @returns Submission result containing success/failure details.
     */
    submitCommand(command: Command): Promise<CommandResult>;
    /** Returns the node's current Raft role/state. */
    getState(): RaftState;
    /** Returns true when this node currently acts as leader. */
    isLeader(): boolean;
    /** Returns the known leader identifier, or null if currently unknown. */
    getLeaderId(): NodeId | null;
    /** Returns the current persisted term. */
    getCurrentTerm(): number;
    /** Returns the highest commit index known by this node. */
    getCommittedIndex(): number;
    /** Returns the highest log index applied to the application state machine. */
    getLastApplied(): number;
    /** Returns the highest log index currently stored. */
    getLastLogIndex(): number;
    /** Returns this node identifier. */
    getNodeId(): NodeId;
    /** Returns the current application state machine state projection. */
    getApplicationState(): any;
    /** Returns true when lifecycle start completed and stop has not been called. */
    isStarted(): boolean;
    /**
     * Reads a range of log entries.
     *
     * @param startIndex Inclusive start index.
     * @param endIndex Inclusive end index.
     * @returns Entries in the requested index range.
     */
    getEntries(startIndex: number, endIndex: number): Promise<LogEntry[]>;
    /** Starts the background loop that applies committed entries in order. */
    private startApplyLoop;
    /** Stops the background apply loop at the next loop boundary. */
    private stopApplyLoop;
    /**
     * Applies committed but not-yet-applied entries to the application state machine.
     *
     * @remarks
     * Application is serialized by applyLock to preserve strict in-order behavior.
     * Snapshot-covered ranges are skipped and lastApplied is advanced accordingly.
     *
     * @throws RaftError When applying an entry fails.
     */
    private applyCommittedEntries;
    /** Triggers replication if and only if this node is currently leader. */
    private triggerReplication;
    /**
     * Proposes adding a node to cluster membership.
     *
     * @param nodeId Node identifier to add.
     * @param address Transport address for the new node.
     * @param asLearner When true, adds the node as learner instead of voter.
     * @returns True when configuration change is committed.
     */
    addServer(nodeId: NodeId, address: string, asLearner?: boolean): Promise<boolean>;
    /**
     * Proposes removing a node from cluster membership.
     *
     * @param nodeId Node identifier to remove.
     * @returns True when configuration change is committed.
     */
    removeServer(nodeId: NodeId): Promise<boolean>;
    /**
     * Proposes promoting a learner to voter.
     *
     * @param nodeId Learner node identifier.
     * @returns True when configuration change is committed.
     */
    promoteServer(nodeId: NodeId): Promise<boolean>;
    /**
     * Adds a transport peer without changing cluster configuration.
     *
     * @param nodeId Peer node identifier.
     * @param address Peer transport address.
     */
    registerPeer(nodeId: NodeId, address: string): Promise<void>;
    /**
     * Removes a transport peer without changing cluster configuration.
     *
     * @param nodeId Peer node identifier.
     */
    removePeer(nodeId: NodeId): Promise<void>;
    /**
     * Appends and commits a cluster configuration entry.
     *
     * @param newConfig Configuration to append and attempt to commit.
     * @returns True when the configuration entry commits in the current leader term.
     */
    private submitConfigChange;
    /**
     * Waits for an index to commit while leadership and term remain valid.
     *
     * @param index Log index to wait for.
     * @param timeoutMs Maximum wait duration in milliseconds.
     * @param term Leader term captured when the entry was appended.
     * @returns True if committed before timeout and before losing leadership/term.
     */
    private waitForCommit;
    /**
     * Resolves pending commit waiters at or below the provided commit index.
     *
     * @param newCommitIndex Latest committed index.
     */
    private notifyCommitWaiters;
    /**
     * Captures a new snapshot and compacts log entries up to lastApplied.
     *
     * @remarks
     * Snapshot metadata includes committed cluster configuration to ensure cluster
     * membership can be reconstructed during recovery.
     */
    private takeSnapshot;
}
//# sourceMappingURL=RaftNode.d.ts.map