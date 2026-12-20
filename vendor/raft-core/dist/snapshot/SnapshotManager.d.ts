import { SnapshotStorage, Snapshot, SnapshotMetaData } from "../storage/interfaces/SnapshotStorage";
export type { SnapshotMetaData, Snapshot };
/**
 * Snapshot I/O contract for persistence and metadata access.
 */
export interface SnapshotManagerInterface {
    saveSnapshot(snapshot: Snapshot): Promise<void>;
    loadSnapshot(): Promise<Snapshot | null>;
    hasSnapshot(): boolean;
    getSnapshotMetadata(): SnapshotMetaData | null;
}
/**
 * Snapshot storage wrapper that caches metadata and enforces initialization.
 *
 * @remarks
 * Methods that read or write snapshot data require a prior `initialize()` call
 * to populate in-memory metadata from storage.
 */
export declare class SnapshotManager implements SnapshotManagerInterface {
    private readonly snapshotStorage;
    private cachedIndex;
    private cachedTerm;
    private initialized;
    constructor(snapshotStorage: SnapshotStorage);
    /**
     * Loads snapshot metadata from storage and primes the in-memory cache.
     *
     * @returns Snapshot metadata when a snapshot exists, otherwise null.
     */
    initialize(): Promise<SnapshotMetaData | null>;
    /**
     * Persists a snapshot and updates in-memory metadata.
     *
     * @param snapshot Snapshot to persist including data, index, term, and config.
     */
    saveSnapshot(snapshot: Snapshot): Promise<void>;
    /**
     * Loads the current snapshot from storage.
     *
     * @returns Full snapshot when one exists, otherwise null.
     */
    loadSnapshot(): Promise<Snapshot | null>;
    /** Returns true when a snapshot has been saved and metadata is cached. */
    hasSnapshot(): boolean;
    /** Returns cached snapshot index and term, or null when no snapshot is present. */
    getSnapshotMetadata(): SnapshotMetaData | null;
    /** Throws if initialize() has not been called. */
    private ensureInitialized;
}
//# sourceMappingURL=SnapshotManager.d.ts.map