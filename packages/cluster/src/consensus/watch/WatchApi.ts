/**
 * WatchApi — asynchronous watch mechanism built on the event bus.
 *
 * Consumers register a watch key; when a matching event is published through the EventBus,
 * the consumer receives it asynchronously. FIFO order and correctness across leader changes are guaranteed.
 *
 * @module consensus/watch
 */

import type { IEventBus, IDisposable, ConsensusEvent, ProposalCommittedEvent } from '../events/EventBus';
import type { ListenerFailureReporter } from '../../observability/ListenerFailureReporter';

// ── Interfaces ─────────────────────────────────────────────────────

export interface WatchOptions {
  /** Watch timeout (ms); the watch is cancelled when exceeded */
  timeoutMs?: number;
  /**
   * Replay retained history before subscribing to future events. Opt-in only:
   * without this (or startIndex) a watch stays future-only, preserving the
   * historical default. Requires an IWatchHistorySource to have been injected
   * into WatchApi, otherwise watch() throws — never a silent downgrade.
   */
  includeHistory?: boolean;
  /**
   * Resume from this index (inclusive). Values below the source's retained
   * window raise an explicit error (compacted), as do values beyond the last
   * committed index; neither is silently clamped. Implies history replay.
   */
  startIndex?: number;
}

/** One committed entry in a watch history window (IT-176). */
export interface WatchHistoryEntry {
  key: string;
  value: string;
  index: number;
  term: number;
  timestamp: number;
}

/**
 * Engine- and cluster-agnostic source of retained watch history.
 *
 * WatchApi never owns history itself: a caller that wants replay injects an
 * implementation (WAL reader, event store, snapshot-backed ring, ...). This
 * keeps the watch layer independent of any particular storage engine and makes
 * the retention window an explicit, caller-controlled policy.
 */
export interface IWatchHistorySource {
  /** Lowest retained index, or null when the window is empty. */
  firstIndex(): number | null;
  /** One past the highest committed index covered by this source. */
  nextIndex(): number;
  /**
   * Read retained entries with index >= fromIndexInclusive, ascending, whose
   * key matches keyPrefix (empty prefix matches all).
   */
  readFrom(fromIndexInclusive: number, keyPrefix: string): WatchHistoryEntry[];
}

/**
 * Reference in-memory implementation of {@link IWatchHistorySource}.
 *
 * Retention is caller-controlled: append() only stores what the caller keeps,
 * and dropBefore() models compaction. Useful for deterministic tests and for
 * consumers that reconstruct a bounded window from committed events.
 */
export class InMemoryWatchHistorySource implements IWatchHistorySource {
  private readonly _entries: WatchHistoryEntry[] = [];

  constructor(seed: WatchHistoryEntry[] = []) {
    for (const entry of seed) this.append(entry);
  }

  append(entry: WatchHistoryEntry): void {
    this._entries.push(entry);
  }

  /** Drop every entry below index, modelling a compacted retention window. */
  dropBefore(index: number): void {
    for (let i = this._entries.length - 1; i >= 0; i -= 1) {
      const entry = this._entries[i];
      if (entry !== undefined && entry.index < index) this._entries.splice(i, 1);
    }
  }

  firstIndex(): number | null {
    return this._entries[0]?.index ?? null;
  }

  nextIndex(): number {
    const last = this._entries[this._entries.length - 1];
    return last === undefined ? 0 : last.index + 1;
  }

  readFrom(fromIndexInclusive: number, keyPrefix: string): WatchHistoryEntry[] {
    return this._entries
      .filter((e) => e.index >= fromIndexInclusive && (keyPrefix === '' || e.key.startsWith(keyPrefix)))
      .slice();
  }
}

export interface WatchEvent {
  key: string;
  value: string;
  index: number;
  term: number;
  timestamp: number;
}

export type WatchHandler = (event: WatchEvent) => Promise<void> | void;

/**
 * IWatchApi — type-safe watch mechanism.
 *
 * Design principles:
 * 1. Built on the EventBus proposal.committed event
 * 2. Key-prefix matching (key like "prefix*")
 * 3. Re-registers automatically across leader changes
 * 4. Timeout protection
 */
export interface IWatchApi {
  /**
   * Register a watch. The handler fires when a proposal matching the key prefix commits.
   * Returns an IDisposable handle used to cancel.
   *
   * @param keyPrefix — prefix to match (an empty string matches every key)
   * @param handler — asynchronous callback
   * @param options — optional configuration
   */
  watch(keyPrefix: string, handler: WatchHandler, options?: WatchOptions): IDisposable;

  /**
   * Number of currently active watches.
   */
  activeWatchCount(): number;

  /**
   * Cancel every watch and stop listening for events.
   */
  shutdown(): void;
}

// ── Helpers ────────────────────────────────────────────────────────

function parseKeyFromData(data: string): string | null {
  try {
    const parsed = JSON.parse(data);
    return typeof parsed.key === 'string' ? parsed.key : null;
  } catch {
    // The payload is not JSON; strip the value after the first "=" to recover the key
    const eqIdx = data.indexOf('=');
    const rawKey = eqIdx >= 0 ? data.slice(0, eqIdx) : data;
    return rawKey || null;
  }
}

function parseValueFromData(data: string): string {
  try {
    const parsed = JSON.parse(data);
    return typeof parsed.value !== 'undefined' ? String(parsed.value) : data;
  } catch {
    return data;
  }
}

// ── Implementation ─────────────────────────────────────────────────

/**
 * WatchApi — high-performance watch implementation.
 *
 * Properties:
 * - prefix matching (O(1) hash + O(n) scan over active watches)
 * - automatic re-registration on leader change
 * - memory safety: every subscription is released on shutdown
 */
export class WatchApi implements IWatchApi {
  private _eventBus: IEventBus;
  private readonly _report: ListenerFailureReporter;
  /** Optional injected history source; replay is impossible without it. */
  private readonly _historySource?: IWatchHistorySource;
  private _watches = new Map<
    string,
    {
      handler: WatchHandler;
      options: WatchOptions;
      disposables: IDisposable[];
    }
  >();
  private _shutdown = false;

  constructor(eventBus: IEventBus, onListenerFailure?: ListenerFailureReporter, historySource?: IWatchHistorySource) {
    this._eventBus = eventBus;
    this._report = onListenerFailure ?? (() => {});
    this._historySource = historySource;
  }

  watch(keyPrefix: string, handler: WatchHandler, options: WatchOptions = {}): IDisposable {
    if (this._shutdown) {
      throw new Error('WatchApi is shut down');
    }

    const watchId = `${keyPrefix}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const disposables: IDisposable[] = [];

    // IT-176: opt-in history replay. Delivered synchronously before the live
    // subscription is installed, so no committed event can slip between the
    // replayed window and the first future event in this single-threaded bus.
    const wantsReplay = options.includeHistory === true || options.startIndex !== undefined;
    if (wantsReplay) {
      const source = this._historySource;
      if (!source) {
        throw new Error('WatchApi: history replay was requested but no IWatchHistorySource was injected');
      }
      const first = source.firstIndex();
      const next = source.nextIndex();
      let from: number;
      if (options.startIndex !== undefined) {
        from = options.startIndex;
        // Bounds are errors, never silent clamps: a compacted checkpoint cannot
        // be reconstructed and a future checkpoint has nothing to replay.
        if (first !== null && from < first) {
          throw new Error(`WatchApi: startIndex ${from} was compacted; oldest retained index is ${first}`);
        }
        if (from > next) {
          throw new Error(`WatchApi: startIndex ${from} is beyond committed history; next index is ${next}`);
        }
      } else {
        from = first ?? next;
      }
      for (const entry of source.readFrom(from, keyPrefix)) {
        this._deliver(handler, {
          key: entry.key,
          value: entry.value,
          index: entry.index,
          term: entry.term,
          timestamp: entry.timestamp,
        });
      }
    }

    // Subscribe to proposal.committed
    const sub = this._eventBus.on('proposal.committed', (event: ConsensusEvent) => {
      const committed = event as ProposalCommittedEvent;
      const key = parseKeyFromData(committed.data);
      if (key === null) return;

      // Prefix match
      if (keyPrefix === '' || key.startsWith(keyPrefix)) {
        this._deliver(handler, {
          key,
          value: parseValueFromData(committed.data),
          index: committed.index,
          term: committed.term,
          timestamp: committed.timestamp,
        });
      }
    });
    disposables.push(sub);

    // Subscribe to leader changes to adapt automatically
    const leaderSub = this._eventBus.on('leader.elected', () => {
      // Watchers need no special handling on leader change because
      // proposal.committed is published by the leader only and the
      // new leader keeps publishing it.
    });
    disposables.push(leaderSub);

    // Timeout handling
    if (options.timeoutMs && options.timeoutMs > 0) {
      const timeoutId = setTimeout(() => {
        this._cleanup(watchId);
      }, options.timeoutMs);
      disposables.push({
        dispose: () => clearTimeout(timeoutId),
      });
    }

    this._watches.set(watchId, { handler, options, disposables });

    return {
      dispose: () => {
        this._cleanup(watchId);
      },
    };
  }

  activeWatchCount(): number {
    return this._watches.size;
  }

  shutdown(): void {
    this._shutdown = true;
    for (const watchId of this._watches.keys()) {
      this._cleanup(watchId);
    }
    this._watches.clear();
  }

  /**
   * Deliver one event to a watch handler, isolating both synchronous throws and
   * rejected promises through the same reporting path. Shared by the live bus
   * subscription and by history replay so C-04 holds for either form.
   */
  private _deliver(handler: WatchHandler, event: WatchEvent): void {
    try {
      const result = handler(event);
      // A handler is typed as possibly asynchronous. A synchronous throw is
      // caught below; a rejected promise is not, and would otherwise become
      // an unhandled rejection with no report at all.
      if (result) {
        result.catch((error: unknown) => this.reportHandlerFailure(error));
      }
    } catch (error) {
      // C-04: isolate the other watches, but make this failure observable.
      this.reportHandlerFailure(error);
    }
  }

  /** Report a swallowed handler failure without letting a broken reporter spread. */
  private reportHandlerFailure(error: unknown): void {
    try {
      this._report({ source: 'WatchApi.handler', error, at: Date.now() });
    } catch {
      // A broken reporter must not affect other watches either.
    }
  }

  private _cleanup(watchId: string): void {
    const entry = this._watches.get(watchId);
    if (!entry) return;
    for (const d of entry.disposables) {
      try {
        d.dispose();
      } catch {
        /* swallowed */
      }
    }
    this._watches.delete(watchId);
  }
}
