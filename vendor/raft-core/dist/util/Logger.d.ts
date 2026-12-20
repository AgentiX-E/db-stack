import { NodeId } from "../core/Config";
/** Supported logging severity levels in ascending order. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/** Structured key-value logging context payload. */
export interface LogContext {
    [key: string]: any;
}
/** Logging contract used across raft-core components. */
export interface Logger {
    debug(message: string, context?: LogContext): void;
    info(message: string, context?: LogContext): void;
    warn(message: string, context?: LogContext): void;
    error(message: string, context?: LogContext): void;
}
/**
 * Console-backed logger with minimum level filtering.
 */
export declare class ConsoleLogger implements Logger {
    private readonly nodeId;
    private readonly minDebugLevel;
    private static readonly levels;
    constructor(nodeId: NodeId, minDebugLevel?: LogLevel);
    /** Logs a debug message when min level allows it. */
    debug(message: string, context?: LogContext): void;
    /** Logs an informational message when min level allows it. */
    info(message: string, context?: LogContext): void;
    /** Logs a warning message when min level allows it. */
    warn(message: string, context?: LogContext): void;
    /** Logs an error message when min level allows it. */
    error(message: string, context?: LogContext): void;
    /** Formats and emits one log line to console. */
    private printMessage;
    /** Returns true when a log level is at or above configured minimum level. */
    private shouldLog;
}
//# sourceMappingURL=Logger.d.ts.map