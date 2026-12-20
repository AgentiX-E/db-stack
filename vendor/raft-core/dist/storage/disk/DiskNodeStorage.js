"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DiskNodeStorage = void 0;
const DiskMetaStorage_1 = require("./DiskMetaStorage");
const DiskConfigStorage_1 = require("./DiskConfigStorage");
const DiskLogStorage_1 = require("./DiskLogStorage");
const DiskSnapshotStorage_1 = require("./DiskSnapshotStorage");
/**
 * NodeStorage implementation backed by disk-based sub-storages.
 */
class DiskNodeStorage {
    constructor(dirPath) {
        this.meta = new DiskMetaStorage_1.DiskMetaStorage(dirPath);
        this.config = new DiskConfigStorage_1.DiskConfigStorage(dirPath);
        this.log = new DiskLogStorage_1.DiskLogStorage(dirPath);
        this.snapshot = new DiskSnapshotStorage_1.DiskSnapshotStorage(dirPath);
    }
    /** Opens all disk sub-storages if not already open. */
    async open() {
        if (!this.meta.isOpen())
            await this.meta.open();
        if (!this.config.isOpen())
            await this.config.open();
        if (!this.log.isOpen())
            await this.log.open();
        if (!this.snapshot.isOpen())
            await this.snapshot.open();
    }
    /** Closes all disk sub-storages that are open. */
    async close() {
        if (this.meta.isOpen())
            await this.meta.close();
        if (this.config.isOpen())
            await this.config.close();
        if (this.log.isOpen())
            await this.log.close();
        if (this.snapshot.isOpen())
            await this.snapshot.close();
    }
    /** Returns true when all disk sub-storages are open. */
    isOpen() {
        return this.meta.isOpen() && this.config.isOpen() && this.log.isOpen() && this.snapshot.isOpen();
    }
}
exports.DiskNodeStorage = DiskNodeStorage;
//# sourceMappingURL=DiskNodeStorage.js.map