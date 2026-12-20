"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.InMemoryNodeStorage = void 0;
const InMemoryMetaStorage_1 = require("./InMemoryMetaStorage");
const InMemoryConfigStorage_1 = require("./InMemoryConfigStorage");
const InMemoryLogStorage_1 = require("./InMemoryLogStorage");
const InMemorySnapshotStorage_1 = require("./InMemorySnapshotStorage");
/**
 * NodeStorage implementation backed by in-memory sub-storages.
 */
class InMemoryNodeStorage {
    constructor() {
        this.meta = new InMemoryMetaStorage_1.InMemoryMetaStorage();
        this.config = new InMemoryConfigStorage_1.InMemoryConfigStorage();
        this.log = new InMemoryLogStorage_1.InMemoryLogStorage();
        this.snapshot = new InMemorySnapshotStorage_1.InMemorySnapshotStorage();
    }
    /** Opens all in-memory sub-storages if not already open. */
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
    /** Closes all in-memory sub-storages that are open. */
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
    /** Returns true when all in-memory sub-storages are open. */
    isOpen() {
        return this.meta.isOpen() && this.config.isOpen() && this.log.isOpen() && this.snapshot.isOpen();
    }
}
exports.InMemoryNodeStorage = InMemoryNodeStorage;
//# sourceMappingURL=InMemoryNodeStorage.js.map