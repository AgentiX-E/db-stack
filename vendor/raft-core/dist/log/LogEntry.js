"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LogEntryType = void 0;
exports.validateLogEntry = validateLogEntry;
exports.validateLogSequence = validateLogSequence;
exports.commandsEqual = commandsEqual;
exports.entriesEqual = entriesEqual;
exports.logsEqual = logsEqual;
/**
 * Supported replicated log entry categories.
 */
var LogEntryType;
(function (LogEntryType) {
    LogEntryType["COMMAND"] = "COMMAND";
    LogEntryType["CONFIG"] = "CONFIG";
    LogEntryType["NOOP"] = "NOOP";
})(LogEntryType || (exports.LogEntryType = LogEntryType = {}));
/**
 * Validates a single log entry shape and type-specific payload fields.
 *
 * @param entry Entry to validate.
 * @throws Error When entry shape is invalid.
 */
function validateLogEntry(entry) {
    if (!Number.isInteger(entry.term) || entry.term < 0) {
        throw new Error(`Invalid term: ${entry.term}. Term must be a non-negative integer.`);
    }
    if (!Number.isInteger(entry.index) || entry.index < 0) {
        throw new Error(`Invalid index: ${entry.index}. Index must be a non-negative integer.`);
    }
    if (entry.type === LogEntryType.COMMAND) {
        if (!entry.command || typeof entry.command !== 'object') {
            throw new Error(`Invalid command: ${entry.command}. Command must be an object`);
        }
        if (!entry.command.type || typeof entry.command.type !== 'string') {
            throw new Error(`Invalid command type: ${entry.command.type}. Type must be a string`);
        }
    }
    else if (entry.type === LogEntryType.CONFIG) {
        if (!entry.config || typeof entry.config !== 'object') {
            throw new Error(`Invalid config: ${entry.config}. Config must be an object`);
        }
        if (!Array.isArray(entry.config.voters) || !Array.isArray(entry.config.learners)) {
            throw new Error(`Invalid config: ${entry.config}. Voters and learners must be arrays`);
        }
    }
    else if (entry.type === LogEntryType.NOOP) {
        // no fields
    }
    else {
        throw new Error(`Invalid log entry type: ${entry.type}. Type must be either COMMAND, CONFIG or NOOP`);
    }
}
/**
 * Validates a complete log sequence for per-entry validity and monotonic ordering.
 *
 * @param log Log entries in index order.
 * @throws Error When sequence invariants are violated.
 */
function validateLogSequence(log) {
    if (log.length === 0) {
        return;
    }
    for (let i = 0; i < log.length; i++) {
        const entry = log[i];
        validateLogEntry(entry);
        if (i > 0) {
            const prevEntry = log[i - 1];
            if (entry.index !== prevEntry.index + 1) {
                throw new Error(`Invalid log sequence at index ${i}. Expected index ${prevEntry.index + 1} but got ${entry.index}`);
            }
            ;
            if (entry.term < prevEntry.term) {
                throw new Error(`Invalid log sequence at index ${i}. Term must be non-decreasing. Previous term: ${prevEntry.term}, current term: ${entry.term}`);
            }
            ;
        }
    }
}
/**
 * Deep-compares two command payloads for deterministic test assertions.
 */
function commandsEqual(cmd1, cmd2) {
    if (cmd1.type !== cmd2.type) {
        return false;
    }
    const payload1 = JSON.stringify(cmd1.payload);
    const payload2 = JSON.stringify(cmd2.payload);
    return payload1 === payload2;
}
/**
 * Compares two log entries by metadata and type-specific payload.
 */
function entriesEqual(entry1, entry2) {
    if (entry1.term !== entry2.term || entry1.index !== entry2.index) {
        return false;
    }
    if (entry1.type !== entry2.type) {
        return false;
    }
    if (entry1.type === LogEntryType.CONFIG) {
        const config1 = JSON.stringify(entry1.config);
        const config2 = JSON.stringify(entry2.config);
        return config1 === config2;
    }
    if (entry1.type === LogEntryType.NOOP) {
        return true;
    }
    return commandsEqual(entry1.command, entry2.command);
}
/**
 * Compares two logs entry-by-entry.
 */
function logsEqual(log1, log2) {
    if (log1.length !== log2.length) {
        return false;
    }
    for (let i = 0; i < log1.length; i++) {
        if (!entriesEqual(log1[i], log2[i])) {
            return false;
        }
    }
    return true;
}
//# sourceMappingURL=LogEntry.js.map