"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.NoOpEventBus = exports.LocalEventBus = void 0;
/**
 * In-process event bus implementation with in-memory subscriber list.
 */
class LocalEventBus {
    constructor() {
        this.handlers = [];
    }
    /** Publishes an event to all current subscribers. */
    emit(event) {
        for (const handler of this.handlers) {
            try {
                handler(event);
            }
            catch {
                // pass
            }
        }
    }
    /**
     * Registers a subscriber callback.
     *
     * @param handler Subscriber function.
     * @returns Unsubscribe callback.
     */
    subscribe(handler) {
        this.handlers.push(handler);
        return () => {
            this.handlers = this.handlers.filter(h => h !== handler);
        };
    }
}
exports.LocalEventBus = LocalEventBus;
/**
 * Event bus implementation that drops all events and subscriptions.
 */
class NoOpEventBus {
    /** Ignores published events. */
    emit(_event) {
        // no-op
    }
    /** Returns a no-op unsubscribe callback. */
    subscribe(handler) {
        return () => {
            // no-op
        };
    }
}
exports.NoOpEventBus = NoOpEventBus;
//# sourceMappingURL=EventBus.js.map