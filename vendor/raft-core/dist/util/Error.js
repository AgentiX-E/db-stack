"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RPCHandlerError = exports.TimerManagerError = exports.LeaderStateError = exports.VolatileStateError = exports.PersistentStateError = exports.InvalidStateError = exports.TimeoutError = exports.TermMismatchError = exports.NetworkError = exports.StorageError = exports.LogInconsistencyError = exports.NotLeaderError = exports.RaftError = void 0;
/**
 * Base typed error for raft-core with stable machine-readable error code.
 */
class RaftError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
        this.name = 'RaftError';
        Object.setPrototypeOf(this, RaftError.prototype); // anders kapotte prototype chain, blijkbaar niet meer nodig in ES2015+ maar nodig in ES5
    }
}
exports.RaftError = RaftError;
/** Raised when an operation requires leadership but node is not leader. */
class NotLeaderError extends RaftError {
    constructor(leaderId) {
        super(leaderId
            ? `Not the leader. Current leader is ${leaderId}.`
            : 'Not the leader. No leader currently known.', 'NOT_LEADER');
        this.leaderId = leaderId;
        this.name = 'NotLeaderError';
        Object.setPrototypeOf(this, NotLeaderError.prototype);
    }
}
exports.NotLeaderError = NotLeaderError;
/** Raised on replicated log invariant violations. */
class LogInconsistencyError extends RaftError {
    constructor(message) {
        super(message, 'LOG_INCONSISTENCY');
        this.name = 'LogInconsistencyError';
        Object.setPrototypeOf(this, LogInconsistencyError.prototype);
    }
}
exports.LogInconsistencyError = LogInconsistencyError;
/** Raised for storage operation failures. */
class StorageError extends RaftError {
    constructor(message, cause) {
        super(message, 'STORAGE_ERROR');
        this.cause = cause;
        this.name = 'StorageError';
        Object.setPrototypeOf(this, StorageError.prototype);
    }
}
exports.StorageError = StorageError;
/** Raised for transport/network failures. */
class NetworkError extends RaftError {
    constructor(message, cause) {
        super(message, 'NETWORK_ERROR');
        this.cause = cause;
        this.name = 'NetworkError';
        Object.setPrototypeOf(this, NetworkError.prototype);
    }
}
exports.NetworkError = NetworkError;
/** Raised when observed term differs from expected term. */
class TermMismatchError extends RaftError {
    constructor(expectedTerm, actualTerm) {
        super(`Term mismatch: expected ${expectedTerm}, got ${actualTerm}`, 'TERM_MISMATCH');
        this.expectedTerm = expectedTerm;
        this.actualTerm = actualTerm;
        this.name = 'TermMismatchError';
        Object.setPrototypeOf(this, TermMismatchError.prototype);
    }
}
exports.TermMismatchError = TermMismatchError;
/** Raised when an operation exceeds allotted time budget. */
class TimeoutError extends RaftError {
    constructor(message, cause) {
        super(message, 'TIMEOUT');
        this.cause = cause;
        this.name = 'TimeoutError';
        Object.setPrototypeOf(this, TimeoutError.prototype);
    }
}
exports.TimeoutError = TimeoutError;
/** Raised for invalid role/state transitions. */
class InvalidStateError extends RaftError {
    constructor(fromState, toState) {
        super(`Invalid state transition: from ${fromState} to ${toState}`, 'INVALID_STATE');
        this.fromState = fromState;
        this.toState = toState;
        this.name = 'InvalidStateError';
        Object.setPrototypeOf(this, InvalidStateError.prototype);
    }
}
exports.InvalidStateError = InvalidStateError;
/** Raised for failures in persistent-state management. */
class PersistentStateError extends RaftError {
    constructor(message, cause) {
        super(message, 'PERSISTENT_STATE_ERROR');
        this.cause = cause;
        this.name = 'PersistentStateError';
        Object.setPrototypeOf(this, PersistentStateError.prototype);
    }
}
exports.PersistentStateError = PersistentStateError;
/** Raised for invalid volatile-state transitions. */
class VolatileStateError extends RaftError {
    constructor(message, cause) {
        super(message, 'VOLATILE_STATE_ERROR');
        this.cause = cause;
        this.name = 'VolatileStateError';
        Object.setPrototypeOf(this, VolatileStateError.prototype);
    }
}
exports.VolatileStateError = VolatileStateError;
/** Raised for leader replication-state handling failures. */
class LeaderStateError extends RaftError {
    constructor(message, cause) {
        super(message, 'LEADER_STATE_ERROR');
        this.cause = cause;
        this.name = 'LeaderStateError';
        Object.setPrototypeOf(this, LeaderStateError.prototype);
    }
}
exports.LeaderStateError = LeaderStateError;
/** Raised for timer manager configuration/runtime failures. */
class TimerManagerError extends RaftError {
    constructor(message, cause) {
        super(message, 'TIMER_MANAGER_ERROR');
        this.cause = cause;
        this.name = 'TimerManagerError';
        Object.setPrototypeOf(this, TimerManagerError.prototype);
    }
}
exports.TimerManagerError = TimerManagerError;
/** Raised for RPC handler timeout/validation failures. */
class RPCHandlerError extends RaftError {
    constructor(message, cause) {
        super(message, 'RPC_HANDLER_ERROR');
        this.cause = cause;
        this.name = 'RPCHandlerError';
        Object.setPrototypeOf(this, RPCHandlerError.prototype);
    }
}
exports.RPCHandlerError = RPCHandlerError;
//# sourceMappingURL=Error.js.map