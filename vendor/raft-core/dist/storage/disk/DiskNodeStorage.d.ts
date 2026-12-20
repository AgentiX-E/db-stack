import { NodeStorage } from "./../interfaces/NodeStorage";
import { DiskMetaStorage } from "./DiskMetaStorage";
import { DiskConfigStorage } from "./DiskConfigStorage";
import { DiskLogStorage } from "./DiskLogStorage";
import { DiskSnapshotStorage } from "./DiskSnapshotStorage";
/**
 * NodeStorage implementation backed by disk-based sub-storages.
 */
export declare class DiskNodeStorage implements NodeStorage {
    meta: DiskMetaStorage;
    config: DiskConfigStorage;
    log: DiskLogStorage;
    snapshot: DiskSnapshotStorage;
    constructor(dirPath: string);
    /** Opens all disk sub-storages if not already open. */
    open(): Promise<void>;
    /** Closes all disk sub-storages that are open. */
    close(): Promise<void>;
    /** Returns true when all disk sub-storages are open. */
    isOpen(): boolean;
}
//# sourceMappingURL=DiskNodeStorage.d.ts.map