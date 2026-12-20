import { NodeStorage } from "../interfaces/NodeStorage";
import { InMemoryMetaStorage } from "./InMemoryMetaStorage";
import { InMemoryConfigStorage } from "./InMemoryConfigStorage";
import { InMemoryLogStorage } from "./InMemoryLogStorage";
import { InMemorySnapshotStorage } from "./InMemorySnapshotStorage";
/**
 * NodeStorage implementation backed by in-memory sub-storages.
 */
export declare class InMemoryNodeStorage implements NodeStorage {
    meta: InMemoryMetaStorage;
    config: InMemoryConfigStorage;
    log: InMemoryLogStorage;
    snapshot: InMemorySnapshotStorage;
    constructor();
    /** Opens all in-memory sub-storages if not already open. */
    open(): Promise<void>;
    /** Closes all in-memory sub-storages that are open. */
    close(): Promise<void>;
    /** Returns true when all in-memory sub-storages are open. */
    isOpen(): boolean;
}
//# sourceMappingURL=InMemoryNodeStorage.d.ts.map