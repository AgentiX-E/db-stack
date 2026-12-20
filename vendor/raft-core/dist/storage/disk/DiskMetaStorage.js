"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DiskMetaStorage = void 0;
const promises_1 = __importDefault(require("fs/promises"));
const node_path_1 = __importDefault(require("node:path"));
const node_zlib_1 = require("node:zlib");
const Error_1 = require("../../util/Error");
const StorageUtil_1 = require("../StorageUtil");
const VERSION = 0x01;
const FIXED_SIZE = 14;
/**
 * Disk-backed persistent term/vote storage.
 */
class DiskMetaStorage {
    constructor(dirPath) {
        this.isOpenFlag = false;
        this.dirPath = dirPath;
        this.filePath = node_path_1.default.join(dirPath, "term.bin");
        this.tmpPath = node_path_1.default.join(dirPath, "term.tmp");
    }
    /** Opens storage directory and performs temp-file recovery. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("DiskMetaStorage is already open");
        await promises_1.default.mkdir(this.dirPath, { recursive: true });
        await this.recover();
        this.isOpenFlag = true;
    }
    /** Closes this storage handle. */
    async close() {
        this.ensureOpen();
        this.isOpenFlag = false;
    }
    /** Returns true when storage is open. */
    isOpen() {
        return this.isOpenFlag;
    }
    /** Reads persisted term and vote, or null when absent. */
    async read() {
        this.ensureOpen();
        const exists = await this.fileExists(this.filePath);
        if (!exists)
            return null;
        const buf = await promises_1.default.readFile(this.filePath);
        return this.decode(buf);
    }
    /** Atomically writes term and vote to disk. */
    async write(term, votedFor) {
        this.ensureOpen();
        const buf = this.encode(term, votedFor);
        await promises_1.default.writeFile(this.tmpPath, buf);
        const fh = await promises_1.default.open(this.tmpPath, "r+");
        try {
            await fh.sync();
        }
        finally {
            await fh.close();
        }
        await promises_1.default.rename(this.tmpPath, this.filePath);
        await this.fsyncDir();
    }
    /** Encodes term/vote payload with versioned header and CRC. */
    encode(term, votedFor) {
        StorageUtil_1.StorageNumberUtil.assertSafeInteger(term, "term");
        const votedForBuf = votedFor !== null
            ? Buffer.from(votedFor, "utf-8")
            : null;
        const totalSize = FIXED_SIZE + (votedForBuf ? 2 + votedForBuf.length : 0);
        const buf = Buffer.allocUnsafe(totalSize);
        buf.writeUInt8(VERSION, 0);
        buf.writeBigInt64BE(BigInt(term), 5);
        buf.writeUInt8(votedFor !== null ? 1 : 0, 13);
        if (votedForBuf !== null) {
            buf.writeUInt16BE(votedForBuf.length, 14);
            votedForBuf.copy(buf, 16);
        }
        const crcData = Buffer.concat([buf.subarray(0, 1), buf.subarray(5)]);
        buf.writeUInt32BE((0, node_zlib_1.crc32)(crcData), 1);
        return buf;
    }
    /** Decodes and validates term/vote payload from binary format. */
    decode(buf) {
        if (buf.length < FIXED_SIZE) {
            throw new Error_1.StorageError(`term.bin too small: ${buf.length} bytes`);
        }
        const version = buf.readUInt8(0);
        if (version !== VERSION) {
            throw new Error_1.StorageError(`Unsupported term.bin version: ${version}`);
        }
        const storedCrc = buf.readUInt32BE(1);
        const crcData = Buffer.concat([buf.subarray(0, 1), buf.subarray(5)]);
        const computedCrc = (0, node_zlib_1.crc32)(crcData);
        if (storedCrc !== computedCrc) {
            throw new Error_1.StorageError(`term.bin CRC32 mismatch: stored=${storedCrc}, computed=${computedCrc}`);
        }
        const term = StorageUtil_1.StorageNumberUtil.bigIntToSafeNumber(buf.readBigInt64BE(5), "term");
        const hasVotedFor = buf.readUInt8(13);
        if (hasVotedFor === 0) {
            return { term, votedFor: null };
        }
        if (buf.length < FIXED_SIZE + 2) {
            throw new Error_1.StorageError("term.bin truncated: missing votedForLen field");
        }
        const votedForLen = buf.readUInt16BE(14);
        if (buf.length < FIXED_SIZE + 2 + votedForLen) {
            throw new Error_1.StorageError("term.bin truncated: missing votedFor data");
        }
        const votedFor = buf.subarray(16, 16 + votedForLen).toString("utf-8");
        return { term, votedFor };
    }
    /** Resolves leftover temp files after interrupted writes. */
    async recover() {
        const tmpExists = await this.fileExists(this.tmpPath);
        const fileExists = await this.fileExists(this.filePath);
        if (tmpExists && fileExists) {
            await promises_1.default.unlink(this.tmpPath);
        }
        else if (tmpExists && !fileExists) {
            await promises_1.default.rename(this.tmpPath, this.filePath);
            await this.fsyncDir();
        }
    }
    /** Best-effort directory fsync for rename durability. */
    async fsyncDir() {
        try {
            const fh = await promises_1.default.open(this.dirPath, "r");
            try {
                await fh.sync();
            }
            finally {
                await fh.close();
            }
        }
        catch {
            // skip
        }
    }
    /** Returns true when path exists. */
    async fileExists(p) {
        try {
            await promises_1.default.access(p);
            return true;
        }
        catch {
            return false;
        }
    }
    /** Throws when storage handle is not open. */
    ensureOpen() {
        if (!this.isOpenFlag)
            throw new Error_1.StorageError("DiskMetaStorage is not open");
    }
}
exports.DiskMetaStorage = DiskMetaStorage;
//# sourceMappingURL=DiskMetaStorage.js.map