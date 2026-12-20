"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SnapshotManager = void 0;
const Error_1 = require("../util/Error");
/**
 * Snapshot storage wrapper that caches metadata and enforces initialization.
 *
 * @remarks
 * Methods that read or write snapshot data require a prior `initialize()` call
 * to populate in-memory metadata from storage.
 */
class SnapshotManager {
    constructor(snapshotStorage) {
        this.snapshotStorage = snapshotStorage;
        this.cachedIndex = 0;
        this.cachedTerm = 0;
        this.initialized = false;
    }
    /**
     * Loads snapshot metadata from storage and primes the in-memory cache.
     *
     * @returns Snapshot metadata when a snapshot exists, otherwise null.
     */
    async initialize() {
        if (this.initialized) {
            return this.cachedIndex > 0
                ? { lastIncludedIndex: this.cachedIndex, lastIncludedTerm: this.cachedTerm }
                : null;
        }
        const meta = await this.snapshotStorage.readMetadata();
        if (!meta) {
            this.initialized = true;
            return null;
        }
        this.cachedIndex = meta.lastIncludedIndex;
        this.cachedTerm = meta.lastIncludedTerm;
        this.initialized = true;
        return { lastIncludedIndex: this.cachedIndex, lastIncludedTerm: this.cachedTerm };
    }
    /**
     * Persists a snapshot and updates in-memory metadata.
     *
     * @param snapshot Snapshot to persist including data, index, term, and config.
     */
    async saveSnapshot(snapshot) {
        this.ensureInitialized();
        await this.snapshotStorage.save(snapshot);
        this.cachedIndex = snapshot.lastIncludedIndex;
        this.cachedTerm = snapshot.lastIncludedTerm;
    }
    /**
     * Loads the current snapshot from storage.
     *
     * @returns Full snapshot when one exists, otherwise null.
     */
    async loadSnapshot() {
        this.ensureInitialized();
        if (this.cachedIndex === 0) {
            return null;
        }
        return await this.snapshotStorage.load();
    }
    /** Returns true when a snapshot has been saved and metadata is cached. */
    hasSnapshot() {
        this.ensureInitialized();
        return this.cachedIndex > 0;
    }
    /** Returns cached snapshot index and term, or null when no snapshot is present. */
    getSnapshotMetadata() {
        this.ensureInitialized();
        return this.cachedIndex > 0 ? { lastIncludedIndex: this.cachedIndex, lastIncludedTerm: this.cachedTerm } : null;
    }
    /** Throws if initialize() has not been called. */
    ensureInitialized() {
        if (!this.initialized) {
            throw new Error_1.StorageError("SnapshotManager is not initialized. Call initialize() before using.");
        }
    }
}
exports.SnapshotManager = SnapshotManager;
//# sourceMappingURL=SnapshotManager.js.map