"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DiskConfigStorage = void 0;
const promises_1 = __importDefault(require("fs/promises"));
const node_path_1 = __importDefault(require("node:path"));
const node_zlib_1 = require("node:zlib");
const Error_1 = require("../../util/Error");
const VERSION = 0x01;
const HEADER_SIZE = 9;
/**
 * Disk-backed committed cluster configuration storage.
 */
class DiskConfigStorage {
    constructor(dirPath) {
        this.isOpenFlag = false;
        this.dirPath = dirPath;
        this.filePath = node_path_1.default.join(dirPath, "config.bin");
        this.tmpPath = node_path_1.default.join(dirPath, "config.tmp");
    }
    /** Opens storage directory and performs temp-file recovery. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("DiskConfigStorage is already open");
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
    /** Reads commmitted configuration from disk, or returns null when not present. */
    async read() {
        this.ensureOpen();
        const exists = await this.fileExists(this.filePath);
        if (!exists)
            return null;
        const buf = await promises_1.default.readFile(this.filePath);
        return this.decode(buf);
    }
    /** Atomically writes committed configuration payload. */
    async write(voters, learners) {
        this.ensureOpen();
        const buf = this.encode({ voters, learners });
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
    /** Encodes config payload with versioned header and CRC. */
    encode(data) {
        const json = Buffer.from(JSON.stringify(data), "utf-8");
        const buf = Buffer.allocUnsafe(HEADER_SIZE + json.length);
        buf.writeUInt8(VERSION, 0);
        buf.writeUInt32BE(json.length, 5);
        json.copy(buf, 9);
        const crcData = Buffer.concat([buf.subarray(0, 1), buf.subarray(5)]);
        buf.writeUInt32BE((0, node_zlib_1.crc32)(crcData), 1);
        return buf;
    }
    /** Decodes and validates config payload from binary format. */
    decode(buf) {
        if (buf.length < HEADER_SIZE) {
            throw new Error_1.StorageError(`config.bin too small: ${buf.length} bytes`);
        }
        const version = buf.readUInt8(0);
        if (version !== VERSION) {
            throw new Error_1.StorageError(`Unsupported config.bin version: ${version}`);
        }
        const storedCrc = buf.readUInt32BE(1);
        const crcData = Buffer.concat([buf.subarray(0, 1), buf.subarray(5)]);
        const computedCrc = (0, node_zlib_1.crc32)(crcData);
        if (storedCrc !== computedCrc) {
            throw new Error_1.StorageError(`config.bin CRC32 mismatch: stored=${storedCrc}, computed=${computedCrc}`);
        }
        const jsonLen = buf.readUInt32BE(5);
        if (buf.length < HEADER_SIZE + jsonLen) {
            throw new Error_1.StorageError(`config.bin truncated: expected ${jsonLen} bytes of JSON`);
        }
        try {
            return JSON.parse(buf.subarray(HEADER_SIZE, HEADER_SIZE + jsonLen).toString("utf-8"));
        }
        catch (err) {
            throw new Error_1.StorageError(`config.bin JSON parse error: ${err.message}`);
        }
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
            throw new Error_1.StorageError("DiskConfigStorage is not open");
    }
}
exports.DiskConfigStorage = DiskConfigStorage;
//# sourceMappingURL=DiskConfigStorage.js.map