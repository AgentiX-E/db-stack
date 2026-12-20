/**
 * Base typed error for raft-core with stable machine-readable error code.
 */
export declare class RaftError extends Error {
    readonly code: string;
    constructor(message: string, code: string);
}
/** Raised when an operation requires leadership but node is not leader. */
export declare class NotLeaderError extends RaftError {
    readonly leaderId: string | null;
    constructor(leaderId: string | null);
}
/** Raised on replicated log invariant violations. */
export declare class LogInconsistencyError extends RaftError {
    constructor(message: string);
}
/** Raised for storage operation failures. */
export declare class StorageError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
/** Raised for transport/network failures. */
export declare class NetworkError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
/** Raised when observed term differs from expected term. */
export declare class TermMismatchError extends RaftError {
    readonly expectedTerm: number;
    readonly actualTerm: number;
    constructor(expectedTerm: number, actualTerm: number);
}
/** Raised when an operation exceeds allotted time budget. */
export declare class TimeoutError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
/** Raised for invalid role/state transitions. */
export declare class InvalidStateError extends RaftError {
    readonly fromState: string;
    readonly toState: string;
    constructor(fromState: string, toState: string);
}
/** Raised for failures in persistent-state management. */
export declare class PersistentStateError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
/** Raised for invalid volatile-state transitions. */
export declare class VolatileStateError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
/** Raised for leader replication-state handling failures. */
export declare class LeaderStateError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
/** Raised for timer manager configuration/runtime failures. */
export declare class TimerManagerError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
/** Raised for RPC handler timeout/validation failures. */
export declare class RPCHandlerError extends RaftError {
    readonly cause?: Error | undefined;
    constructor(message: string, cause?: Error | undefined);
}
//# sourceMappingURL=Error.d.ts.map