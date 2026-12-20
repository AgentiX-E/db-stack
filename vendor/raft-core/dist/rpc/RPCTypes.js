"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isRequestVoteRequestMessage = isRequestVoteRequestMessage;
exports.isRequestVoteResponseMessage = isRequestVoteResponseMessage;
exports.isAppendEntriesRequestMessage = isAppendEntriesRequestMessage;
exports.isAppendEntriesResponseMessage = isAppendEntriesResponseMessage;
exports.isInstallSnapshotRequestMessage = isInstallSnapshotRequestMessage;
exports.isInstallSnapshotResponseMessage = isInstallSnapshotResponseMessage;
exports.validateRequestVoteRequest = validateRequestVoteRequest;
exports.validateRequestVoteResponse = validateRequestVoteResponse;
exports.validateAppendEntriesRequest = validateAppendEntriesRequest;
exports.validateAppendEntriesResponse = validateAppendEntriesResponse;
exports.validateInstallSnapshotRequest = validateInstallSnapshotRequest;
exports.validateInstallSnapshotResponse = validateInstallSnapshotResponse;
exports.validateRPCMessage = validateRPCMessage;
/** Type guard for RequestVote request message envelope. */
function isRequestVoteRequestMessage(message) {
    return message.type === "RequestVote" && message.direction === "request";
}
/** Type guard for RequestVote response message envelope. */
function isRequestVoteResponseMessage(message) {
    return message.type === "RequestVote" && message.direction === "response";
}
/** Type guard for AppendEntries request message envelope. */
function isAppendEntriesRequestMessage(message) {
    return message.type === "AppendEntries" && message.direction === "request";
}
/** Type guard for AppendEntries response message envelope. */
function isAppendEntriesResponseMessage(message) {
    return message.type === "AppendEntries" && message.direction === "response";
}
/** Type guard for InstallSnapshot request message envelope. */
function isInstallSnapshotRequestMessage(message) {
    return message.type === "InstallSnapshot" && message.direction === "request";
}
/** Type guard for InstallSnapshot response message envelope. */
function isInstallSnapshotResponseMessage(message) {
    return message.type === "InstallSnapshot" && message.direction === "response";
}
/**
 * Validates RequestVote request payload.
 *
 * @throws Error When payload shape or values are invalid.
 */
function validateRequestVoteRequest(request) {
    if (!Number.isInteger(request.term) || request.term < 0) {
        throw new Error(`Invalid term: ${request.term}. term must be a non-negative integer.`);
    }
    if (!request.candidateId || typeof request.candidateId !== 'string') {
        throw new Error(`Invalid candidateId: ${request.candidateId}. candidateId must be a non-empty string.`);
    }
    if (!Number.isInteger(request.lastLogIndex) || request.lastLogIndex < 0) {
        throw new Error(`Invalid lastLogIndex: ${request.lastLogIndex}. lastLogIndex must be a non-negative integer.`);
    }
    if (!Number.isInteger(request.lastLogTerm) || request.lastLogTerm < 0) {
        throw new Error(`Invalid lastLogTerm: ${request.lastLogTerm}. lastLogTerm must be a non-negative integer.`);
    }
    if (request.preVote !== undefined && typeof request.preVote !== 'boolean') {
        throw new Error(`Invalid preVote: ${request.preVote}. preVote must be a boolean if provided.`);
    }
}
/** Validates RequestVote response payload. */
function validateRequestVoteResponse(response) {
    if (!Number.isInteger(response.term) || response.term < 0) {
        throw new Error(`Invalid term: ${response.term}. term must be a non-negative integer.`);
    }
    if (typeof response.voteGranted !== 'boolean') {
        throw new Error(`Invalid voteGranted: ${response.voteGranted}. voteGranted must be a boolean.`);
    }
}
/** Validates AppendEntries request payload. */
function validateAppendEntriesRequest(request) {
    if (!Number.isInteger(request.term) || request.term < 0) {
        throw new Error(`Invalid term: ${request.term}. term must be a non-negative integer.`);
    }
    if (!request.leaderId || typeof request.leaderId !== 'string') {
        throw new Error(`Invalid leaderId: ${request.leaderId}. leaderId must be a non-empty string.`);
    }
    if (!Number.isInteger(request.prevLogIndex) || request.prevLogIndex < 0) {
        throw new Error(`Invalid prevLogIndex: ${request.prevLogIndex}. prevLogIndex must be a non-negative integer.`);
    }
    if (!Number.isInteger(request.prevLogTerm) || request.prevLogTerm < 0) {
        throw new Error(`Invalid prevLogTerm: ${request.prevLogTerm}. prevLogTerm must be a non-negative integer.`);
    }
    if (!Number.isInteger(request.leaderCommit) || request.leaderCommit < 0) {
        throw new Error(`Invalid leaderCommit: ${request.leaderCommit}. leaderCommit must be a non-negative integer.`);
    }
    if (!Array.isArray(request.entries) || request.entries.some(entry => typeof entry !== 'object')) {
        throw new Error(`Invalid entries: ${request.entries}. entries must be an array of LogEntry objects.`);
    }
}
/** Validates AppendEntries response payload. */
function validateAppendEntriesResponse(response) {
    if (!Number.isInteger(response.term) || response.term < 0) {
        throw new Error(`Invalid term: ${response.term}. term must be a non-negative integer.`);
    }
    if (typeof response.success !== 'boolean') {
        throw new Error(`Invalid success: ${response.success}. success must be a boolean.`);
    }
    if (response.matchIndex !== undefined && (!Number.isInteger(response.matchIndex) || response.matchIndex < 0)) {
        throw new Error(`Invalid matchIndex: ${response.matchIndex}. matchIndex must be a non-negative integer.`);
    }
    if (response.conflictIndex !== undefined && (!Number.isInteger(response.conflictIndex) || response.conflictIndex < 0)) {
        throw new Error(`Invalid conflictIndex: ${response.conflictIndex}. conflictIndex must be a non-negative integer.`);
    }
    if (response.conflictTerm !== undefined && (!Number.isInteger(response.conflictTerm) || response.conflictTerm < 0)) {
        throw new Error(`Invalid conflictTerm: ${response.conflictTerm}. conflictTerm must be a non-negative integer.`);
    }
}
/** Validates InstallSnapshot request payload. */
function validateInstallSnapshotRequest(request) {
    if (!Number.isInteger(request.term) || request.term < 0) {
        throw new Error(`Invalid term: ${request.term}. term must be a non-negative integer.`);
    }
    if (!request.leaderId || typeof request.leaderId !== 'string') {
        throw new Error(`Invalid leaderId: ${request.leaderId}. leaderId must be a non-empty string.`);
    }
    if (!Number.isInteger(request.lastIncludedIndex) || request.lastIncludedIndex < 0) {
        throw new Error(`Invalid lastIncludedIndex: ${request.lastIncludedIndex}. lastIncludedIndex must be a non-negative integer.`);
    }
    if (!Number.isInteger(request.lastIncludedTerm) || request.lastIncludedTerm < 0) {
        throw new Error(`Invalid lastIncludedTerm: ${request.lastIncludedTerm}. lastIncludedTerm must be a non-negative integer.`);
    }
    if (!Buffer.isBuffer(request.data)) {
        throw new Error(`Invalid data: ${request.data}. data must be a Buffer.`);
    }
    if (!Number.isInteger(request.offset) || request.offset < 0) {
        throw new Error(`Invalid offset: ${request.offset}. offset must be a non-negative integer.`);
    }
    if (typeof request.done !== 'boolean') {
        throw new Error(`Invalid done: ${request.done}. done must be a boolean.`);
    }
    if (!request.config || typeof request.config !== 'object') {
        throw new Error(`Invalid config: ${request.config}. config must be an object.`);
    }
    if (!Array.isArray(request.config.voters) || !Array.isArray(request.config.learners)) {
        throw new Error(`Invalid config: ${request.config}. voters and learners must be arrays.`);
    }
    if (request.config.voters.some((m) => typeof m.id !== 'string' || typeof m.address !== 'string')) {
        throw new Error(`Invalid config: voters must be ClusterMember objects with id and address strings.`);
    }
    if (request.config.learners.some((m) => typeof m.id !== 'string' || typeof m.address !== 'string')) {
        throw new Error(`Invalid config: learners must be ClusterMember objects with id and address strings.`);
    }
}
/** Validates InstallSnapshot response payload. */
function validateInstallSnapshotResponse(response) {
    if (!Number.isInteger(response.term) || response.term < 0) {
        throw new Error(`Invalid term: ${response.term}. term must be a non-negative integer.`);
    }
    if (typeof response.success !== 'boolean') {
        throw new Error(`Invalid success: ${response.success}. success must be a boolean.`);
    }
}
/**
 * Validates any RPC message envelope and its typed payload.
 *
 * @throws Error When message type, direction, or payload is invalid.
 */
function validateRPCMessage(message) {
    switch (message.type) {
        case "RequestVote":
            if (message.direction === "request") {
                validateRequestVoteRequest(message.payload);
            }
            else {
                validateRequestVoteResponse(message.payload);
            }
            break;
        case "AppendEntries":
            if (message.direction === "request") {
                validateAppendEntriesRequest(message.payload);
            }
            else {
                validateAppendEntriesResponse(message.payload);
            }
            break;
        case "InstallSnapshot":
            if (message.direction === "request") {
                validateInstallSnapshotRequest(message.payload);
            }
            else {
                validateInstallSnapshotResponse(message.payload);
            }
            break;
        default:
            throw new Error('Unknown RPC message type.');
    }
}
//# sourceMappingURL=RPCTypes.js.map