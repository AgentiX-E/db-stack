"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DiskLogStorage = void 0;
const promises_1 = __importDefault(require("fs/promises"));
const node_path_1 = __importDefault(require("node:path"));
const node_zlib_1 = require("node:zlib");
const AsyncLock_1 = require("../../lock/AsyncLock");
const Error_1 = require("../../util/Error");
const LogEntry_1 = require("../../log/LogEntry");
const StorageUtil_1 = require("../StorageUtil");
const WAL_MAGIC = Buffer.from("RWAL");
const WAL_VERSION = 0x01;
const WAL_HEADER_SIZE = 21;
const RECORD_HEADER_SIZE = 25;
/**
 * Disk-backed write-ahead log storage with CRC-protected records.
 */
class DiskLogStorage {
    constructor(dirPath) {
        this.snapshotIndex = 0;
        this.snapshotTerm = 0;
        this.lastIndex = 0;
        this.lastTerm = 0;
        this.offsetIndex = new Map();
        this.lock = new AsyncLock_1.AsyncLock();
        this.isOpenFlag = false;
        this.dirPath = dirPath;
        this.walPath = node_path_1.default.join(dirPath, "wal.bin");
        this.tmpWalPath = node_path_1.default.join(dirPath, "wal.tmp");
    }
    /** Opens storage directory, recovers temp files, and scans WAL. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("DiskLogStorage is already open");
        await promises_1.default.mkdir(this.dirPath, { recursive: true });
        await this.recover();
        await this.loadAndScan();
        this.isOpenFlag = true;
    }
    /** Closes this storage handle and clears in-memory offset index. */
    async close() {
        this.ensureOpen();
        this.isOpenFlag = false;
        this.offsetIndex.clear();
    }
    /** Returns true when storage is open. */
    isOpen() {
        return this.isOpenFlag;
    }
    /** Reads cached metadata for snapshot boundary and log tail. */
    async readMeta() {
        this.ensureOpen();
        return {
            snapshotIndex: this.snapshotIndex,
            snapshotTerm: this.snapshotTerm,
            lastIndex: this.lastIndex,
            lastTerm: this.lastTerm,
        };
    }
    /** Appends one or more entries to WAL atomically under lock. */
    async append(entries) {
        this.ensureOpen();
        if (entries.length === 0)
            return;
        await this.lock.runExclusive(async () => {
            const records = entries.map(e => this.serializeRecord(e));
            const combined = Buffer.concat(records);
            let walSize = 0;
            try {
                const stat = await promises_1.default.stat(this.walPath);
                walSize = stat.size;
            }
            catch {
                walSize = 0;
            }
            if (walSize === 0) {
                const header = this.buildHeader(this.snapshotIndex, this.snapshotTerm);
                const full = Buffer.concat([header, combined]);
                await promises_1.default.writeFile(this.walPath, full);
                const fh = await promises_1.default.open(this.walPath, "r+");
                try {
                    await fh.sync();
                }
                finally {
                    await fh.close();
                }
                walSize = WAL_HEADER_SIZE;
            }
            else {
                const fh = await promises_1.default.open(this.walPath, "a");
                try {
                    await fh.write(combined);
                    await fh.sync();
                }
                finally {
                    await fh.close();
                }
            }
            let offset = walSize;
            for (let i = 0; i < entries.length; i++) {
                this.offsetIndex.set(entries[i].index, { offset, size: records[i].length });
                offset += records[i].length;
            }
            const last = entries[entries.length - 1];
            this.lastIndex = last.index;
            this.lastTerm = last.term;
        });
    }
    /** Reads one log entry by index from WAL offset index. */
    async getEntry(index) {
        this.ensureOpen();
        const slot = this.offsetIndex.get(index);
        if (!slot)
            return null;
        return this.readRecord(slot.offset);
    }
    /** Reads inclusive range of entries, throwing if any index is missing. */
    async getEntries(from, to) {
        this.ensureOpen();
        const result = [];
        for (let i = from; i <= to; i++) {
            const entry = await this.getEntry(i);
            if (!entry)
                throw new Error_1.StorageError(`Missing log entry at index ${i}`);
            result.push(entry);
        }
        return result;
    }
    /** Truncates WAL from index onward and updates cached tail metadata. */
    async truncateFrom(index) {
        this.ensureOpen();
        await this.lock.runExclusive(async () => {
            const slot = this.offsetIndex.get(index);
            if (!slot)
                throw new Error_1.StorageError(`Cannot truncate: index ${index} not in WAL`);
            const fh = await promises_1.default.open(this.walPath, "r+");
            try {
                await fh.truncate(slot.offset);
                await fh.sync();
            }
            finally {
                await fh.close();
            }
            for (let i = index; i <= this.lastIndex; i++) {
                this.offsetIndex.delete(i);
            }
            const newLastIndex = index - 1;
            if (newLastIndex <= this.snapshotIndex) {
                this.lastIndex = this.snapshotIndex;
                this.lastTerm = this.snapshotTerm;
            }
            else {
                this.lastIndex = newLastIndex;
                const prev = await this.getEntry(newLastIndex);
                this.lastTerm = prev ? prev.term : 0;
            }
        });
    }
    /** Compacts WAL up to index by rewriting WAL with new snapshot header. */
    async compact(upToIndex, term) {
        this.ensureOpen();
        await this.lock.runExclusive(async () => {
            this.snapshotIndex = upToIndex;
            this.snapshotTerm = term;
            const entriesToKeep = [];
            for (let i = upToIndex + 1; i <= this.lastIndex; i++) {
                const entry = await this.getEntry(i);
                if (entry)
                    entriesToKeep.push(entry);
            }
            const header = this.buildHeader(this.snapshotIndex, this.snapshotTerm);
            const records = entriesToKeep.map(e => this.serializeRecord(e));
            const combined = records.length > 0
                ? Buffer.concat([header, ...records])
                : header;
            await promises_1.default.writeFile(this.tmpWalPath, combined);
            const fh = await promises_1.default.open(this.tmpWalPath, "r+");
            try {
                await fh.sync();
            }
            finally {
                await fh.close();
            }
            await promises_1.default.rename(this.tmpWalPath, this.walPath);
            await this.fsyncDir();
            this.offsetIndex.clear();
            let offset = WAL_HEADER_SIZE;
            for (let i = 0; i < entriesToKeep.length; i++) {
                this.offsetIndex.set(entriesToKeep[i].index, { offset, size: records[i].length });
                offset += records[i].length;
            }
        });
    }
    /** Resets WAL to snapshot boundary without retained entries. */
    async reset(snapshotIndex, snapshotTerm) {
        this.ensureOpen();
        await this.lock.runExclusive(async () => {
            const header = this.buildHeader(snapshotIndex, snapshotTerm);
            await promises_1.default.writeFile(this.tmpWalPath, header);
            const fh = await promises_1.default.open(this.tmpWalPath, "r+");
            try {
                await fh.sync();
            }
            finally {
                await fh.close();
            }
            await promises_1.default.rename(this.tmpWalPath, this.walPath);
            await this.fsyncDir();
            this.offsetIndex.clear();
            this.snapshotIndex = snapshotIndex;
            this.snapshotTerm = snapshotTerm;
            this.lastIndex = snapshotIndex;
            this.lastTerm = snapshotTerm;
        });
    }
    /** Builds WAL file header. */
    buildHeader(snapshotIndex, snapshotTerm) {
        StorageUtil_1.StorageNumberUtil.assertSafeInteger(snapshotIndex, "snapshotIndex");
        StorageUtil_1.StorageNumberUtil.assertSafeInteger(snapshotTerm, "snapshotTerm");
        const buf = Buffer.allocUnsafe(WAL_HEADER_SIZE);
        WAL_MAGIC.copy(buf, 0);
        buf.writeUInt8(WAL_VERSION, 4);
        buf.writeBigInt64BE(BigInt(snapshotIndex), 5);
        buf.writeBigInt64BE(BigInt(snapshotTerm), 13);
        return buf;
    }
    /** Parses and validates WAL file header. */
    parseHeader(buf) {
        if (buf.length < WAL_HEADER_SIZE) {
            throw new Error_1.StorageError(`wal.bin too small: ${buf.length} bytes`);
        }
        if (!buf.subarray(0, 4).equals(WAL_MAGIC)) {
            throw new Error_1.StorageError("wal.bin invalid magic bytes");
        }
        const version = buf.readUInt8(4);
        if (version !== WAL_VERSION) {
            throw new Error_1.StorageError(`Unsupported wal.bin version: ${version}`);
        }
        return {
            snapshotIndex: StorageUtil_1.StorageNumberUtil.bigIntToSafeNumber(buf.readBigInt64BE(5), "wal snapshotIndex"),
            snapshotTerm: StorageUtil_1.StorageNumberUtil.bigIntToSafeNumber(buf.readBigInt64BE(13), "wal snapshotTerm"),
        };
    }
    /** Serializes one log entry into CRC-protected WAL record format. */
    serializeRecord(entry) {
        StorageUtil_1.StorageNumberUtil.assertSafeInteger(entry.index, "entry.index");
        StorageUtil_1.StorageNumberUtil.assertSafeInteger(entry.term, "entry.term");
        const payload = Buffer.from(JSON.stringify(entry), "utf-8");
        const crcData = Buffer.allocUnsafe(21 + payload.length);
        crcData.writeUInt32BE(payload.length, 0);
        crcData.writeBigInt64BE(BigInt(entry.index), 4);
        crcData.writeBigInt64BE(BigInt(entry.term), 12);
        crcData.writeUInt8(entry.type === LogEntry_1.LogEntryType.CONFIG ? 1 : 0, 20);
        payload.copy(crcData, 21);
        const checksum = (0, node_zlib_1.crc32)(crcData);
        const record = Buffer.allocUnsafe(4 + crcData.length);
        record.writeUInt32BE(checksum, 0);
        crcData.copy(record, 4);
        return record;
    }
    /** Reads, validates, and deserializes one record at the given WAL offset. */
    async readRecord(offset) {
        const fh = await promises_1.default.open(this.walPath, "r");
        try {
            const prefix = Buffer.allocUnsafe(8);
            const { bytesRead: pr } = await fh.read(prefix, 0, 8, offset);
            if (pr < 8)
                throw new Error_1.StorageError(`Truncated record at offset ${offset}`);
            const storedCrc = prefix.readUInt32BE(0);
            const payloadLen = prefix.readUInt32BE(4);
            const rest = Buffer.allocUnsafe(17 + payloadLen);
            const { bytesRead: rr } = await fh.read(rest, 0, rest.length, offset + 8);
            if (rr < rest.length)
                throw new Error_1.StorageError(`Truncated record at offset ${offset}`);
            const crcData = Buffer.concat([prefix.subarray(4), rest]);
            const computedCrc = (0, node_zlib_1.crc32)(crcData);
            if (storedCrc !== computedCrc) {
                throw new Error_1.StorageError(`WAL CRC32 mismatch at offset ${offset}: stored=${storedCrc}, computed=${computedCrc}`);
            }
            const payload = rest.subarray(17);
            return JSON.parse(payload.toString("utf-8"));
        }
        finally {
            await fh.close();
        }
    }
    /** Loads WAL metadata/index and truncates any torn trailing record. */
    async loadAndScan() {
        const exists = await this.fileExists(this.walPath);
        if (!exists) {
            this.snapshotIndex = 0;
            this.snapshotTerm = 0;
            this.lastIndex = 0;
            this.lastTerm = 0;
            return;
        }
        const fh = await promises_1.default.open(this.walPath, "r");
        let truncateAt = null;
        try {
            const headerBuf = Buffer.allocUnsafe(WAL_HEADER_SIZE);
            const { bytesRead: hr } = await fh.read(headerBuf, 0, WAL_HEADER_SIZE, 0);
            if (hr < WAL_HEADER_SIZE) {
                throw new Error_1.StorageError(`wal.bin too small to contain header: ${hr} bytes`);
            }
            const { snapshotIndex, snapshotTerm } = this.parseHeader(headerBuf);
            this.snapshotIndex = snapshotIndex;
            this.snapshotTerm = snapshotTerm;
            this.lastIndex = snapshotIndex;
            this.lastTerm = snapshotTerm;
            let offset = WAL_HEADER_SIZE;
            while (true) {
                const prefix = Buffer.allocUnsafe(8);
                const { bytesRead: pr } = await fh.read(prefix, 0, 8, offset);
                if (pr === 0)
                    break;
                if (pr < 8) {
                    truncateAt = offset;
                    break;
                }
                const storedCrc = prefix.readUInt32BE(0);
                const payloadLen = prefix.readUInt32BE(4);
                const restLen = 17 + payloadLen;
                const rest = Buffer.allocUnsafe(restLen);
                const { bytesRead: rr } = await fh.read(rest, 0, restLen, offset + 8);
                if (rr < restLen) {
                    truncateAt = offset;
                    break;
                }
                const crcData = Buffer.concat([prefix.subarray(4), rest]);
                if ((0, node_zlib_1.crc32)(crcData) !== storedCrc) {
                    truncateAt = offset;
                    break;
                }
                const index = StorageUtil_1.StorageNumberUtil.bigIntToSafeNumber(rest.readBigInt64BE(0), `wal entry index at offset ${offset}`);
                const term = StorageUtil_1.StorageNumberUtil.bigIntToSafeNumber(rest.readBigInt64BE(8), `wal entry term at offset ${offset}`);
                const recordSize = 8 + restLen;
                if (index > this.snapshotIndex) {
                    this.offsetIndex.set(index, { offset, size: recordSize });
                    this.lastIndex = index;
                    this.lastTerm = term;
                }
                offset += recordSize;
            }
        }
        finally {
            await fh.close();
        }
        if (truncateAt !== null) {
            const wh = await promises_1.default.open(this.walPath, "r+");
            try {
                await wh.truncate(truncateAt);
                await wh.sync();
            }
            finally {
                await wh.close();
            }
        }
    }
    /** Resolves leftover temp WAL files after interrupted writes. */
    async recover() {
        const tmpExists = await this.fileExists(this.tmpWalPath);
        const walExists = await this.fileExists(this.walPath);
        if (tmpExists && walExists) {
            await promises_1.default.unlink(this.tmpWalPath);
        }
        else if (tmpExists && !walExists) {
            await promises_1.default.rename(this.tmpWalPath, this.walPath);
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
            throw new Error_1.StorageError("DiskLogStorage is not open");
    }
}
exports.DiskLogStorage = DiskLogStorage;
//# sourceMappingURL=DiskLogStorage.js.map