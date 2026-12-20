import { NodeId } from "../core/Config";
/**
 * Cluster member identity and transport address.
 */
export interface ClusterMember {
    id: NodeId;
    address: string;
}
/**
 * Cluster membership split into voters and learners.
 */
export interface ClusterConfig {
    voters: ClusterMember[];
    learners: ClusterMember[];
}
/**
 * Compares two configurations by voter and learner membership ids.
 */
export declare function clusterConfigsEqual(a: ClusterConfig, b: ClusterConfig): boolean;
/** Returns true when node is a voter in config. */
export declare function isVoter(config: ClusterConfig, nodeId: NodeId): boolean;
/** Returns true when node is a learner in config. */
export declare function isLearner(config: ClusterConfig, nodeId: NodeId): boolean;
/** Returns true when node is either voter or learner in config. */
export declare function isNodeInCluster(config: ClusterConfig, nodeId: NodeId): boolean;
/** Returns majority quorum size for current voter set. */
export declare function getQuorumSize(config: ClusterConfig): number;
//# sourceMappingURL=ClusterConfig.d.ts.map