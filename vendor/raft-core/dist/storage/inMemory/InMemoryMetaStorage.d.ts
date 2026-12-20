import { MetaData, MetaStorage } from "../interfaces/MetaStorage";
import { NodeId } from "../../core/Config";
/**
 * In-memory MetaStorage implementation for tests and ephemeral runs.
 */
export declare class InMemoryMetaStorage implements MetaStorage {
    private data;
    private isOpenFlag;
    /** Opens storage handle. */
    open(): Promise<void>;
    /** Closes storage handle. */
    close(): Promise<void>;
    /** Returns true when storage is open. */
    isOpen(): boolean;
    /** Reads current term/vote snapshot. */
    read(): Promise<MetaData | null>;
    /** Writes term/vote snapshot. */
    write(term: number, votedFor: NodeId | null): Promise<void>;
    /** Throws when storage handle is not open. */
    private ensureOpen;
}
//# sourceMappingURL=InMemoryMetaStorage.d.ts.map