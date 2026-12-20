import { NodeId } from "../core/Config";
import { RequestVoteRequest, RequestVoteResponse, AppendEntriesRequest, AppendEntriesResponse, RPCMessage, InstallSnapshotRequest, InstallSnapshotResponse } from "./RPCTypes";
import { Transport } from "../transport/Transport";
import { Logger } from "../util/Logger";
import { Clock } from "../timing/Clock";
import { RaftEventBus } from "../events/RaftEvents";
/**
 * Optional send behavior for outbound RPC calls.
 */
export interface RPCSendOptions {
    /** Per-request timeout override in milliseconds. */
    timeoutMs?: number;
}
/**
 * RPC handler contract for outbound Raft protocol calls.
 */
export interface RPCHandlerInterface {
    sendRequestVote(peerId: NodeId, request: RequestVoteRequest, options?: RPCSendOptions): Promise<RequestVoteResponse>;
    sendAppendEntries(peerId: NodeId, request: AppendEntriesRequest, options?: RPCSendOptions): Promise<AppendEntriesResponse>;
    sendInstallSnapshot(peerId: NodeId, request: InstallSnapshotRequest, options?: RPCSendOptions): Promise<InstallSnapshotResponse>;
}
/**
 * Transport-facing RPC utility for sending and dispatching Raft messages.
 *
 * @remarks
 * Performs message validation, timeout handling, response type checks, and event
 * emission around protocol traffic.
 */
export declare class RPCHandler implements RPCHandlerInterface {
    private nodeId;
    private transport;
    private logger;
    private clock;
    private eventBus;
    private static readonly default_timeout_ms;
    constructor(nodeId: NodeId, transport: Transport, logger: Logger, clock: Clock, eventBus?: RaftEventBus);
    /**
     * Sends a RequestVote RPC and validates the corresponding response type.
     *
     * @param peerId Target peer id.
     * @param request RequestVote payload.
     * @param options Optional timeout override.
     * @returns RequestVote response payload.
     */
    sendRequestVote(peerId: NodeId, request: RequestVoteRequest, options?: RPCSendOptions): Promise<RequestVoteResponse>;
    /**
     * Sends an AppendEntries RPC and validates the corresponding response type.
     *
     * @param peerId Target peer id.
     * @param request AppendEntries payload.
     * @param options Optional timeout override.
     * @returns AppendEntries response payload.
     */
    sendAppendEntries(peerId: NodeId, request: AppendEntriesRequest, options?: RPCSendOptions): Promise<AppendEntriesResponse>;
    /**
     * Sends an InstallSnapshot RPC and validates the corresponding response type.
     *
     * @param peerId Target peer id.
     * @param request InstallSnapshot payload.
     * @param options Optional timeout override.
     * @returns InstallSnapshot response payload.
     */
    sendInstallSnapshot(peerId: NodeId, request: InstallSnapshotRequest, options?: RPCSendOptions): Promise<InstallSnapshotResponse>;
    /**
     * Sends one RPC message with timeout enforcement.
     *
     * @param peerId Target peer id.
     * @param message Outbound RPC message.
     * @param options Optional timeout override.
     * @returns Raw RPC response message from transport.
     * @throws RPCHandlerError On timeout.
     */
    private sendWithTimeout;
    /**
     * Dispatches incoming request message to protocol handlers and wraps response.
     *
     * @param from Sender node id.
     * @param message Incoming request message.
     * @param handler Handler set for each supported RPC request type.
     * @returns RPC response message for transport reply.
     * @throws RPCHandlerError When message type is unknown.
     */
    handleIncomingMessage(from: NodeId, message: RPCMessage, handler: {
        onRequestVote: (from: NodeId, request: RequestVoteRequest) => Promise<RequestVoteResponse>;
        onAppendEntries: (from: NodeId, request: AppendEntriesRequest) => Promise<AppendEntriesResponse>;
        onInstallSnapshot: (from: NodeId, request: InstallSnapshotRequest) => Promise<InstallSnapshotResponse>;
    }): Promise<RPCMessage>;
}
//# sourceMappingURL=RPCHandler.d.ts.map