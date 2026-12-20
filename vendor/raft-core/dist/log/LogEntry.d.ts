import { ClusterConfig } from "../config/ClusterConfig";
/**
 * Application command payload replicated through Raft log.
 */
export interface Command {
    /** Command discriminator used by application state machine. */
    type: string;
    /** Command payload consumed by application state machine. */
    payload: any;
}
/**
 * Supported replicated log entry categories.
 */
export declare enum LogEntryType {
    COMMAND = "COMMAND",
    CONFIG = "CONFIG",
    NOOP = "NOOP"
}
/**
 * Replicated Raft log record.
 */
export interface LogEntry {
    /** Raft term when this entry was created. */
    term: number;
    /** Monotonic log index. */
    index: number;
    /** Entry semantic type. */
    type: LogEntryType;
    /** Command payload for COMMAND entries. */
    command?: Command;
    /** Cluster config payload for CONFIG entries. */
    config?: ClusterConfig;
}
/**
 * Validates a single log entry shape and type-specific payload fields.
 *
 * @param entry Entry to validate.
 * @throws Error When entry shape is invalid.
 */
export declare function validateLogEntry(entry: LogEntry): void;
/**
 * Validates a complete log sequence for per-entry validity and monotonic ordering.
 *
 * @param log Log entries in index order.
 * @throws Error When sequence invariants are violated.
 */
export declare function validateLogSequence(log: LogEntry[]): void;
/**
 * Deep-compares two command payloads for deterministic test assertions.
 */
export declare function commandsEqual(cmd1: Command, cmd2: Command): boolean;
/**
 * Compares two log entries by metadata and type-specific payload.
 */
export declare function entriesEqual(entry1: LogEntry, entry2: LogEntry): boolean;
/**
 * Compares two logs entry-by-entry.
 */
export declare function logsEqual(log1: LogEntry[], log2: LogEntry[]): boolean;
//# sourceMappingURL=LogEntry.d.ts.map