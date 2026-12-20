"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.EventStore = void 0;
/**
 * In-memory event store that records bus events and broadcasts live updates.
 */
class EventStore {
    /**
     * Subscribes to an event bus and starts buffering incoming events.
     *
     * @param bus Source event bus.
     * @param options Retention configuration.
     */
    constructor(bus, options) {
        this.options = options;
        this.events = [];
        this.liveSubscribers = new Set();
        bus.subscribe((event) => this.append(event));
    }
    /** Appends an event to retention buffer and notifies live subscribers. */
    append(event) {
        this.events.push(event);
        if (this.events.length > this.options.maxEvents) {
            this.events.shift();
        }
        for (const subscriber of this.liveSubscribers) {
            subscriber(event);
        }
    }
    /** Returns a copy of currently retained events. */
    getAllEvents() {
        return [...this.events];
    }
    /**
     * Subscribes to live appended events.
     *
     * @param subscriber Live event callback.
     * @returns Unsubscribe callback.
     */
    onLiveEvent(subscriber) {
        this.liveSubscribers.add(subscriber);
        return () => this.liveSubscribers.delete(subscriber);
    }
    /** Returns current number of retained events. */
    getSize() {
        return this.events.length;
    }
}
exports.EventStore = EventStore;
//# sourceMappingURL=EventStore.js.map