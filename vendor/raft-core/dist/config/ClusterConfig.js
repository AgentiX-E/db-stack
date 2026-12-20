"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.clusterConfigsEqual = clusterConfigsEqual;
exports.isVoter = isVoter;
exports.isLearner = isLearner;
exports.isNodeInCluster = isNodeInCluster;
exports.getQuorumSize = getQuorumSize;
/**
 * Compares two configurations by voter and learner membership ids.
 */
function clusterConfigsEqual(a, b) {
    if (a.voters.length !== b.voters.length)
        return false;
    if (a.learners.length !== b.learners.length)
        return false;
    const aVoters = [...a.voters].map(m => m.id).sort();
    const bVoters = [...b.voters].map(m => m.id).sort();
    for (let i = 0; i < aVoters.length; i++) {
        if (aVoters[i] !== bVoters[i])
            return false;
    }
    const aLearners = [...a.learners].map(m => m.id).sort();
    const bLearners = [...b.learners].map(m => m.id).sort();
    for (let i = 0; i < aLearners.length; i++) {
        if (aLearners[i] !== bLearners[i])
            return false;
    }
    return true;
}
/** Returns true when node is a voter in config. */
function isVoter(config, nodeId) {
    return config.voters.some(m => m.id === nodeId);
}
/** Returns true when node is a learner in config. */
function isLearner(config, nodeId) {
    return config.learners.some(m => m.id === nodeId);
}
/** Returns true when node is either voter or learner in config. */
function isNodeInCluster(config, nodeId) {
    return isVoter(config, nodeId) || isLearner(config, nodeId);
}
/** Returns majority quorum size for current voter set. */
function getQuorumSize(config) {
    return Math.floor(config.voters.length / 2) + 1;
}
//# sourceMappingURL=ClusterConfig.js.map