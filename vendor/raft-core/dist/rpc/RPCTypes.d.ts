import { NodeId } from "../core/Config";
import { LogEntry } from "../log/LogEntry";
import { ClusterConfig } from "../config/ClusterConfig";
/** RequestVote request payload. */
export interface RequestVoteRequest {
    term: number;
    candidateId: NodeId;
    lastLogIndex: number;
    lastLogTerm: number;
    preVote?: boolean;
}
/** RequestVote response payload. */
export interface RequestVoteResponse {
    term: number;
    voteGranted: boolean;
}
/** AppendEntries request payload. */
export interface AppendEntriesRequest {
    term: number;
    leaderId: NodeId;
    prevLogIndex: number;
    prevLogTerm: number;
    entries: LogEntry[];
    leaderCommit: number;
}
/** AppendEntries response payload with optional conflict hints. */
export interface AppendEntriesResponse {
    term: number;
    success: boolean;
    matchIndex?: number;
    conflictIndex?: number;
    conflictTerm?: number;
}
/** InstallSnapshot request payload. */
export interface InstallSnapshotRequest {
    term: number;
    leaderId: NodeId;
    lastIncludedIndex: number;
    lastIncludedTerm: number;
    data: Buffer;
    config: ClusterConfig;
    offset: number;
    done: boolean;
}
/** InstallSnapshot response payload. */
export interface InstallSnapshotResponse {
    term: number;
    success: boolean;
}
/** Union of all RPC request payloads. */
export type RPCRequest = RequestVoteRequest | AppendEntriesRequest | InstallSnapshotRequest;
/** Union of all RPC response payloads. */
export type RPCResponse = RequestVoteResponse | AppendEntriesResponse | InstallSnapshotResponse;
export interface RequestVoteRequestMessage {
    type: "RequestVote";
    direction: "request";
    payload: RequestVoteRequest;
}
export interface RequestVoteResponseMessage {
    type: "RequestVote";
    direction: "response";
    payload: RequestVoteResponse;
}
export interface AppendEntriesRequestMessage {
    type: "AppendEntries";
    direction: "request";
    payload: AppendEntriesRequest;
}
export interface AppendEntriesResponseMessage {
    type: "AppendEntries";
    direction: "response";
    payload: AppendEntriesResponse;
}
export interface InstallSnapshotRequestMessage {
    type: "InstallSnapshot";
    direction: "request";
    payload: InstallSnapshotRequest;
}
export interface InstallSnapshotResponseMessage {
    type: "InstallSnapshot";
    direction: "response";
    payload: InstallSnapshotResponse;
}
/** Discriminated union of all raft RPC wire message envelopes. */
export type RPCMessage = RequestVoteRequestMessage | RequestVoteResponseMessage | AppendEntriesRequestMessage | AppendEntriesResponseMessage | InstallSnapshotRequestMessage | InstallSnapshotResponseMessage;
/** Type guard for RequestVote request message envelope. */
export declare function isRequestVoteRequestMessage(message: RPCMessage): message is RequestVoteRequestMessage;
/** Type guard for RequestVote response message envelope. */
export declare function isRequestVoteResponseMessage(message: RPCMessage): message is RequestVoteResponseMessage;
/** Type guard for AppendEntries request message envelope. */
export declare function isAppendEntriesRequestMessage(message: RPCMessage): message is AppendEntriesRequestMessage;
/** Type guard for AppendEntries response message envelope. */
export declare function isAppendEntriesResponseMessage(message: RPCMessage): message is AppendEntriesResponseMessage;
/** Type guard for InstallSnapshot request message envelope. */
export declare function isInstallSnapshotRequestMessage(message: RPCMessage): message is InstallSnapshotRequestMessage;
/** Type guard for InstallSnapshot response message envelope. */
export declare function isInstallSnapshotResponseMessage(message: RPCMessage): message is InstallSnapshotResponseMessage;
/**
 * Validates RequestVote request payload.
 *
 * @throws Error When payload shape or values are invalid.
 */
export declare function validateRequestVoteRequest(request: RequestVoteRequest): void;
/** Validates RequestVote response payload. */
export declare function validateRequestVoteResponse(response: RequestVoteResponse): void;
/** Validates AppendEntries request payload. */
export declare function validateAppendEntriesRequest(request: AppendEntriesRequest): void;
/** Validates AppendEntries response payload. */
export declare function validateAppendEntriesResponse(response: AppendEntriesResponse): void;
/** Validates InstallSnapshot request payload. */
export declare function validateInstallSnapshotRequest(request: InstallSnapshotRequest): void;
/** Validates InstallSnapshot response payload. */
export declare function validateInstallSnapshotResponse(response: InstallSnapshotResponse): void;
/**
 * Validates any RPC message envelope and its typed payload.
 *
 * @throws Error When message type, direction, or payload is invalid.
 */
export declare function validateRPCMessage(message: RPCMessage): void;
//# sourceMappingURL=RPCTypes.d.ts.map