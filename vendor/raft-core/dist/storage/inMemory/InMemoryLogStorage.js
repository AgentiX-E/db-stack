"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.InMemoryLogStorage = void 0;
const Error_1 = require("../../util/Error");
/**
 * In-memory LogStorage implementation for tests and ephemeral runs.
 */
class InMemoryLogStorage {
    constructor() {
        this.entries = new Map();
        this.snapshotIndex = 0;
        this.snapshotTerm = 0;
        this.lastIndex = 0;
        this.lastTerm = 0;
        this.isOpenFlag = false;
    }
    /** Opens storage handle. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("InMemoryLogStorage is already open");
        this.isOpenFlag = true;
    }
    /** Closes storage handle. */
    async close() {
        this.ensureOpen();
        this.isOpenFlag = false;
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
    /** Appends entries and updates tail metadata. */
    async append(entries) {
        this.ensureOpen();
        if (entries.length === 0)
            return;
        for (const entry of entries) {
            this.entries.set(entry.index, entry);
        }
        const last = entries[entries.length - 1];
        this.lastIndex = last.index;
        this.lastTerm = last.term;
    }
    /** Reads single entry by index, excluding compacted region. */
    async getEntry(index) {
        this.ensureOpen();
        if (index <= this.snapshotIndex || index > this.lastIndex)
            return null;
        return this.entries.get(index) ?? null;
    }
    /** Reads inclusive range of entries, throwing on missing indices. */
    async getEntries(from, to) {
        this.ensureOpen();
        const result = [];
        for (let i = from; i <= to; i++) {
            const entry = this.entries.get(i);
            if (!entry || i <= this.snapshotIndex) {
                throw new Error_1.StorageError(`Missing log entry at index ${i}`);
            }
            result.push(entry);
        }
        return result;
    }
    /** Truncates entries starting at provided index. */
    async truncateFrom(index) {
        this.ensureOpen();
        for (let i = index; i <= this.lastIndex; i++) {
            this.entries.delete(i);
        }
        const newLastIndex = index - 1;
        if (newLastIndex <= this.snapshotIndex) {
            this.lastIndex = this.snapshotIndex;
            this.lastTerm = this.snapshotTerm;
        }
        else {
            this.lastIndex = newLastIndex;
            const prev = this.entries.get(newLastIndex);
            this.lastTerm = prev ? prev.term : 0;
        }
    }
    /** Compacts entries up to index and updates snapshot boundary metadata. */
    async compact(upToIndex, term) {
        this.ensureOpen();
        for (let i = this.snapshotIndex + 1; i <= upToIndex; i++) {
            this.entries.delete(i);
        }
        this.snapshotIndex = upToIndex;
        this.snapshotTerm = term;
        if (upToIndex >= this.lastIndex) {
            this.lastIndex = upToIndex;
            this.lastTerm = term;
        }
    }
    /** Resets storage to provided snapshot boundary and clears retained entries. */
    async reset(snapshotIndex, snapshotTerm) {
        this.ensureOpen();
        this.entries.clear();
        this.snapshotIndex = snapshotIndex;
        this.snapshotTerm = snapshotTerm;
        this.lastIndex = snapshotIndex;
        this.lastTerm = snapshotTerm;
    }
    /** Throws when storage handle is not open. */
    ensureOpen() {
        if (!this.isOpenFlag)
            throw new Error_1.StorageError("InMemoryLogStorage is not open");
    }
}
exports.InMemoryLogStorage = InMemoryLogStorage;
//# sourceMappingURL=InMemoryLogStorage.js.map