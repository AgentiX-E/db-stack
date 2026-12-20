"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConsoleLogger = void 0;
/**
 * Console-backed logger with minimum level filtering.
 */
class ConsoleLogger {
    constructor(nodeId, minDebugLevel = "info") {
        this.nodeId = nodeId;
        this.minDebugLevel = minDebugLevel;
    }
    /** Logs a debug message when min level allows it. */
    debug(message, context) {
        this.printMessage(message, "debug", context);
    }
    /** Logs an informational message when min level allows it. */
    info(message, context) {
        this.printMessage(message, "info", context);
    }
    /** Logs a warning message when min level allows it. */
    warn(message, context) {
        this.printMessage(message, "warn", context);
    }
    /** Logs an error message when min level allows it. */
    error(message, context) {
        this.printMessage(message, "error", context);
    }
    /** Formats and emits one log line to console. */
    printMessage(message, logLevel, context) {
        if (this.shouldLog(logLevel)) {
            const timestamp = new Date().toISOString();
            const ctx = context ? `${JSON.stringify(context)}` : "";
            const toPrintMsg = `[${logLevel.toUpperCase()}] [${timestamp}] [${this.nodeId}] ${message} ${ctx}`;
            console.log(toPrintMsg);
        }
    }
    /** Returns true when a log level is at or above configured minimum level. */
    shouldLog(logLevel) {
        const lowIdx = ConsoleLogger.levels.indexOf(this.minDebugLevel);
        const currIdx = ConsoleLogger.levels.indexOf(logLevel);
        return currIdx >= lowIdx;
    }
}
exports.ConsoleLogger = ConsoleLogger;
ConsoleLogger.levels = ['debug', 'info', 'warn', 'error']; // static => class level, 
/*
const MyLogger = new ConsoleLogger('node 5', 'info');

MyLogger.debug("this is a debug message");
MyLogger.info("this is an info message", { someKey: "someValue" });
MyLogger.warn("this is a warning message");
MyLogger.error("this is an error message", { errorCode: 123 });
*/ 
//# sourceMappingURL=Logger.js.map