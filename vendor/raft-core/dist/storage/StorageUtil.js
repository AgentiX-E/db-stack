"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.StorageCodec = exports.StorageNumberUtil = void 0;
const LogEntry_1 = require("../log/LogEntry");
const Error_1 = require("../util/Error");
/** Numeric conversion helpers with safety checks for storage boundaries. */
class StorageNumberUtil {
    /** Throws when value is not a JS safe integer. */
    static assertSafeInteger(value, field) {
        if (!Number.isSafeInteger(value)) {
            throw new Error_1.StorageError(`${field} must be a safe integer, got ${value}`);
        }
    }
    /** Converts bigint to safe number or throws when outside safe range. */
    static bigIntToSafeNumber(value, field) {
        const num = Number(value);
        if (!Number.isSafeInteger(num)) {
            throw new Error_1.StorageError(`${field} is outside JS safe integer range: ${value.toString()}`);
        }
        return num;
    }
}
exports.StorageNumberUtil = StorageNumberUtil;
/**
 * Serialization and encoding helpers used by storage implementations.
 */
class StorageCodec {
    /** Encodes a safe integer into 8-byte big-endian buffer. */
    static encodeNumber(num) {
        if (!Number.isSafeInteger(num)) {
            throw new Error_1.StorageError(`Number ${num} must be a safe integer`);
        }
        const buffer = Buffer.alloc(8);
        buffer.writeBigInt64BE(BigInt(num), 0);
        return buffer;
    }
    /** Decodes 8-byte big-endian buffer into safe integer. */
    static decodeNumber(buffer) {
        if (buffer.length !== 8) {
            throw new Error_1.StorageError(`Buffer length must be 8 bytes to decode a number, got ${buffer.length}`);
        }
        const bigIntValue = buffer.readBigInt64BE(0);
        const num = Number(bigIntValue);
        if (!Number.isSafeInteger(num)) {
            throw new Error_1.StorageError(`Decoded number ${num} is not a safe integer`);
        }
        return num;
    }
    /** Encodes string using configured storage encoding. */
    static encodeString(str) {
        if (typeof str !== "string") {
            throw new Error_1.StorageError(`Value must be a string, got ${typeof str}`);
        }
        return Buffer.from(str, StorageCodec.encoding);
    }
    /** Decodes string buffer using configured storage encoding. */
    static decodeString(buffer) {
        if (!Buffer.isBuffer(buffer)) {
            throw new Error_1.StorageError(`Value must be a Buffer, got ${typeof buffer}`);
        }
        return buffer.toString(StorageCodec.encoding);
    }
    /** Encodes JSON-serializable object into buffer. */
    static encodeJSON(obj) {
        try {
            const jsonString = JSON.stringify(obj);
            return Buffer.from(jsonString, StorageCodec.encoding);
        }
        catch (error) {
            throw new Error_1.StorageError(`Failed to encode JSON: ${error.message}`); // json.stringify can only throw syntax errors
        }
    }
    /** Decodes JSON buffer into typed object. */
    static decodeJSON(buffer) {
        try {
            const bufStr = buffer.toString(StorageCodec.encoding);
            return JSON.parse(bufStr);
        }
        catch (error) {
            throw new Error_1.StorageError(`Failed to decode JSON: ${error.message}`); // idem
        }
    }
    /** Serializes log entry into storage-friendly raw object representation. */
    static serializeLogEntry(entry) {
        if (entry.type === LogEntry_1.LogEntryType.CONFIG) {
            return {
                term: entry.term,
                index: entry.index,
                type: entry.type,
                config: JSON.stringify(entry.config)
            };
        }
        if (entry.type === LogEntry_1.LogEntryType.NOOP) {
            return {
                term: entry.term,
                index: entry.index,
                type: entry.type
            };
        }
        return {
            term: entry.term,
            index: entry.index,
            type: entry.type,
            command: {
                type: entry.command.type,
                payload: Buffer.from(JSON.stringify(entry.command.payload)),
            },
        };
    }
    /** Deserializes raw storage object into typed LogEntry. */
    static deserializeLogEntry(raw) {
        if (raw.type === LogEntry_1.LogEntryType.CONFIG) {
            return {
                term: raw.term,
                index: raw.index,
                type: LogEntry_1.LogEntryType.CONFIG,
                config: typeof raw.config === "string" ? JSON.parse(raw.config) : raw.config
            };
        }
        if (raw.type === LogEntry_1.LogEntryType.NOOP) {
            return {
                term: raw.term,
                index: raw.index,
                type: LogEntry_1.LogEntryType.NOOP
            };
        }
        return {
            term: raw.term,
            index: raw.index,
            type: LogEntry_1.LogEntryType.COMMAND,
            command: {
                type: raw.command.type,
                payload: JSON.parse(raw.command.payload.toString()),
            },
        };
    }
}
exports.StorageCodec = StorageCodec;
StorageCodec.encoding = "utf-8";
//# sourceMappingURL=StorageUtil.js.map