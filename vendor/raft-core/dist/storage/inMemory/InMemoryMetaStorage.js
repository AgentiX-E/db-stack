"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.InMemoryMetaStorage = void 0;
const Error_1 = require("../../util/Error");
/**
 * In-memory MetaStorage implementation for tests and ephemeral runs.
 */
class InMemoryMetaStorage {
    constructor() {
        this.data = null;
        this.isOpenFlag = false;
    }
    /** Opens storage handle. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("InMemoryMetaStorage is already open");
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
    /** Reads current term/vote snapshot. */
    async read() {
        this.ensureOpen();
        return this.data ? { ...this.data } : null;
    }
    /** Writes term/vote snapshot. */
    async write(term, votedFor) {
        this.ensureOpen();
        this.data = { term, votedFor };
    }
    /** Throws when storage handle is not open. */
    ensureOpen() {
        if (!this.isOpenFlag)
            throw new Error_1.StorageError("InMemoryMetaStorage is not open");
    }
}
exports.InMemoryMetaStorage = InMemoryMetaStorage;
//# sourceMappingURL=InMemoryMetaStorage.js.map