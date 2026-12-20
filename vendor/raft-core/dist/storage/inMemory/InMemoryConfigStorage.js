"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.InMemoryConfigStorage = void 0;
const Error_1 = require("../../util/Error");
/**
 * In-memory ConfigStorage implementation for tests and ephemeral runs.
 */
class InMemoryConfigStorage {
    constructor() {
        this.data = null;
        this.isOpenFlag = false;
    }
    /** Opens storage handle. */
    async open() {
        if (this.isOpenFlag)
            throw new Error_1.StorageError("InMemoryConfigStorage is already open");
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
    /** Reads current config snapshot, returning deep-cloned members. */
    async read() {
        this.ensureOpen();
        return this.data
            ? { voters: [...this.data.voters], learners: [...this.data.learners] }
            : null;
    }
    /** Writes committed config snapshot with copied member objects. */
    async write(voters, learners) {
        this.ensureOpen();
        this.data = {
            voters: voters.map(m => ({ ...m })),
            learners: learners.map(m => ({ ...m })),
        };
    }
    /** Throws when storage handle is not open. */
    ensureOpen() {
        if (!this.isOpenFlag)
            throw new Error_1.StorageError("InMemoryConfigStorage is not open");
    }
}
exports.InMemoryConfigStorage = InMemoryConfigStorage;
//# sourceMappingURL=InMemoryConfigStorage.js.map