import { NodeId } from "../core/Config";
import { RPCMessage } from "../rpc/RPCTypes";
import { Random } from "../util/Random";
import { Transport, MessageHandler } from "./Transport";
/**
 * In-memory transport used for deterministic tests and failure simulation.
 */
export declare class MockTransport implements Transport {
    private readonly nodeId;
    private readonly random;
    private handler;
    private started;
    private dropRate;
    private static transports;
    private static partitions;
    private static blockedPairs;
    constructor(nodeId: NodeId, random?: Random);
    /** Registers this transport instance in the shared in-memory transport map. */
    start(): Promise<void>;
    /** Stops this transport instance and unregisters it from the shared in-memory transport map. */
    stop(): Promise<void>;
    /** Returns true when transport is started. */
    isStarted(): boolean;
    /**
     * Sends an RPC message to a peer with optional simulated failures.
     */
    send(peerId: NodeId, message: RPCMessage): Promise<RPCMessage>;
    /** Registers inbound message handler for this transport instance. */
    onMessage(handler: MessageHandler): void;
    /** Sets local packet drop probability for this node. */
    setDropRate(dropRate: number): void;
    /** Sets packet drop probability for a registered node by id. */
    static setDropRate(nodeId: NodeId, dropRate: number): void;
    /** Returns local packet drop probability for this node. */
    getDropRate(): number;
    /** Creates simulated network partition groups. */
    static partition(...groups: NodeId[][]): void;
    /** Clears all partition groups. */
    static healPartition(): void;
    /** Returns true when two nodes are in different simulated partitions. */
    static isPartitioned(nodeA: NodeId, nodeB: NodeId): boolean;
    /** Resets global mock transport state. */
    static reset(): void;
    /** Returns list of currently registered node ids. */
    static getRegisteredNodes(): NodeId[];
    /** Simulates a bidirectional link cut between two nodes. */
    static cutLink(nodeA: NodeId, nodeB: NodeId): void;
    /** Heals a previously cut bidirectional link between two nodes. */
    static healLink(nodeA: NodeId, nodeB: NodeId): void;
    /** Heals all cut links. */
    static healAllLinks(): void;
    /** Returns true when link between two nodes is currently blocked. */
    static isLinkBlocked(nodeA: NodeId, nodeB: NodeId): boolean;
}
//# sourceMappingURL=MockTransport.d.ts.map