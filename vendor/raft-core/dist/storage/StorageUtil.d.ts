import { LogEntry } from "../log/LogEntry";
/** Atomic key-value storage mutation operation descriptor. */
export interface StorageOperation {
    type: "set" | "delete";
    key: string;
    value?: Buffer;
}
/** Numeric conversion helpers with safety checks for storage boundaries. */
export declare class StorageNumberUtil {
    /** Throws when value is not a JS safe integer. */
    static assertSafeInteger(value: number, field: string): void;
    /** Converts bigint to safe number or throws when outside safe range. */
    static bigIntToSafeNumber(value: bigint, field: string): number;
}
/**
 * Serialization and encoding helpers used by storage implementations.
 */
export declare class StorageCodec {
    static readonly encoding: BufferEncoding;
    /** Encodes a safe integer into 8-byte big-endian buffer. */
    static encodeNumber(num: number): Buffer;
    /** Decodes 8-byte big-endian buffer into safe integer. */
    static decodeNumber(buffer: Buffer): number;
    /** Encodes string using configured storage encoding. */
    static encodeString(str: string): Buffer;
    /** Decodes string buffer using configured storage encoding. */
    static decodeString(buffer: Buffer): string;
    /** Encodes JSON-serializable object into buffer. */
    static encodeJSON(obj: any): Buffer;
    /** Decodes JSON buffer into typed object. */
    static decodeJSON<T>(buffer: Buffer): T;
    /** Serializes log entry into storage-friendly raw object representation. */
    static serializeLogEntry(entry: LogEntry): object;
    /** Deserializes raw storage object into typed LogEntry. */
    static deserializeLogEntry(raw: any): LogEntry;
}
//# sourceMappingURL=StorageUtil.d.ts.map