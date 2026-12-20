import { NodeId } from "../core/Config";
import { ConfigStorage } from "../storage/interfaces/ConfigStorage";
import { ClusterConfig, ClusterMember } from "./ClusterConfig";
/**
 * Cluster configuration management contract.
 */
export interface ConfigManagerInterface {
    applyConfigEntry(config: ClusterConfig): void;
    commitConfig(config: ClusterConfig): Promise<void>;
    getActiveConfig(): ClusterConfig;
    getCommittedConfig(): ClusterConfig;
    getVoters(): NodeId[];
    getLearners(): NodeId[];
    getAllPeers(selfId: NodeId): NodeId[];
    getQuorumSize(): number;
    isVoter(nodeId: NodeId): boolean;
    isLearner(nodeId: NodeId): boolean;
    hasPendingChange(): boolean;
}
/**
 * Manages active and committed cluster configurations with persistent storage backing.
 *
 * @remarks
 * Active config tracks the latest configuration seen in the log, which may include
 * an uncommitted joint configuration. Committed config reflects the last durably
 * stored configuration and is the source of truth for quorum and membership queries.
 */
export declare class ConfigManager implements ConfigManagerInterface {
    private readonly configStorage;
    private activeConfig;
    private committedConfig;
    private initialized;
    constructor(configStorage: ConfigStorage, initialConfig: ClusterConfig);
    /**
     * Loads committed configuration from storage, overriding the bootstrap config.
     *
     * @returns Persisted config when present, otherwise null.
     */
    initialize(): Promise<ClusterConfig | null>;
    /**
     * Applies an uncommitted configuration entry seen in the log.
     *
     * @param config New configuration to use as active.
     */
    applyConfigEntry(config: ClusterConfig): void;
    /**
     * Persists and commits a configuration when its log entry is committed.
     *
     * @param config Configuration to persist and mark as committed.
     */
    commitConfig(config: ClusterConfig): Promise<void>;
    /** Returns the latest seen configuration, which may be uncommitted. */
    getActiveConfig(): ClusterConfig;
    /** Returns the last durably committed configuration. */
    getCommittedConfig(): ClusterConfig;
    /** Returns node ids of all current active voters. */
    getVoters(): NodeId[];
    /** Returns node ids of all current active learners. */
    getLearners(): NodeId[];
    /**
     * Returns node ids of all active members except the provided self id.
     *
     * @param selfId Node id to exclude.
     * @returns Node ids of all voters and learners except self.
     */
    getAllPeers(selfId: NodeId): NodeId[];
    /**
     * Returns the transport address for a given node id from the active configuration.
     *
     * @param nodeId Node to look up.
     * @returns Transport address, or null when not found.
     */
    getMemberAddress(nodeId: NodeId): string | null;
    /** Returns all active voters and learners as full ClusterMember objects. */
    getAllMembers(): ClusterMember[];
    /** Returns the quorum size required for decisions in the active configuration. */
    getQuorumSize(): number;
    /**
     * Returns true when the given node is a voter in the active configuration.
     *
     * @param nodeId Node id to check.
     */
    isVoter(nodeId: NodeId): boolean;
    /**
     * Returns true when the given node is a learner in the active configuration.
     *
     * @param nodeId Node id to check.
     */
    isLearner(nodeId: NodeId): boolean;
    /** Returns true when active config differs from committed config. */
    hasPendingChange(): boolean;
    /** Throws if initialize() has not been called. */
    private ensureInitialized;
}
//# sourceMappingURL=ConfigManager.d.ts.map