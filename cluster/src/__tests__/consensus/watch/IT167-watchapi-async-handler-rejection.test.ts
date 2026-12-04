/**
 * IT-167 — WatchApi must report rejections from asynchronous handlers.
 *
 * `IWatchApi.watch` documents `handler` as an "asynchronous callback" and the
 * C-04 rule requires every swallowed listener failure to be observable through
 * the ListenerFailureReporter. A handler typed `() => Promise<void>` that
 * rejects must therefore take the same reporting path as one that throws
 * synchronously. Previously only the synchronous path was caught, so a
 * rejecting handler produced an unhandled rejection and no report at all.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventBus, type ProposalCommittedEvent } from '../../../consensus/events/EventBus';
import { WatchApi, type WatchEvent } from '../../../consensus/watch/WatchApi';
import type { ListenerFailureEvent } from '../../../observability/ListenerFailureReporter';

function committed(index: number, key: string, value: string): ProposalCommittedEvent {
  return {
    type: 'proposal.committed',
    timestamp: Date.now(),
    nodeId: 1,
    index,
    term: 1,
    data: JSON.stringify({ key, value }),
  };
}

/** Let a rejected handler promise settle and its catch callback run. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('IT-167 WatchApi asynchronous handler failures', () => {
  it('reports a rejecting async handler with the documented source', async () => {
    const reported: ListenerFailureEvent[] = [];
    const bus = new EventBus();
    const watch = new WatchApi(bus, (failure) => {
      reported.push(failure);
    });
    const boom = new Error('async-handler-boom');

    watch.watch('crash:', async () => {
      throw boom;
    });
    bus.emit(committed(1, 'crash:1', 'x'));
    await flushMicrotasks();

    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      source: 'WatchApi.handler',
      error: boom,
    });
    expect(reported[0]!.at).toEqual(expect.any(Number));
  });

  it('a rejecting async handler does not affect other watches', async () => {
    const reported: ListenerFailureEvent[] = [];
    const bus = new EventBus();
    const watch = new WatchApi(bus, (failure) => {
      reported.push(failure);
    });
    const received: WatchEvent[] = [];

    watch.watch('crash:', async () => {
      throw new Error('async-handler-boom');
    });
    watch.watch('good:', async (event) => {
      received.push(event);
    });

    bus.emit(committed(1, 'crash:1', 'x'));
    bus.emit(committed(2, 'good:1', 'y'));
    await flushMicrotasks();

    expect(reported).toHaveLength(1);
    expect(received.map((event) => event.key)).toEqual(['good:1']);
  });

  it('a resolving async handler is not reported', async () => {
    const report = vi.fn();
    const bus = new EventBus();
    const watch = new WatchApi(bus, report);
    const received: WatchEvent[] = [];

    watch.watch('ok:', async (event) => {
      received.push(event);
    });
    bus.emit(committed(1, 'ok:1', 'y'));
    await flushMicrotasks();

    expect(received).toHaveLength(1);
    expect(report).not.toHaveBeenCalled();
  });

  it('a broken reporter cannot affect other watches when an async handler rejects', async () => {
    const bus = new EventBus();
    const watch = new WatchApi(bus, () => {
      throw new Error('reporter-boom');
    });
    const received: WatchEvent[] = [];

    watch.watch('crash:', async () => {
      throw new Error('async-handler-boom');
    });
    watch.watch('good:', (event) => {
      received.push(event);
    });

    expect(() => bus.emit(committed(1, 'crash:1', 'x'))).not.toThrow();
    bus.emit(committed(2, 'good:1', 'y'));
    await flushMicrotasks();

    expect(received.map((event) => event.key)).toEqual(['good:1']);
  });
});
