"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RPCHandler = void 0;
const RPCTypes_1 = require("./RPCTypes");
const Error_1 = require("../util/Error");
const EventBus_1 = require("../events/EventBus");
/**
 * Transport-facing RPC utility for sending and dispatching Raft messages.
 *
 * @remarks
 * Performs message validation, timeout handling, response type checks, and event
 * emission around protocol traffic.
 */
class RPCHandler {
    constructor(nodeId, transport, logger, clock, eventBus = new EventBus_1.NoOpEventBus()) {
        this.nodeId = nodeId;
        this.transport = transport;
        this.logger = logger;
        this.clock = clock;
        this.eventBus = eventBus;
    }
    /**
     * Sends a RequestVote RPC and validates the corresponding response type.
     *
     * @param peerId Target peer id.
     * @param request RequestVote payload.
     * @param options Optional timeout override.
     * @returns RequestVote response payload.
     */
    async sendRequestVote(peerId, request, options) {
        const message = {
            type: "RequestVote",
            direction: 'request',
            payload: request
        };
        (0, RPCTypes_1.validateRPCMessage)(message);
        this.logger.debug(`Node ${this.nodeId} sending RequestVote to ${peerId}: ${JSON.stringify(request)}`);
        const messageId = crypto.randomUUID();
        const sentAt = performance.now();
        this.eventBus.emit({
            eventId: crypto.randomUUID(),
            timestamp: sentAt,
            wallTime: Date.now(),
            nodeId: this.nodeId,
            type: "MessageSent",
            messageType: "RequestVote",
            messageId: messageId,
            fromNodeId: this.nodeId,
            toNodeId: peerId,
            term: request.term,
            payload: request
        });
        try {
            const response = await this.sendWithTimeout(peerId, message, options);
            if (!(0, RPCTypes_1.isRequestVoteResponseMessage)(response)) {
                throw new Error_1.RPCHandlerError(`Invalid response type for RequestVote: expected RequestVoteResponse, got ${response.type}`);
            }
            ;
            this.logger.debug(`Node ${this.nodeId} received RequestVoteResponse from ${peerId}: ${JSON.stringify(response.payload)}`);
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: "MessageReceived",
                messageType: "RequestVoteResponse",
                messageId: messageId,
                fromNodeId: peerId,
                toNodeId: this.nodeId,
                term: response.payload.term,
                payload: response.payload,
                latencyMs: performance.now() - sentAt
            });
            return response.payload;
        }
        catch (error) {
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: "MessageDropped",
                messageType: "RequestVote",
                messageId: messageId,
                fromNodeId: this.nodeId,
                toNodeId: peerId,
                term: request.term,
                reason: error instanceof Error_1.RPCHandlerError ? "timeout" : "peer down"
            });
            throw error;
        }
    }
    /**
     * Sends an AppendEntries RPC and validates the corresponding response type.
     *
     * @param peerId Target peer id.
     * @param request AppendEntries payload.
     * @param options Optional timeout override.
     * @returns AppendEntries response payload.
     */
    async sendAppendEntries(peerId, request, options) {
        const message = {
            type: "AppendEntries",
            direction: 'request',
            payload: request
        };
        (0, RPCTypes_1.validateRPCMessage)(message);
        this.logger.debug(`Node ${this.nodeId} sending AppendEntries to ${peerId}: ${JSON.stringify(request)}`);
        const messageId = crypto.randomUUID();
        const sentAt = performance.now();
        this.eventBus.emit({
            eventId: crypto.randomUUID(),
            timestamp: sentAt,
            wallTime: Date.now(),
            nodeId: this.nodeId,
            type: "MessageSent",
            messageType: "AppendEntries",
            messageId: messageId,
            fromNodeId: this.nodeId,
            toNodeId: peerId,
            term: request.term,
            payload: request
        });
        try {
            const response = await this.sendWithTimeout(peerId, message, options);
            if (!(0, RPCTypes_1.isAppendEntriesResponseMessage)(response)) {
                throw new Error_1.RPCHandlerError(`Invalid response type for AppendEntries: expected AppendEntriesResponse, got ${response.type}`);
            }
            this.logger.debug(`Node ${this.nodeId} received AppendEntriesResponse from ${peerId}: ${JSON.stringify(response.payload)}`);
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: "MessageReceived",
                messageType: "AppendEntriesResponse",
                messageId: messageId,
                fromNodeId: peerId,
                toNodeId: this.nodeId,
                term: response.payload.term,
                payload: response.payload,
                latencyMs: performance.now() - sentAt
            });
            return response.payload;
        }
        catch (error) {
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: "MessageDropped",
                messageType: "AppendEntries",
                messageId: messageId,
                fromNodeId: this.nodeId,
                toNodeId: peerId,
                term: request.term,
                reason: error instanceof Error_1.RPCHandlerError ? "timeout" : "peer down"
            });
            throw error;
        }
    }
    /**
     * Sends an InstallSnapshot RPC and validates the corresponding response type.
     *
     * @param peerId Target peer id.
     * @param request InstallSnapshot payload.
     * @param options Optional timeout override.
     * @returns InstallSnapshot response payload.
     */
    async sendInstallSnapshot(peerId, request, options) {
        const message = {
            type: "InstallSnapshot",
            direction: 'request',
            payload: request
        };
        (0, RPCTypes_1.validateRPCMessage)(message);
        const messageId = crypto.randomUUID();
        const sentAt = performance.now();
        this.eventBus.emit({
            eventId: crypto.randomUUID(),
            timestamp: sentAt,
            wallTime: Date.now(),
            nodeId: this.nodeId,
            type: "MessageSent",
            messageType: "InstallSnapshotRequest",
            messageId: messageId,
            fromNodeId: this.nodeId,
            toNodeId: peerId,
            term: request.term,
            payload: request
        });
        this.logger.debug(`Node ${this.nodeId} sending InstallSnapshot to ${peerId}: ${JSON.stringify(request)}`);
        try {
            const response = await this.sendWithTimeout(peerId, message, options);
            if (!(0, RPCTypes_1.isInstallSnapshotResponseMessage)(response)) {
                throw new Error_1.RPCHandlerError(`Invalid response type for InstallSnapshot: expected InstallSnapshotResponse, got ${response.type}`);
            }
            this.logger.debug(`Node ${this.nodeId} received InstallSnapshotResponse from ${peerId}: ${JSON.stringify(response.payload)}`);
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: "MessageReceived",
                messageType: "InstallSnapshotResponse",
                messageId: messageId,
                fromNodeId: peerId,
                toNodeId: this.nodeId,
                term: response.payload.term,
                payload: response.payload,
                latencyMs: performance.now() - sentAt
            });
            return response.payload;
        }
        catch (error) {
            this.logger.warn(`Failed to send InstallSnapshot to ${peerId}`, { error });
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: "MessageDropped",
                messageType: "InstallSnapshotRequest",
                messageId: messageId,
                fromNodeId: this.nodeId,
                toNodeId: peerId,
                term: request.term,
                reason: error instanceof Error_1.RPCHandlerError ? "timeout" : "peer down"
            });
            throw error;
        }
    }
    /**
     * Sends one RPC message with timeout enforcement.
     *
     * @param peerId Target peer id.
     * @param message Outbound RPC message.
     * @param options Optional timeout override.
     * @returns Raw RPC response message from transport.
     * @throws RPCHandlerError On timeout.
     */
    async sendWithTimeout(peerId, message, options) {
        const timeoutMs = options?.timeoutMs ?? RPCHandler.default_timeout_ms;
        let timeoutHandle = null;
        const timeoutPromise = new Promise((_resolve, reject) => {
            timeoutHandle = this.clock.setTimeout(() => {
                reject(new Error_1.RPCHandlerError(`RPC to ${peerId} timed out after ${timeoutMs} ms`));
            }, timeoutMs);
        });
        try {
            const result = await Promise.race([
                this.transport.send(peerId, message),
                timeoutPromise
            ]);
            this.clock.clearTimeout(timeoutHandle);
            return result;
        }
        catch (error) {
            this.clock.clearTimeout(timeoutHandle);
            if (error instanceof Error_1.RPCHandlerError) {
                this.logger.warn('RPC timeout', { to: peerId, messageType: message.type, timeoutMs });
            }
            else if (error instanceof Error_1.NetworkError) {
                this.logger.warn('Network error during RPC', { to: peerId, messageType: message.type, error });
            }
            else {
                this.logger.error('Unexpected error during RPC', { to: peerId, messageType: message.type, error });
            }
            throw error;
        }
    }
    /**
     * Dispatches incoming request message to protocol handlers and wraps response.
     *
     * @param from Sender node id.
     * @param message Incoming request message.
     * @param handler Handler set for each supported RPC request type.
     * @returns RPC response message for transport reply.
     * @throws RPCHandlerError When message type is unknown.
     */
    async handleIncomingMessage(from, message, handler) {
        this.logger.debug(`Node ${this.nodeId} received message from ${from}: ${JSON.stringify(message)}`);
        if ((0, RPCTypes_1.isRequestVoteRequestMessage)(message)) {
            const responsePayload = await handler.onRequestVote(from, message.payload);
            return {
                type: "RequestVote",
                direction: 'response',
                payload: responsePayload
            };
        }
        else if ((0, RPCTypes_1.isAppendEntriesRequestMessage)(message)) {
            const responsePayload = await handler.onAppendEntries(from, message.payload);
            return {
                type: "AppendEntries",
                direction: 'response',
                payload: responsePayload
            };
        }
        else if ((0, RPCTypes_1.isInstallSnapshotRequestMessage)(message)) {
            const responsePayload = await handler.onInstallSnapshot(from, message.payload);
            return {
                type: "InstallSnapshot",
                direction: 'response',
                payload: responsePayload
            };
        }
        else {
            throw new Error_1.RPCHandlerError(`Unknown message type: ${message.type}`);
        }
    }
}
exports.RPCHandler = RPCHandler;
RPCHandler.default_timeout_ms = 1000;
//# sourceMappingURL=RPCHandler.js.map