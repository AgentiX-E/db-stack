import { ClusterMember } from "../../config/ClusterConfig";
import { ConfigStorage, ConfigStorageData } from "../interfaces/ConfigStorage";
/**
 * In-memory ConfigStorage implementation for tests and ephemeral runs.
 */
export declare class InMemoryConfigStorage implements ConfigStorage {
    private data;
    private isOpenFlag;
    /** Opens storage handle. */
    open(): Promise<void>;
    /** Closes storage handle. */
    close(): Promise<void>;
    /** Returns true when storage is open. */
    isOpen(): boolean;
    /** Reads current config snapshot, returning deep-cloned members. */
    read(): Promise<ConfigStorageData | null>;
    /** Writes committed config snapshot with copied member objects. */
    write(voters: ClusterMember[], learners: ClusterMember[]): Promise<void>;
    /** Throws when storage handle is not open. */
    private ensureOpen;
}
//# sourceMappingURL=InMemoryConfigStorage.d.ts.map