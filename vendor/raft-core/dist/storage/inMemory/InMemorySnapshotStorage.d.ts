import { Snapshot, SnapshotMetaData, SnapshotStorage } from "../interfaces/SnapshotStorage";
/**
 * In-memory SnapshotStorage implementation for tests and ephemeral runs.
 */
export declare class InMemorySnapshotStorage implements SnapshotStorage {
    private snapshot;
    private isOpenFlag;
    /** Opens storage handle. */
    open(): Promise<void>;
    /** Closes storage handle. */
    close(): Promise<void>;
    /** Returns true when storage is open. */
    isOpen(): boolean;
    /** Reads snapshot metadata only. */
    readMetadata(): Promise<SnapshotMetaData | null>;
    /** Saves deep-copied snapshot payload in memory. */
    save(snapshot: Snapshot): Promise<void>;
    /** Loads deep-copied snapshot payload from memory. */
    load(): Promise<Snapshot | null>;
    /** Throws when storage handle is not open. */
    private ensureOpen;
}
//# sourceMappingURL=InMemorySnapshotStorage.d.ts.map