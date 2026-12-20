"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RaftNode = void 0;
const Config_1 = require("./Config");
const LogEntry_1 = require("../log/LogEntry");
const PersistentState_1 = require("../state/PersistentState");
const VolatileState_1 = require("../state/VolatileState");
const LogManager_1 = require("../log/LogManager");
const StateMachine_1 = require("./StateMachine");
const RPCHandler_1 = require("../rpc/RPCHandler");
const TimerManager_1 = require("../timing/TimerManager");
const Logger_1 = require("../util/Logger");
const Random_1 = require("../util/Random");
const Clock_1 = require("../timing/Clock");
const Error_1 = require("../util/Error");
const AsyncLock_1 = require("../lock/AsyncLock");
const EventBus_1 = require("../events/EventBus");
const SnapshotManager_1 = require("../snapshot/SnapshotManager");
const ConfigManager_1 = require("../config/ConfigManager");
const DEFAULT_SNAPSHOT_THRESHOLD = 200;
/**
 * Raft node runtime coordinating storage, replication, membership, and command application.
 *
 * @remarks
 * This class owns node lifecycle and integrates all core components. Public methods
 * provide operational APIs while internal methods enforce leader checks, commit waiting,
 * and apply-loop consistency.
 */
class RaftNode {
    /**
     * Creates a node with configured storage, transport, state machine, and runtime dependencies.
     *
     * @param options Complete node construction options.
     * @throws RaftError When configuration validation fails.
     */
    constructor(options) {
        this.started = false;
        this.applyLoopRunning = false;
        this.applyLock = new AsyncLock_1.AsyncLock();
        this.commandLock = new AsyncLock_1.AsyncLock();
        this.commitWaiters = new Map();
        const { config, storage, transport, stateMachine, logger, eventBus = new EventBus_1.NoOpEventBus(), _clock = new Clock_1.SystemClock(), _random = new Random_1.SystemRandom(), } = options;
        this.config = config;
        this.nodeStorage = storage;
        this.transport = transport;
        this.applicationStateMachine = stateMachine;
        this.clock = _clock;
        this.random = _random;
        this.bus = eventBus;
        (0, Config_1.validateConfig)(config);
        this.snapshotThreshold = config.snapshotThreshold ?? DEFAULT_SNAPSHOT_THRESHOLD;
        this.logger = logger || new Logger_1.ConsoleLogger(config.nodeId, 'info');
        this.rpcHandler = new RPCHandler_1.RPCHandler(config.nodeId, this.transport, this.logger, this.clock, this.bus);
        const timerConfig = {
            electionTimeoutMin: config.electionTimeoutMinMs,
            electionTimeoutMax: config.electionTimeoutMaxMs,
            heartbeatInterval: config.heartbeatIntervalMs,
        };
        this.timerManager = new TimerManager_1.TimerManager(this.clock, this.random, this.logger, timerConfig);
        this.persistentState = new PersistentState_1.PersistentState(this.nodeStorage.meta);
        this.volatileState = new VolatileState_1.VolatileState();
        this.logManager = new LogManager_1.LogManager(this.nodeStorage.log, this.bus, config.nodeId);
        this.snapshotManager = new SnapshotManager_1.SnapshotManager(this.nodeStorage.snapshot);
        const bootstrapConfig = {
            voters: [
                { id: config.nodeId, address: config.address },
                ...config.peers.map(peer => ({ id: peer.id, address: peer.address }))
            ],
            learners: []
        };
        this.configManager = new ConfigManager_1.ConfigManager(this.nodeStorage.config, bootstrapConfig);
        this.stateMachine = new StateMachine_1.StateMachine(config.nodeId, this.configManager, config, this.persistentState, this.volatileState, this.logManager, this.snapshotManager, this.applicationStateMachine, this.rpcHandler, this.timerManager, this.logger, this.applyLock, (newCommitIndex) => this.notifyCommitWaiters(newCommitIndex), this.bus, (peerId) => {
            const address = this.configManager.getMemberAddress(peerId);
            if (address) {
                this.transport.addPeer?.(peerId, address);
            }
        });
    }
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
    async start() {
        if (this.started) {
            throw new Error_1.RaftError(`Node ${this.config.nodeId} is already started`, 'NodeAlreadyStarted');
        }
        this.volatileState.reset();
        this.logger.info(`Starting Raft node ${this.config.nodeId}`);
        try {
            if (!this.nodeStorage.isOpen()) {
                await this.nodeStorage.open();
            }
            await this.persistentState.initialize();
            const restoredTerm = this.persistentState.getCurrentTerm();
            const restoredVotedFor = this.persistentState.getVotedFor();
            this.logger.info(`Node ${this.config.nodeId} initialized with term ${restoredTerm} and votedFor ${restoredVotedFor}`);
            await this.logManager.initialize();
            const lastLogIndex = this.logManager.getLastIndex();
            const lastLogTerm = this.logManager.getLastTerm();
            this.logger.info(`Node ${this.config.nodeId} log initialized with last index ${lastLogIndex} and last term ${lastLogTerm}`);
            await this.snapshotManager.initialize();
            await this.configManager.initialize();
            const snapshot = await this.snapshotManager.loadSnapshot();
            if (snapshot) {
                if (snapshot.config.voters.length > 0) {
                    this.configManager.applyConfigEntry(snapshot.config);
                    await this.configManager.commitConfig(snapshot.config);
                    this.logger.info(`Node ${this.config.nodeId} loaded cluster configuration from snapshot: voters=${snapshot.config.voters.map(m => m.id).join(',')}, learners=${snapshot.config.learners.map(m => m.id).join(',')}`);
                }
                await this.applicationStateMachine.installSnapshot(snapshot.data);
                this.volatileState.setCommitIndex(snapshot.lastIncludedIndex);
                this.volatileState.setLastApplied(snapshot.lastIncludedIndex);
                this.logger.info(`Node ${this.config.nodeId} loaded snapshot with last included index ${snapshot.lastIncludedIndex} and term ${snapshot.lastIncludedTerm}`);
            }
            const latestLogConfig = await this.logManager.getLastConfigEntry();
            if (latestLogConfig) {
                this.configManager.applyConfigEntry(latestLogConfig);
                this.logger.info(`Node ${this.config.nodeId} applied cluster configuration from log entry: voters=${latestLogConfig.voters.map(m => m.id).join(',')}, learners=${latestLogConfig.learners.map(m => m.id).join(',')}`);
            }
            if (!this.transport.isStarted()) {
                await this.transport.start();
            }
            const activeconfig = this.configManager.getActiveConfig();
            for (const member of [...activeconfig.voters, ...activeconfig.learners]) {
                if (member.id !== this.config.nodeId) {
                    await this.transport.addPeer?.(member.id, member.address);
                }
            }
            this.transport.onMessage(async (from, message) => {
                return await this.rpcHandler.handleIncomingMessage(from, message, {
                    onRequestVote: async (request, from) => {
                        return await this.stateMachine.handleRequestVote(request, from);
                    },
                    onAppendEntries: async (request, from) => {
                        return await this.stateMachine.handleAppendEntries(request, from);
                    },
                    onInstallSnapshot: async (from, request) => {
                        return await this.stateMachine.handleInstallSnapshot(from, request);
                    }
                });
            });
            await this.stateMachine.start();
            this.startApplyLoop();
            this.started = true;
            this.logger.info(`Node ${this.config.nodeId} started successfully`);
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "NodeRecovered",
                term: restoredTerm,
                logLength: lastLogIndex,
                commitIndex: this.volatileState.getCommitIndex(),
                snapshotIndex: this.logManager.getSnapshotIndex(),
            });
        }
        catch (error) {
            this.logger.error(`Failed to start node ${this.config.nodeId}`, error);
            throw new Error_1.RaftError(`Failed to start node: ${error.message}`, 'NodeStartFailed');
        }
    }
    /**
     * Stops node services and releases runtime resources.
     *
     * @throws RaftError When node is not started.
     * @throws RaftError When shutdown fails.
     */
    async stop() {
        if (!this.started) {
            throw new Error_1.RaftError(`Node ${this.config.nodeId} is not started`, 'NodeNotStarted');
        }
        this.logger.info(`Stopping Raft node ${this.config.nodeId}`);
        try {
            this.stopApplyLoop();
            await this.stateMachine.stop();
            if (this.transport.isStarted()) {
                await this.transport.stop();
            }
            if (this.nodeStorage.isOpen()) {
                await this.nodeStorage.close();
            }
            this.started = false;
            this.logger.info(`Node ${this.config.nodeId} stopped successfully`);
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "NodeCrashed",
                reason: "stopped"
            });
        }
        catch (error) {
            this.logger.error(`Failed to stop node ${this.config.nodeId}`, error);
            throw new Error_1.RaftError(`Failed to stop node: ${error.message}`, 'NodeStopFailed');
        }
    }
    /**
     * Submits a client command through the leader path and waits for commit.
     *
     * @param command Command payload to replicate.
     * @returns Submission result containing success/failure details.
     */
    async submitCommand(command) {
        const appendResult = await this.commandLock.runExclusive(async () => {
            if (!this.started) {
                return { success: false, error: 'Node is not started' };
            }
            if (!this.stateMachine.isLeader()) {
                return { success: false, leaderId: this.stateMachine.getCurrentLeader() ?? undefined, error: 'Not the leader' };
            }
            try {
                const term = this.persistentState.getCurrentTerm();
                const idx = await this.logManager.appendCommand(command, term);
                if (!this.stateMachine.isLeader() || this.persistentState.getCurrentTerm() !== term) {
                    this.logger.warn(`Node ${this.config.nodeId} is no longer the leader or term has changed after appending command. Current term: ${this.persistentState.getCurrentTerm()}, expected term: ${term}`);
                    return { success: false, leaderId: this.stateMachine.getCurrentLeader() ?? undefined, error: 'Not the leader or term has changed' };
                }
                this.logger.info(`Leader ${this.config.nodeId} appended command to log at index ${idx} for term ${term}`);
                return { success: true, index: idx, term: term };
            }
            catch (error) {
                this.logger.error(`Error appending command to log`, error);
                return { success: false, error: error.message };
            }
        });
        if (!appendResult.success) {
            return appendResult;
        }
        const { index: idx, term } = appendResult;
        try {
            await this.triggerReplication();
            if (!this.stateMachine.isLeader() || this.persistentState.getCurrentTerm() !== term) {
                this.logger.warn(`Node ${this.config.nodeId} is no longer the leader or term has changed after triggering replication. Current term: ${this.persistentState.getCurrentTerm()}, expected term: ${term}`);
                return { success: false, leaderId: this.stateMachine.getCurrentLeader() ?? undefined, error: 'Not the leader or term has changed' };
            }
            const committed = await this.waitForCommit(idx, 5000, term);
            if (committed) {
                this.logger.info(`Command at index ${idx} committed successfully`);
                return { success: true, index: idx };
            }
            else {
                this.logger.warn(`Command at index ${idx} failed to commit within timeout`);
                return { success: false, error: 'Failed to commit command within timeout' };
            }
        }
        catch (error) {
            this.logger.error(`Error submitting command`, error);
            return { success: false, error: error.message };
        }
    }
    /** Returns the node's current Raft role/state. */
    getState() {
        return this.stateMachine.getCurrentState();
    }
    /** Returns true when this node currently acts as leader. */
    isLeader() {
        return this.stateMachine.isLeader();
    }
    /** Returns the known leader identifier, or null if currently unknown. */
    getLeaderId() {
        return this.stateMachine.getCurrentLeader();
    }
    /** Returns the current persisted term. */
    getCurrentTerm() {
        return this.persistentState.getCurrentTerm();
    }
    /** Returns the highest commit index known by this node. */
    getCommittedIndex() {
        return this.volatileState.getCommitIndex();
    }
    /** Returns the highest log index applied to the application state machine. */
    getLastApplied() {
        return this.volatileState.getLastApplied();
    }
    /** Returns the highest log index currently stored. */
    getLastLogIndex() {
        return this.logManager.getLastIndex();
    }
    /** Returns this node identifier. */
    getNodeId() {
        return this.config.nodeId;
    }
    /** Returns the current application state machine state projection. */
    getApplicationState() {
        return this.applicationStateMachine.getState();
    }
    /** Returns true when lifecycle start completed and stop has not been called. */
    isStarted() {
        return this.started;
    }
    /**
     * Reads a range of log entries.
     *
     * @param startIndex Inclusive start index.
     * @param endIndex Inclusive end index.
     * @returns Entries in the requested index range.
     */
    async getEntries(startIndex, endIndex) {
        return await this.logManager.getEntries(startIndex, endIndex);
    }
    /** Starts the background loop that applies committed entries in order. */
    startApplyLoop() {
        if (this.applyLoopRunning) {
            return;
        }
        this.applyLoopRunning = true;
        const runApplyLoop = async () => {
            while (this.applyLoopRunning) {
                try {
                    await this.applyCommittedEntries();
                }
                catch (error) {
                    if (error instanceof Error_1.RaftError && error.code === 'ApplyEntryFailed') {
                        this.logger.error(`Failed to apply log entry, stopping node to prevent inconsistency`, error);
                        this.applyLoopRunning = false;
                        this.bus.emit({
                            eventId: crypto.randomUUID(),
                            timestamp: performance.now(),
                            wallTime: Date.now(),
                            nodeId: this.config.nodeId,
                            type: "FatalError",
                            reason: "ApplyEntryFailed",
                            error: error.message,
                        });
                        this.started = false;
                    }
                    this.logger.error(`Error in apply loop`, error);
                }
                await new Promise(resolve => this.clock.setTimeout(() => resolve(), 10));
            }
        };
        runApplyLoop();
    }
    /** Stops the background apply loop at the next loop boundary. */
    stopApplyLoop() {
        this.applyLoopRunning = false;
    }
    /**
     * Applies committed but not-yet-applied entries to the application state machine.
     *
     * @remarks
     * Application is serialized by applyLock to preserve strict in-order behavior.
     * Snapshot-covered ranges are skipped and lastApplied is advanced accordingly.
     *
     * @throws RaftError When applying an entry fails.
     */
    async applyCommittedEntries() {
        await this.applyLock.runExclusive(async () => {
            while (true) {
                const lastApplied = this.volatileState.getLastApplied();
                const commitIndex = this.volatileState.getCommitIndex();
                if (lastApplied >= commitIndex) {
                    break;
                }
                const nextIndex = lastApplied + 1;
                const snapshotIndex = this.logManager.getSnapshotIndex();
                if (nextIndex <= snapshotIndex) {
                    this.volatileState.setLastApplied(snapshotIndex);
                    this.logger.info(`Skipping applying log entries up to index ${snapshotIndex} since they are included in the snapshot`);
                    continue;
                }
                const entry = await this.logManager.getEntry(nextIndex);
                if (!entry) {
                    this.logger.error(`Failed to retrieve log entry at index ${nextIndex} for application`);
                    break;
                }
                if (entry.index !== nextIndex) {
                    this.logger.error(`Log entry index mismatch at index ${nextIndex}. Expected ${nextIndex} but got ${entry.index}`);
                    break;
                }
                try {
                    if (entry.type === LogEntry_1.LogEntryType.CONFIG) {
                        this.logger.info('skipping CONFIG entry');
                    }
                    else if (entry.type === LogEntry_1.LogEntryType.NOOP) {
                        this.logger.info('skipping NOOP entry');
                    }
                    else {
                        const result = await this.applicationStateMachine.apply(entry.command);
                        this.logger.info(`Applied log entry at index ${nextIndex} with command ${JSON.stringify(entry.command)}, result: ${JSON.stringify(result)}`);
                    }
                    this.volatileState.setLastApplied(nextIndex);
                    const currentLastApplied = this.volatileState.getLastApplied();
                    const lastSnapshotIndex = this.snapshotManager.getSnapshotMetadata()?.lastIncludedIndex ?? 0;
                    if (currentLastApplied - lastSnapshotIndex >= this.snapshotThreshold) {
                        await this.takeSnapshot();
                    }
                }
                catch (error) {
                    this.logger.error(`Error applying log entry at index ${nextIndex} with command ${JSON.stringify(entry.command)}`, error);
                    throw new Error_1.RaftError(`Failed to apply log entry at index ${nextIndex}: ${error.message}`, 'ApplyEntryFailed');
                }
            }
        });
    }
    /** Triggers replication if and only if this node is currently leader. */
    async triggerReplication() {
        if (this.stateMachine.isLeader()) {
            await this.stateMachine.triggerReplication();
        }
    }
    /**
     * Proposes adding a node to cluster membership.
     *
     * @param nodeId Node identifier to add.
     * @param address Transport address for the new node.
     * @param asLearner When true, adds the node as learner instead of voter.
     * @returns True when configuration change is committed.
     */
    async addServer(nodeId, address, asLearner = false) {
        if (!this.started) {
            this.logger.warn(`Node ${this.config.nodeId} is not started, cannot add server ${nodeId}`);
            return false;
        }
        if (!this.stateMachine.isLeader()) {
            this.logger.warn(`Node ${this.config.nodeId} is not the leader, cannot add server ${nodeId}`);
            return false;
        }
        if (this.configManager.hasPendingChange()) {
            this.logger.warn(`Node ${this.config.nodeId} already has a pending configuration change, cannot add server ${nodeId} until it is committed`);
            return false;
        }
        const currentConfig = this.configManager.getActiveConfig();
        if (currentConfig.voters.some(m => m.id === nodeId) || currentConfig.learners.some(m => m.id === nodeId)) {
            this.logger.warn(`Node ${nodeId} is already part of the cluster configuration, cannot add again`);
            return false;
        }
        await this.transport.addPeer?.(nodeId, address);
        const newConfig = asLearner
            ? { voters: currentConfig.voters, learners: [...currentConfig.learners, { id: nodeId, address: address }] }
            : { voters: [...currentConfig.voters, { id: nodeId, address: address }], learners: currentConfig.learners };
        const result = await this.submitConfigChange(newConfig);
        this.logger.info(`Initiated adding server ${nodeId} as ${asLearner ? 'learner' : 'voter'} to the cluster`);
        if (result) {
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "ServerAdded",
                addedNodeId: nodeId,
                asLearner: asLearner,
                config: this.configManager.getCommittedConfig()
            });
        }
        else {
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "ConfigChangeRejected",
                voters: newConfig.voters,
                learners: newConfig.learners,
                reason: "Failed to commit configuration change"
            });
        }
        return result;
    }
    /**
     * Proposes removing a node from cluster membership.
     *
     * @param nodeId Node identifier to remove.
     * @returns True when configuration change is committed.
     */
    async removeServer(nodeId) {
        if (!this.started) {
            this.logger.warn(`Node ${this.config.nodeId} is not started, cannot remove server ${nodeId}`);
            return false;
        }
        if (!this.stateMachine.isLeader()) {
            this.logger.warn(`Node ${this.config.nodeId} is not the leader, cannot remove server ${nodeId}`);
            return false;
        }
        if (this.configManager.hasPendingChange()) {
            this.logger.warn(`Node ${this.config.nodeId} already has a pending configuration change, cannot remove server ${nodeId} until it is committed`);
            return false;
        }
        const currentConfig = this.configManager.getActiveConfig();
        if (!currentConfig.voters.some(m => m.id === nodeId) && !currentConfig.learners.some(m => m.id === nodeId)) {
            this.logger.warn(`Node ${nodeId} is not part of the cluster configuration, cannot remove`);
            return false;
        }
        if (currentConfig.voters.some(m => m.id === nodeId) && currentConfig.voters.length <= 2) {
            this.logger.warn(`Cannot remove voter ${nodeId} since it would leave the cluster with less than 2 voters`);
            return false;
        }
        const newConfig = {
            voters: currentConfig.voters.filter(m => m.id !== nodeId),
            learners: currentConfig.learners.filter(m => m.id !== nodeId)
        };
        const result = await this.submitConfigChange(newConfig);
        if (result) {
            await this.transport.removePeer?.(nodeId);
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "ServerRemoved",
                removedNodeId: nodeId,
                config: this.configManager.getCommittedConfig()
            });
        }
        return result;
    }
    /**
     * Proposes promoting a learner to voter.
     *
     * @param nodeId Learner node identifier.
     * @returns True when configuration change is committed.
     */
    async promoteServer(nodeId) {
        if (!this.started) {
            this.logger.warn(`Node ${this.config.nodeId} is not started, cannot promote server ${nodeId}`);
            return false;
        }
        if (!this.stateMachine.isLeader()) {
            this.logger.warn(`Node ${this.config.nodeId} is not the leader, cannot promote server ${nodeId}`);
            return false;
        }
        if (this.configManager.hasPendingChange()) {
            this.logger.warn(`Node ${this.config.nodeId} already has a pending configuration change, cannot promote server ${nodeId} until it is committed`);
            return false;
        }
        const currentConfig = this.configManager.getActiveConfig();
        if (!currentConfig.learners.some(m => m.id === nodeId)) {
            this.logger.warn(`Node ${nodeId} is not a learner, cannot promote`);
            return false;
        }
        const memberToPromote = currentConfig.learners.find(m => m.id === nodeId);
        const newConfig = {
            voters: [...currentConfig.voters, memberToPromote],
            learners: currentConfig.learners.filter(m => m.id !== nodeId)
        };
        const result = await this.submitConfigChange(newConfig);
        this.logger.info(`Initiated promoting server ${nodeId} to voter`);
        if (result) {
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "LearnerPromoted",
                promotedNodeId: nodeId,
                config: this.configManager.getCommittedConfig()
            });
        }
        return result;
    }
    /**
     * Adds a transport peer without changing cluster configuration.
     *
     * @param nodeId Peer node identifier.
     * @param address Peer transport address.
     */
    async registerPeer(nodeId, address) {
        await this.transport.addPeer?.(nodeId, address);
    }
    /**
     * Removes a transport peer without changing cluster configuration.
     *
     * @param nodeId Peer node identifier.
     */
    async removePeer(nodeId) {
        this.transport.removePeer?.(nodeId);
    }
    /**
     * Appends and commits a cluster configuration entry.
     *
     * @param newConfig Configuration to append and attempt to commit.
     * @returns True when the configuration entry commits in the current leader term.
     */
    async submitConfigChange(newConfig) {
        let capturedIndex = null;
        let capturedTerm = null;
        const appendResult = await this.commandLock.runExclusive(async () => {
            const term = this.persistentState.getCurrentTerm();
            const idx = await this.logManager.appendConfigEntry(newConfig, term);
            this.configManager.applyConfigEntry(newConfig);
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "ConfigChanged",
                voters: newConfig.voters,
                learners: newConfig.learners,
                commited: false
            });
            if (!this.stateMachine.isLeader() || this.persistentState.getCurrentTerm() !== term) {
                this.logger.warn(`Node ${this.config.nodeId} is no longer the leader or term has changed after appending config entry. Current term: ${this.persistentState.getCurrentTerm()}, expected term: ${term}`);
                return false;
            }
            capturedIndex = idx;
            capturedTerm = term;
            return true;
        });
        if (!appendResult || capturedIndex === null || capturedTerm === null) {
            return false;
        }
        await this.triggerReplication();
        const committed = await this.waitForCommit(capturedIndex, 5000, capturedTerm);
        if (committed) {
            this.bus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.config.nodeId,
                type: "ConfigChanged",
                voters: newConfig.voters,
                learners: newConfig.learners,
                commited: true
            });
        }
        return committed;
    }
    /**
     * Waits for an index to commit while leadership and term remain valid.
     *
     * @param index Log index to wait for.
     * @param timeoutMs Maximum wait duration in milliseconds.
     * @param term Leader term captured when the entry was appended.
     * @returns True if committed before timeout and before losing leadership/term.
     */
    async waitForCommit(index, timeoutMs, term) {
        return new Promise((resolve) => {
            const startTime = this.clock.now();
            if (this.volatileState.getCommitIndex() >= index) {
                resolve(true);
                return;
            }
            if (!this.commitWaiters.has(index)) {
                this.commitWaiters.set(index, []);
            }
            const callback = (committed) => {
                resolve(committed);
            };
            this.commitWaiters.get(index).push(callback);
            const timeoutHandle = this.clock.setTimeout(() => {
                const waiters = this.commitWaiters.get(index);
                if (waiters) {
                    const idx = waiters.indexOf(callback);
                    if (idx !== -1) {
                        waiters.splice(idx, 1);
                    }
                    if (waiters.length === 0) {
                        this.commitWaiters.delete(index);
                    }
                }
                const committed = this.volatileState.getCommitIndex() >= index;
                resolve(committed);
            }, timeoutMs);
            const checkLeadership = () => {
                if (!this.stateMachine.isLeader() || this.persistentState.getCurrentTerm() !== term) {
                    this.clock.clearTimeout(timeoutHandle);
                    const waiters = this.commitWaiters.get(index);
                    if (waiters) {
                        const idx = waiters.indexOf(callback);
                        if (idx !== -1) {
                            waiters.splice(idx, 1);
                        }
                    }
                    resolve(false);
                    return;
                }
                if (this.clock.now() - startTime < timeoutMs) {
                    this.clock.setTimeout(checkLeadership, 100);
                }
            };
            this.clock.setTimeout(checkLeadership, 100);
        });
    }
    /**
     * Resolves pending commit waiters at or below the provided commit index.
     *
     * @param newCommitIndex Latest committed index.
     */
    notifyCommitWaiters(newCommitIndex) {
        for (const [index, resolvers] of this.commitWaiters.entries()) {
            if (index <= newCommitIndex) {
                resolvers.forEach(resolve => resolve(true));
                this.commitWaiters.delete(index);
            }
        }
    }
    /**
     * Captures a new snapshot and compacts log entries up to lastApplied.
     *
     * @remarks
     * Snapshot metadata includes committed cluster configuration to ensure cluster
     * membership can be reconstructed during recovery.
     */
    async takeSnapshot() {
        const snapshotIndex = this.volatileState.getLastApplied();
        const snapshotTerm = await this.logManager.getTermAtIndex(snapshotIndex);
        if (snapshotTerm === null) {
            this.logger.error(`Failed to get term for snapshot index ${snapshotIndex}, skipping snapshot`);
            return;
        }
        const data = await this.applicationStateMachine.takeSnapshot();
        await this.snapshotManager.saveSnapshot({
            lastIncludedIndex: snapshotIndex,
            lastIncludedTerm: snapshotTerm,
            data: data,
            config: this.configManager.getCommittedConfig()
        });
        await this.logManager.discardEntriesUpTo(snapshotIndex, snapshotTerm);
        this.logger.info(`Took snapshot at index ${snapshotIndex} and term ${snapshotTerm}, discarded log entries up to index ${snapshotIndex}`);
        this.bus.emit({
            eventId: crypto.randomUUID(),
            timestamp: performance.now(),
            wallTime: Date.now(),
            nodeId: this.config.nodeId,
            type: "SnapshotTaken",
            lastIncludedIndex: snapshotIndex,
            lastIncludedTerm: snapshotTerm,
            snapshotSizeBytes: data.length
        });
    }
}
exports.RaftNode = RaftNode;
//# sourceMappingURL=RaftNode.js.map