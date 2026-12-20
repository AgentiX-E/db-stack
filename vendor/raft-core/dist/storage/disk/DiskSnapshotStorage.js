"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DiskSnapshotStorage = void 0;
const promises_1 = __importDefault(require("fs/promises"));
const node_path_1 = __importDefault(require("node:path"));
const node_zlib_1 = require("node:zlib");
const Error_1 = require("../../util/Error");
const StorageUtil_1 = require("../StorageUtil");
const VERSION = 0x01;
const FIXED_HEADER_SIZE = 25;
/**
 * Disk-backed snapshot storage with CRC-protected binary format.
 */
class DiskSnapshotStorage {
    constructor(dirPath) {
        this.isOpenFlag = false;
        this.dirPath = dirPath;
        this.filePath = node_path_1.default.join(dirPath, "snapshot.bin");
        this.tmpPath = node_path_1.default.join(dirPath, "snapshot.tmp");
    }
    /** Opens storage directory and performs temp-file recovery. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("DiskSnapshotStorage is already open");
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
    /** Reads snapshot metadata only, or null when snapshot is absent. */
    async readMetadata() {
        this.ensureOpen();
        const snapshot = await this.load();
        if (!snapshot)
            return null;
        return {
            lastIncludedIndex: snapshot.lastIncludedIndex,
            lastIncludedTerm: snapshot.lastIncludedTerm,
        };
    }
    /** Atomically saves full snapshot payload to disk. */
    async save(snapshot) {
        this.ensureOpen();
        const buf = this.encode(snapshot);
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
    /** Loads full snapshot payload from disk. */
    async load() {
        this.ensureOpen();
        const exists = await this.fileExists(this.filePath);
        if (!exists)
            return null;
        const buf = await promises_1.default.readFile(this.filePath);
        return this.decode(buf);
    }
    /** Encodes snapshot payload to binary format with CRC. */
    encode(snapshot) {
        StorageUtil_1.StorageNumberUtil.assertSafeInteger(snapshot.lastIncludedIndex, "snapshot.lastIncludedIndex");
        StorageUtil_1.StorageNumberUtil.assertSafeInteger(snapshot.lastIncludedTerm, "snapshot.lastIncludedTerm");
        const configBuf = Buffer.from(JSON.stringify(snapshot.config), "utf-8");
        const totalSize = 1 + 4 + 8 + 8 + 4 + configBuf.length + 4 + snapshot.data.length;
        const buf = Buffer.allocUnsafe(totalSize);
        let pos = 0;
        buf.writeUInt8(VERSION, pos);
        pos += 1;
        pos += 4;
        buf.writeBigInt64BE(BigInt(snapshot.lastIncludedIndex), pos);
        pos += 8;
        buf.writeBigInt64BE(BigInt(snapshot.lastIncludedTerm), pos);
        pos += 8;
        buf.writeUInt32BE(configBuf.length, pos);
        pos += 4;
        configBuf.copy(buf, pos);
        pos += configBuf.length;
        buf.writeUInt32BE(snapshot.data.length, pos);
        pos += 4;
        snapshot.data.copy(buf, pos);
        const crcData = Buffer.concat([buf.subarray(0, 1), buf.subarray(5)]);
        buf.writeUInt32BE((0, node_zlib_1.crc32)(crcData), 1);
        return buf;
    }
    /** Decodes snapshot payload from binary format and validates integrity. */
    decode(buf) {
        if (buf.length < FIXED_HEADER_SIZE) {
            throw new Error_1.StorageError(`snapshot.bin too small: ${buf.length} bytes`);
        }
        const version = buf.readUInt8(0);
        if (version !== VERSION) {
            throw new Error_1.StorageError(`Unsupported snapshot.bin version: ${version}`);
        }
        const storedCrc = buf.readUInt32BE(1);
        const crcData = Buffer.concat([buf.subarray(0, 1), buf.subarray(5)]);
        const computedCrc = (0, node_zlib_1.crc32)(crcData);
        if (storedCrc !== computedCrc) {
            throw new Error_1.StorageError(`snapshot.bin CRC32 mismatch: stored=${storedCrc}, computed=${computedCrc}`);
        }
        let pos = 5;
        const lastIncludedIndex = StorageUtil_1.StorageNumberUtil.bigIntToSafeNumber(buf.readBigInt64BE(pos), "snapshot lastIncludedIndex");
        pos += 8;
        const lastIncludedTerm = StorageUtil_1.StorageNumberUtil.bigIntToSafeNumber(buf.readBigInt64BE(pos), "snapshot lastIncludedTerm");
        pos += 8;
        const configLen = buf.readUInt32BE(pos);
        pos += 4;
        if (buf.length < pos + configLen + 4) {
            throw new Error_1.StorageError("snapshot.bin truncated in config section");
        }
        let config;
        try {
            config = JSON.parse(buf.subarray(pos, pos + configLen).toString("utf-8"));
        }
        catch (err) {
            throw new Error_1.StorageError(`snapshot.bin config JSON error: ${err.message}`);
        }
        pos += configLen;
        const dataLen = buf.readUInt32BE(pos);
        pos += 4;
        if (buf.length < pos + dataLen) {
            throw new Error_1.StorageError("snapshot.bin truncated in data section");
        }
        const data = Buffer.from(buf.subarray(pos, pos + dataLen));
        return { lastIncludedIndex, lastIncludedTerm, data, config };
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
            throw new Error_1.StorageError("DiskSnapshotStorage is not open");
    }
}
exports.DiskSnapshotStorage = DiskSnapshotStorage;
//# sourceMappingURL=DiskSnapshotStorage.js.map