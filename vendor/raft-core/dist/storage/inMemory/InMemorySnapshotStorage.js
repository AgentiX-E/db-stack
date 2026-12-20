"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.InMemorySnapshotStorage = void 0;
const Error_1 = require("../../util/Error");
/**
 * In-memory SnapshotStorage implementation for tests and ephemeral runs.
 */
class InMemorySnapshotStorage {
    constructor() {
        this.snapshot = null;
        this.isOpenFlag = false;
    }
    /** Opens storage handle. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("InMemorySnapshotStorage is already open");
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
    /** Reads snapshot metadata only. */
    async readMetadata() {
        this.ensureOpen();
        if (!this.snapshot)
            return null;
        return {
            lastIncludedIndex: this.snapshot.lastIncludedIndex,
            lastIncludedTerm: this.snapshot.lastIncludedTerm,
        };
    }
    /** Saves deep-copied snapshot payload in memory. */
    async save(snapshot) {
        this.ensureOpen();
        this.snapshot = {
            lastIncludedIndex: snapshot.lastIncludedIndex,
            lastIncludedTerm: snapshot.lastIncludedTerm,
            data: Buffer.from(snapshot.data),
            config: {
                voters: snapshot.config.voters.map(m => ({ ...m })),
                learners: snapshot.config.learners.map(m => ({ ...m })),
            },
        };
    }
    /** Loads deep-copied snapshot payload from memory. */
    async load() {
        this.ensureOpen();
        if (!this.snapshot)
            return null;
        return {
            lastIncludedIndex: this.snapshot.lastIncludedIndex,
            lastIncludedTerm: this.snapshot.lastIncludedTerm,
            data: Buffer.from(this.snapshot.data),
            config: {
                voters: this.snapshot.config.voters.map(m => ({ ...m })),
                learners: this.snapshot.config.learners.map(m => ({ ...m })),
            },
        };
    }
    /** Throws when storage handle is not open. */
    ensureOpen() {
        if (!this.isOpenFlag)
            throw new Error_1.StorageError("InMemorySnapshotStorage is not open");
    }
}
exports.InMemorySnapshotStorage = InMemorySnapshotStorage;
//# sourceMappingURL=InMemorySnapshotStorage.js.map