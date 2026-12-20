import { RaftEvent, RaftEventBus } from "./RaftEvents";
/**
 * In-process event bus implementation with in-memory subscriber list.
 */
export declare class LocalEventBus implements RaftEventBus {
    private handlers;
    /** Publishes an event to all current subscribers. */
    emit(event: RaftEvent): void;
    /**
     * Registers a subscriber callback.
     *
     * @param handler Subscriber function.
     * @returns Unsubscribe callback.
     */
    subscribe(handler: (event: RaftEvent) => void): () => void;
}
/**
 * Event bus implementation that drops all events and subscriptions.
 */
export declare class NoOpEventBus implements RaftEventBus {
    /** Ignores published events. */
    emit(_event: RaftEvent): void;
    /** Returns a no-op unsubscribe callback. */
    subscribe(handler: (event: RaftEvent) => void): () => void;
}
//# sourceMappingURL=EventBus.d.ts.map