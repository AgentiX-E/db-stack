/**
 * IT-153 — a one-shot subscription removes only itself, not a permanent one
 * that shares the same handler function.
 *
 * The EventBus documents `once` as "Automatically unsubscribed after the first
 * event" and promises that every subscription returns a disposable so a stopped
 * group releases its listeners. The removal loop deleted every entry whose
 * `handler` matched, so registering the same function with both `on` and
 * `once` meant one emit deleted both — the permanent subscriber silently went
 * dead. This is distinct from the IT-145 fix (a throwing once handler was not
 * removed at all).
 */

import { describe, it, expect } from 'vitest';
import { EventBus } from '../../consensus/events/EventBus';

describe('IT-153: once removes only its own subscription', () => {
  it('keeps a permanent on() subscription that shares the once handler', () => {
    const bus = new EventBus();
    const handler = () => {};
    bus.on('leader.elected', handler);
    bus.once('leader.elected', handler);
    expect(bus.subscriberCount('leader.elected')).toBe(2);

    bus.emit({ type: 'leader.elected', timestamp: 0, nodeId: 1, term: 1, leaderId: 1 });

    // The once subscription is consumed; the permanent one must survive.
    expect(bus.subscriberCount('leader.elected')).toBe(1);
  });

  it('CONTROL: a once subscription still fires exactly once', () => {
    const bus = new EventBus();
    let calls = 0;
    bus.once('leader.elected', () => {
      calls += 1;
    });
    const event = { type: 'leader.elected' as const, timestamp: 0, nodeId: 1, term: 1, leaderId: 1 };
    bus.emit(event);
    bus.emit(event);
    expect(calls).toBe(1);
    expect(bus.subscriberCount('leader.elected')).toBe(0);
  });
});
