import { RaftEvent, RaftEventBus } from "./RaftEvents";
/**
 * Configuration for in-memory event retention.
 */
export interface EventStoreOptions {
    /** Maximum number of retained historical events. */
    maxEvents: number;
}
/**
 * In-memory event store that records bus events and broadcasts live updates.
 */
export declare class EventStore {
    private options;
    private events;
    private liveSubscribers;
    /**
     * Subscribes to an event bus and starts buffering incoming events.
     *
     * @param bus Source event bus.
     * @param options Retention configuration.
     */
    constructor(bus: RaftEventBus, options: EventStoreOptions);
    /** Appends an event to retention buffer and notifies live subscribers. */
    private append;
    /** Returns a copy of currently retained events. */
    getAllEvents(): RaftEvent[];
    /**
     * Subscribes to live appended events.
     *
     * @param subscriber Live event callback.
     * @returns Unsubscribe callback.
     */
    onLiveEvent(subscriber: (event: RaftEvent) => void): () => void;
    /** Returns current number of retained events. */
    getSize(): number;
}
//# sourceMappingURL=EventStore.d.ts.map