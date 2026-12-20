"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConfigManager = void 0;
const Error_1 = require("../util/Error");
const ClusterConfig_1 = require("./ClusterConfig");
/**
 * Manages active and committed cluster configurations with persistent storage backing.
 *
 * @remarks
 * Active config tracks the latest configuration seen in the log, which may include
 * an uncommitted joint configuration. Committed config reflects the last durably
 * stored configuration and is the source of truth for quorum and membership queries.
 */
class ConfigManager {
    constructor(configStorage, initialConfig) {
        this.configStorage = configStorage;
        this.initialized = false;
        this.activeConfig = initialConfig;
        this.committedConfig = initialConfig;
    }
    /**
     * Loads committed configuration from storage, overriding the bootstrap config.
     *
     * @returns Persisted config when present, otherwise null.
     */
    async initialize() {
        if (this.initialized) {
            return this.committedConfig;
        }
        const data = await this.configStorage.read();
        if (!data) {
            this.initialized = true;
            return null;
        }
        const persistedConfig = { voters: data.voters, learners: data.learners };
        this.activeConfig = persistedConfig;
        this.committedConfig = persistedConfig;
        this.initialized = true;
        return persistedConfig;
    }
    /**
     * Applies an uncommitted configuration entry seen in the log.
     *
     * @param config New configuration to use as active.
     */
    applyConfigEntry(config) {
        this.ensureInitialized();
        this.activeConfig = config;
    }
    /**
     * Persists and commits a configuration when its log entry is committed.
     *
     * @param config Configuration to persist and mark as committed.
     */
    async commitConfig(config) {
        this.ensureInitialized();
        await this.configStorage.write(config.voters, config.learners);
        this.committedConfig = config;
    }
    /** Returns the latest seen configuration, which may be uncommitted. */
    getActiveConfig() {
        this.ensureInitialized();
        return this.activeConfig;
    }
    /** Returns the last durably committed configuration. */
    getCommittedConfig() {
        this.ensureInitialized();
        return this.committedConfig;
    }
    /** Returns node ids of all current active voters. */
    getVoters() {
        this.ensureInitialized();
        return this.activeConfig.voters.map(v => v.id);
    }
    /** Returns node ids of all current active learners. */
    getLearners() {
        this.ensureInitialized();
        return this.activeConfig.learners.map(l => l.id);
    }
    /**
     * Returns node ids of all active members except the provided self id.
     *
     * @param selfId Node id to exclude.
     * @returns Node ids of all voters and learners except self.
     */
    getAllPeers(selfId) {
        this.ensureInitialized();
        return [...this.activeConfig.voters, ...this.activeConfig.learners]
            .map(m => m.id)
            .filter(id => id !== selfId);
    }
    /**
     * Returns the transport address for a given node id from the active configuration.
     *
     * @param nodeId Node to look up.
     * @returns Transport address, or null when not found.
     */
    getMemberAddress(nodeId) {
        this.ensureInitialized();
        const member = [...this.activeConfig.voters, ...this.activeConfig.learners]
            .find(m => m.id === nodeId);
        return member?.address ?? null;
    }
    /** Returns all active voters and learners as full ClusterMember objects. */
    getAllMembers() {
        this.ensureInitialized();
        return [...this.activeConfig.voters, ...this.activeConfig.learners];
    }
    /** Returns the quorum size required for decisions in the active configuration. */
    getQuorumSize() {
        this.ensureInitialized();
        return (0, ClusterConfig_1.getQuorumSize)(this.activeConfig);
    }
    /**
     * Returns true when the given node is a voter in the active configuration.
     *
     * @param nodeId Node id to check.
     */
    isVoter(nodeId) {
        this.ensureInitialized();
        return (0, ClusterConfig_1.isVoter)(this.activeConfig, nodeId);
    }
    /**
     * Returns true when the given node is a learner in the active configuration.
     *
     * @param nodeId Node id to check.
     */
    isLearner(nodeId) {
        this.ensureInitialized();
        return (0, ClusterConfig_1.isLearner)(this.activeConfig, nodeId);
    }
    /** Returns true when active config differs from committed config. */
    hasPendingChange() {
        this.ensureInitialized();
        return !(0, ClusterConfig_1.clusterConfigsEqual)(this.activeConfig, this.committedConfig);
    }
    /** Throws if initialize() has not been called. */
    ensureInitialized() {
        if (!this.initialized) {
            throw new Error_1.StorageError("ConfigManager is not initialized. Call initialize() before using.");
        }
    }
}
exports.ConfigManager = ConfigManager;
//# sourceMappingURL=ConfigManager.js.map