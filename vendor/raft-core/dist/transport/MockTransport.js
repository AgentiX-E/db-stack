"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MockTransport = void 0;
const Error_1 = require("../util/Error");
const Random_1 = require("../util/Random");
/**
 * In-memory transport used for deterministic tests and failure simulation.
 */
class MockTransport {
    constructor(nodeId, random = new Random_1.SystemRandom()) {
        this.nodeId = nodeId;
        this.random = random;
        this.handler = null;
        this.started = false;
        this.dropRate = 0;
    }
    /** Registers this transport instance in the shared in-memory transport map. */
    async start() {
        if (this.started) {
            throw new Error_1.NetworkError(`Transport for node ${this.nodeId} is already started.`);
        }
        this.started = true;
        MockTransport.transports.set(this.nodeId, this);
    }
    /** Stops this transport instance and unregisters it from the shared in-memory transport map. */
    async stop() {
        if (!this.started) {
            throw new Error_1.NetworkError(`Transport for node ${this.nodeId} is not started.`);
        }
        this.started = false;
        this.handler = null;
        MockTransport.transports.delete(this.nodeId);
    }
    /** Returns true when transport is started. */
    isStarted() {
        return this.started;
    }
    /**
     * Sends an RPC message to a peer with optional simulated failures.
     */
    async send(peerId, message) {
        if (!this.started) {
            throw new Error_1.NetworkError(`Transport for node ${this.nodeId} is not started.`);
        }
        // changed drop rate from only effect on sending to also experience dropped incoming messages
        const peerTransport = MockTransport.transports.get(peerId);
        const effectiveDropRate = Math.max(this.dropRate, peerTransport?.getDropRate() ?? 0);
        if (this.random.nextFloat() < effectiveDropRate) {
            throw new Error_1.NetworkError(`Message from ${this.nodeId} to ${peerId} was dropped due to simulated network conditions.`);
        }
        if (MockTransport.isPartitioned(this.nodeId, peerId)) {
            throw new Error_1.NetworkError(`Message from ${this.nodeId} to ${peerId} was dropped due to network partition.`);
        }
        if (MockTransport.isLinkBlocked(this.nodeId, peerId)) {
            throw new Error_1.NetworkError(`Message from ${this.nodeId} to ${peerId} was dropped due to cut link.`);
        }
        if (!peerTransport || !peerTransport.isStarted()) {
            throw new Error_1.NetworkError(`Peer ${peerId} is not available.`);
        }
        if (!peerTransport.handler) {
            throw new Error_1.NetworkError(`Peer ${peerId} does not have a message handler registered.`);
        }
        try {
            return await peerTransport.handler(this.nodeId, message);
        }
        catch (error) {
            throw new Error_1.NetworkError(`Failed to send message from ${this.nodeId} to ${peerId}: ${error.message}`, error);
        }
    }
    /** Registers inbound message handler for this transport instance. */
    onMessage(handler) {
        this.handler = handler;
    }
    /** Sets local packet drop probability for this node. */
    setDropRate(dropRate) {
        if (typeof dropRate !== "number" || dropRate < 0 || dropRate > 1) {
            throw new Error_1.NetworkError(`Invalid drop rate: ${dropRate}. Drop rate must be a number between 0 and 1.`);
        }
        this.dropRate = dropRate;
    }
    /** Sets packet drop probability for a registered node by id. */
    static setDropRate(nodeId, dropRate) {
        const transport = MockTransport.transports.get(nodeId);
        if (!transport) {
            return;
        }
        transport.setDropRate(dropRate);
    }
    /** Returns local packet drop probability for this node. */
    getDropRate() {
        return this.dropRate;
    }
    /** Creates simulated network partition groups. */
    static partition(...groups) {
        MockTransport.partitions = groups.map(group => new Set(group));
    }
    /** Clears all partition groups. */
    static healPartition() {
        MockTransport.partitions = [];
    }
    /** Returns true when two nodes are in different simulated partitions. */
    static isPartitioned(nodeA, nodeB) {
        if (MockTransport.partitions.length === 0) {
            return false;
        }
        let fromPartition = null;
        let toPartition = null;
        for (const partition of MockTransport.partitions) {
            if (partition.has(nodeA)) {
                fromPartition = partition;
            }
            if (partition.has(nodeB)) {
                toPartition = partition;
            }
            if (fromPartition && toPartition) {
                break;
            }
        }
        if (!fromPartition) {
            fromPartition = new Set([nodeA]);
        }
        if (!toPartition) {
            toPartition = new Set([nodeB]);
        }
        return fromPartition !== toPartition;
    }
    /** Resets global mock transport state. */
    static reset() {
        MockTransport.transports.clear();
        MockTransport.partitions = [];
        MockTransport.blockedPairs.clear();
    }
    /** Returns list of currently registered node ids. */
    static getRegisteredNodes() {
        return Array.from(MockTransport.transports.keys());
    }
    /** Simulates a bidirectional link cut between two nodes. */
    static cutLink(nodeA, nodeB) {
        MockTransport.blockedPairs.add(`${nodeA}-${nodeB}`);
        MockTransport.blockedPairs.add(`${nodeB}-${nodeA}`);
    }
    /** Heals a previously cut bidirectional link between two nodes. */
    static healLink(nodeA, nodeB) {
        MockTransport.blockedPairs.delete(`${nodeA}-${nodeB}`);
        MockTransport.blockedPairs.delete(`${nodeB}-${nodeA}`);
    }
    /** Heals all cut links. */
    static healAllLinks() {
        MockTransport.blockedPairs.clear();
    }
    /** Returns true when link between two nodes is currently blocked. */
    static isLinkBlocked(nodeA, nodeB) {
        return MockTransport.blockedPairs.has(`${nodeA}-${nodeB}`);
    }
}
exports.MockTransport = MockTransport;
MockTransport.transports = new Map();
MockTransport.partitions = [];
MockTransport.blockedPairs = new Set();
//# sourceMappingURL=MockTransport.js.map