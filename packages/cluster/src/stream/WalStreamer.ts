/**
 * WalStreamer — Concrete implementation of IWalStreamer.
 *
 * Bridges IWalStorage (Raft log persistence) to external consumers.
 * Supports real-time tailing, historical replay, filtering, catch-up,
 * and backpressure through async subscriber handlers.
 *
 * Architecture:
 *   [IWalStorage] ──readRange──► [WalStreamer] ──StreamEvent──► [Subscriber 1]
 *                                                              ► [Subscriber 2]
 *                                                              ► [Subscriber N]
 *
 * Delivery semantics: at-least-once (subscribers ack to advance position).
 */

import type {
  IWalStreamer,
  StreamEvent,
  StreamFilter,
  StreamAck,
  StreamSubscription,
  StreamHandler,
  WalStreamConfig,
  WatermarkSource,
  GroupWatermark,
} from './IWalStreamer';
import type { IWalStorage } from '../interfaces/wal/IWalStorage';
import type { LogEntry } from '../interfaces/types';
import { WalStreamError } from './StreamErrors';

// ── Default Config ─────────────────────────────────────────

const DEFAULT_CONFIG: WalStreamConfig = {
  maxBufferSize: 1000,
  pollIntervalMs: 100,
  replayBatchSize: 500,
  emitData: true,
};

// ── Internal subscription state ────────────────────────────

interface InternalSubscription {
  id: string;
  subscriberId: string;
  handler: StreamHandler;
  filter: StreamFilter;
  active: boolean;
  eventsEmitted: number;
  lastAckedSequence: number;
  lastAckedIndex: number;
  buffer: StreamEvent[];
}

// ── WalStreamer ────────────────────────────────────────────

export class WalStreamer implements IWalStreamer {
  private storage: IWalStorage | null = null;
  private config: WalStreamConfig = { ...DEFAULT_CONFIG };
  private watermark: WatermarkSource | null = null;
  private subscriptions = new Map<string, InternalSubscription>();
  private _active = false;
  private _globalSequence = 0;
  private _lastEmittedIndex = 0;
  private _pollTimer: ReturnType<typeof setInterval> | null = null;
  private _polling = false;

  // ── Lifecycle ─────────────────────────────────────────────

  get active(): boolean {
    return this._active;
  }

  async init(storage: IWalStorage, config?: Partial<WalStreamConfig>, watermark?: WatermarkSource): Promise<void> {
    this.storage = storage;
    this.watermark = watermark ?? null;
    if (config) {
      this.config = { ...DEFAULT_CONFIG, ...config };
    }
    // Discover the current high-water mark
    const lastRes = await storage.lastEntry();
    if (lastRes.success && lastRes.data) {
      this._lastEmittedIndex = lastRes.data.index;
    }
  }

  async start(): Promise<void> {
    if (!this.storage) throw new Error('WalStreamer: not initialized — call init() first');
    if (this._active) return;

    this._active = true;
    this._startPolling();
  }

  async stop(): Promise<void> {
    this._active = false;
    this._stopPolling();
    // Contract (IWalStreamer.stop): "Stop streaming and close all
    // subscriptions." Draining the buffers alone left every subscription
    // advertising `active: true` on getSubscriptions(), so a stopped stream
    // still claimed to have live consumers. Closing means marking each one
    // inactive; the subscription objects are retained so a later start() can
    // re-use them, but they are no longer live.
    for (const sub of this.subscriptions.values()) {
      sub.active = false;
      sub.buffer.length = 0;
    }
  }

  // ── Subscription ───────────────────────────────────────────

  async subscribe(subscriberId: string, handler: StreamHandler, filter?: StreamFilter): Promise<StreamSubscription> {
    const id = `sub-${subscriberId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const internal: InternalSubscription = {
      id,
      subscriberId,
      handler,
      filter: filter ?? {},
      active: true,
      eventsEmitted: 0,
      lastAckedSequence: 0,
      lastAckedIndex: filter?.fromIndex ?? 0,
      buffer: [],
    };
    this.subscriptions.set(id, internal);
    return this.toPublic(internal);
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    sub.active = false;
    sub.buffer.length = 0;
    this.subscriptions.delete(subscriptionId);
  }

  // ── Replay ────────────────────────────────────────────────

  async replay(fromIndex: number, toIndex: number, handler: StreamHandler, filter?: StreamFilter): Promise<number> {
    if (!this.storage) throw new Error('WalStreamer: not initialized');
    // A read below a required watermark is refused before a single entry is
    // touched: a short answer here would be indistinguishable from "nothing
    // matched the filter".
    await this.requireWatermark(filter);

    let emitted = 0;
    let current = Math.max(1, fromIndex); // Clamp to minimum index 1

    while (current <= toIndex) {
      const end = Math.min(current + this.config.replayBatchSize - 1, toIndex);
      const res = await this.storage.readRange(current, end + 1);

      if (!res.success || !res.data) break;

      const label = await this.appliedLabel();
      for (const entry of res.data) {
        const event = this.entryToEvent(entry, label);
        if (!this.matchesFilter(event, filter)) continue;

        await handler(event);
        emitted++;
      }

      current = end + 1;
      if (current > toIndex) break;
    }

    return emitted;
  }

  // ── Position Tracking ─────────────────────────────────────

  async ack(ack: StreamAck): Promise<void> {
    // Find the subscription by subscriberId (may have multiple subscriptions per subscriber)
    for (const sub of this.subscriptions.values()) {
      if (sub.subscriberId === ack.subscriberId) {
        sub.lastAckedSequence = Math.max(sub.lastAckedSequence, ack.sequence);
        sub.lastAckedIndex = Math.max(sub.lastAckedIndex, ack.entryIndex);
      }
    }
  }

  async getPosition(): Promise<{ sequence: number; entryIndex: number }> {
    return { sequence: this._globalSequence, entryIndex: this._lastEmittedIndex };
  }

  async getLag(subscriberId: string): Promise<number> {
    let maxAckedSeq = 0;
    for (const sub of this.subscriptions.values()) {
      if (sub.subscriberId === subscriberId) {
        maxAckedSeq = Math.max(maxAckedSeq, sub.lastAckedSequence);
      }
    }
    return Math.max(0, this._globalSequence - maxAckedSeq);
  }

  async getSubscriptions(): Promise<StreamSubscription[]> {
    return [...this.subscriptions.values()].map((s) => this.toPublic(s));
  }

  /**
   * Report the committed position of every group this stream can see.
   *
   * Fail-closed: without a source, or with a source that cannot enumerate
   * groups, the answer is a named refusal instead of an empty array that a
   * caller could mistake for "nothing to report".
   */
  async getWatermarks(options?: { requireGlobal?: boolean }): Promise<GroupWatermark[]> {
    const reported = await this.collectWatermarks();
    if (reported.length === 0) throw WalStreamError.sourceMissing();
    if (options?.requireGlobal === true) {
      const notOk = reported.filter((mark) => !mark.ok).map((mark) => mark.group);
      if (notOk.length > 0) throw WalStreamError.nonGlobal(notOk);
    }
    return reported;
  }

  // ── Catch-up ──────────────────────────────────────────────

  async catchUp(subscriberId: string): Promise<number> {
    if (!this.storage) throw new Error('WalStreamer: not initialized');

    const subs = [...this.subscriptions.values()].filter((s) => s.subscriberId === subscriberId && s.active);

    if (subs.length === 0) return 0;

    let totalReplayed = 0;
    const currentLastRes = await this.storage.lastEntry();
    if (!currentLastRes.success || !currentLastRes.data) return 0;

    const currentLastIndex = await this.boundIndex(currentLastRes.data.index);

    for (const sub of subs) {
      // Start from lastAckedIndex+1 (acked means processed up to that index),
      // or from filter.fromIndex, whichever is later. Clamp to minimum 1.
      const baseIdx = Math.max(sub.lastAckedIndex + 1, 1);
      const fromIdx = Math.max(baseIdx, sub.filter.fromIndex ?? 1);
      if (fromIdx > currentLastIndex) continue; // Truly beyond: fromIdx > currentLastIndex
      // fromIdx == currentLastIndex: replay 1 entry
      // fromIdx < currentLastIndex: replay range

      const replayed = await this.replay(fromIdx, currentLastIndex, sub.handler, sub.filter);
      // Delivery is not acknowledgement. IWalStreamer makes `ack()` the only
      // thing that advances a subscriber's resume position: catch-up starts
      // from the last acknowledged index so unacked entries are redelivered.
      // Advancing lastAckedIndex here silently turned at-least-once into
      // at-most-once for every entry a catch-up delivered.
      sub.eventsEmitted += replayed;
      totalReplayed += replayed;
    }

    return totalReplayed;
  }

  // ── Internal: Polling ─────────────────────────────────────

  private _startPolling(): void {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => {
      void this._pollNewEntries();
    }, this.config.pollIntervalMs);
  }

  private _stopPolling(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  private async _pollNewEntries(): Promise<void> {
    if (!this.storage || !this._active || this._polling) return;
    this._polling = true;

    try {
      const lastRes = await this.storage.lastEntry();
      if (!lastRes.success || !lastRes.data) {
        this._polling = false;
        return;
      }

      const latestIndex = await this.boundIndex(lastRes.data.index);
      if (latestIndex <= this._lastEmittedIndex) {
        this._polling = false;
        return;
      }

      // Read new entries
      const fromIdx = this._lastEmittedIndex + 1;
      const toIdx = Math.min(fromIdx + this.config.replayBatchSize - 1, latestIndex);
      const rangeRes = await this.storage.readRange(fromIdx, toIdx + 1);

      if (!rangeRes.success || !rangeRes.data) {
        this._polling = false;
        return;
      }

      const label = await this.appliedLabel();
      for (const entry of rangeRes.data) {
        const event = this.entryToEvent(entry, label);
        this._lastEmittedIndex = entry.index;
        await this._dispatchToSubscribers(event);
      }
    } finally {
      this._polling = false;
    }
  }

  // ── Internal: Dispatch ─────────────────────────────────────

  private async _dispatchToSubscribers(event: StreamEvent): Promise<void> {
    const activeSubs = [...this.subscriptions.values()].filter((s) => s.active);

    // Fan-out to all matching subscribers
    await Promise.all(
      activeSubs.map(async (sub) => {
        if (!this.matchesFilter(event, sub.filter)) return;

        // Backpressure: if buffer exceeds max, block
        while (sub.buffer.length >= this.config.maxBufferSize) {
          await this._delay(10);
        }

        sub.buffer.push(event);
        sub.eventsEmitted++;

        try {
          await sub.handler(event);
        } finally {
          // Remove from buffer after handler completes
          const idx = sub.buffer.indexOf(event);
          if (idx >= 0) sub.buffer.splice(idx, 1);
        }
      }),
    );
  }

  // ── Internal: Helpers ─────────────────────────────────────

  /**
   * Highest index this stream is allowed to emit.
   *
   * With a watermark source, a storage head above the commit index is not yet
   * part of the log a correct read may observe, so it is excluded. A source
   * that throws is treated as "committed nothing" rather than "no gating":
   * failing open here would emit entries no quorum has accepted.
   */
  private async boundIndex(storageHead: number): Promise<number> {
    if (this.watermark?.committed === undefined) return storageHead;
    try {
      const position = await this.watermark.committed();
      return Math.min(storageHead, position.lsn);
    } catch {
      return 0;
    }
  }

  /** The label every event in the current batch carries, when a source exists. */
  private async appliedLabel(): Promise<{ group: string; lsn: number } | undefined> {
    if (this.watermark?.applied === undefined) return undefined;
    try {
      const position = await this.watermark.applied();
      return { group: position.groupId, lsn: position.lsn };
    } catch {
      return undefined;
    }
  }

  /** Refuse a read whose filter demands a watermark the group has not reached. */
  private async requireWatermark(filter?: StreamFilter): Promise<void> {
    const required = filter?.requireWatermark;
    if (required === undefined) return;
    if (this.watermark?.applied === undefined) throw WalStreamError.sourceMissing();
    const applied = await this.watermark.applied();
    if (applied.lsn < required) throw WalStreamError.notReached(required, applied.lsn);
  }

  /** Every group this stream can enumerate, or an empty list when it cannot. */
  private async collectWatermarks(): Promise<GroupWatermark[]> {
    if (this.watermark === null) return [];
    if (this.watermark.groups !== undefined) return this.watermark.groups();
    if (this.watermark.committed === undefined) return [];
    const position = await this.watermark.committed();
    return [{ group: position.groupId, lsn: position.lsn, ok: true }];
  }

  private entryToEvent(entry: LogEntry, label?: { group: string; lsn: number }): StreamEvent {
    this._globalSequence++;
    const event: StreamEvent = {
      sequence: this._globalSequence,
      entry: this.config.emitData ? entry : { ...entry, data: undefined },
      emittedAt: Date.now(),
      groupId: (entry as LogEntry & { groupId?: string }).groupId ?? 'default',
      term: entry.term,
    };
    if (label !== undefined) event.watermark = { group: label.group, lsn: label.lsn };
    return event;
  }

  private matchesFilter(event: StreamEvent, filter?: StreamFilter): boolean {
    if (!filter) return true;

    if (filter.commands && filter.commands.length > 0) {
      if (!filter.commands.includes(event.entry.command)) return false;
    }

    if (filter.minTerm !== undefined) {
      if (event.entry.term < filter.minTerm) return false;
    }

    if (filter.fromIndex !== undefined) {
      if (event.entry.index < filter.fromIndex) return false;
    }

    if (filter.dataMatch) {
      try {
        if (!filter.dataMatch(event.entry.data)) return false;
      } catch {
        return false; // Predicate threw — treat as no-match
      }
    }

    return true;
  }

  private toPublic(internal: InternalSubscription): StreamSubscription {
    return {
      id: internal.id,
      filter: internal.filter,
      active: internal.active,
      eventsEmitted: internal.eventsEmitted,
      lastAckedSequence: internal.lastAckedSequence,
    };
  }

  private _delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
