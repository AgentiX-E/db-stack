/**
 * The split-brain detector, asked the questions its mutation run could not answer.
 *
 * IT-216 widened this file's mutation suite from one case file to five and the
 * score moved from 50 % to 68 % — which is the honest reading of a detector that
 * was only ever driven down one path: the other half of its decisions (which
 * datacenter wins, what a resolution deletes, what a restart forgets) had no
 * test that would have objected. Every case below is aimed at one survivor of
 * that run, and each one asserts an answer an operator would read: which DCs the
 * event names, which one it fences, and what the detector still believes after
 * `stop()`.
 *
 * The clock is injected everywhere, so a case about silence costs no wall time
 * and cannot flake on a slow runner.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DCSplitBrainDetector, type DCHeartbeat, type DCSplitBrainConfig } from './DCSplitBrainDetector';
import { HLC } from '../hlc/HLC';

/** A detector whose epoch the case moves by hand. */
function detectorOf(overrides: Partial<DCSplitBrainConfig> = {}): {
  detector: DCSplitBrainDetector;
  at: () => number;
  /** Move the injected epoch, and the fake timers with it. */
  tick: (ms: number) => void;
  /** Move only the injected epoch, for cases about the clock and not the timer. */
  setClock: (milliseconds: number) => void;
} {
  let now = 1_000;
  const detector = new DCSplitBrainDetector({
    nodeId: 'dc-1/node',
    dcId: 'dc-1',
    hlc: new HLC('dc-1/node'),
    heartbeatIntervalMs: 100,
    missedHeartbeatThreshold: 3,
    autoRecover: false,
    clock: { now: () => now },
    ...overrides,
  });
  return {
    detector,
    at: () => now,
    tick: (ms: number) => {
      now += ms;
      vi.advanceTimersByTime(ms);
    },
    setClock: (milliseconds: number) => {
      now = milliseconds;
    },
  };
}

/** One heartbeat, stamped now unless the case says otherwise. */
function beat(dcId: string, logical: number, wallTime = 1_000, timestamp = 1_000): DCHeartbeat {
  return {
    dcId,
    nodeId: `${dcId}/node`,
    hlc: { wallTime, logical, nodeId: `${dcId}/node` },
    appliedCount: 0,
    timestamp,
  };
}

/** Send `count` heartbeats from `dcId`, advancing the logical clock by one each. */
function speak(detector: DCSplitBrainDetector, dcId: string, count: number, from = 1, wallTime = 1_000): void {
  for (let index = 0; index < count; index++) {
    detector.receiveHeartbeat(beat(dcId, from + index, wallTime));
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the lifetime of a detector', () => {
  it('AC-G174: start() is what makes a heartbeat an input, and stop() is what stops it', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();

    expect(detector.isRunning).toBe(false);
    detector.start();
    expect(detector.isRunning).toBe(true);
    detector.stop();
    expect(detector.isRunning).toBe(false);
  });

  it('AC-G175: stop() releases the interval it started', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();

    detector.start();
    expect(vi.getTimerCount()).toBe(1);
    detector.stop();
    // A detector that left its interval behind keeps a node's event loop alive
    // after the host asked it to shut down, and the broadcast it fires is
    // invisible because `started` is false — which is why this had to be counted
    // rather than waited for.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('AC-G176: the timer is what emits a heartbeat, so a stopped detector goes quiet', () => {
    vi.useFakeTimers();
    const { detector, tick } = detectorOf();
    const heard: string[] = [];
    detector.onHeartbeatExpired((event) => heard.push(event.dcId));

    detector.start();
    detector.receiveHeartbeat(beat('dc-2', 1, 1_000, 1_000));
    tick(400);

    expect(heard).toEqual(['dc-2']);

    detector.stop();
    tick(400);
    expect(heard).toEqual(['dc-2']);
  });

  it('AC-G177: a heartbeat received while stopped changes nothing', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();

    // Not started: three advancing beats from two datacenters would be a
    // divergence a moment later, so the early return is observable.
    speak(detector, 'dc-1', 3);
    speak(detector, 'dc-2', 3);
    expect(detector.hasSplitBrain()).toBe(false);

    detector.start();
    detector.receiveHeartbeat(beat('dc-1', 4));
    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G178: stop() forgets what it knew, so a restarted detector is not haunted by it', () => {
    vi.useFakeTimers();
    const { detector, tick } = detectorOf();
    detector.start();
    speakSelfAndPeer(detector, 3);
    expect(detector.hasSplitBrain()).toBe(true);

    detector.stop();
    expect(detector.hasSplitBrain()).toBe(false);
    expect(detector.getActiveSplitBrains()).toEqual([]);

    detector.start();
    // The silent peer was already reported before the stop; a detector that kept
    // `expiredDcs` would suppress the next silence, and one that kept
    // `remoteHeartbeats` would report a silence it never measured.
    const heard: number[] = [];
    detector.onHeartbeatExpired((event) => heard.push(event.silenceMs));
    tick(400);
    expect(heard).toEqual([]);
  });

  it('AC-G178c: a restart is a restart — the chains gathered before it are gone', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();

    detector.start();
    speak(detector, 'dc-2', 3);
    speak(detector, 'dc-1', 2);
    expect(detector.hasSplitBrain()).toBe(false);

    detector.stop();
    detector.start();
    // One heartbeat from the local datacenter after a restart. Judged on its own
    // it is a single frame and cannot be a divergence; judged against the chains
    // from before the stop it is the third entry of one and completes the pair.
    // `stop()` is the host saying "forget", and it forgot everything except the
    // evidence — which is the only state that changes the answer.
    detector.receiveHeartbeat(beat('dc-1', 3));

    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G178b: a restarted detector reports the next silence of the same peer', () => {
    vi.useFakeTimers();
    const { detector, at, tick } = detectorOf();
    const heard: string[] = [];
    detector.onHeartbeatExpired((event) => heard.push(event.dcId));

    detector.start();
    detector.receiveHeartbeat(beat('dc-2', 1, 1_000, at()));
    tick(400);
    expect(heard).toEqual(['dc-2']);

    detector.stop();
    detector.start();
    // `stop()` removes every listener, so the restarted detector is observed
    // through a new one; what the case is about is the memory of the silence.
    detector.onHeartbeatExpired((event) => heard.push(event.dcId));
    detector.receiveHeartbeat(beat('dc-2', 2, 1_000, at()));
    tick(400);

    // `expiredDcs` is how a silence is reported once. Keeping it across a stop
    // would make the restarted detector swallow the first silence it measures.
    expect(heard).toEqual(['dc-2', 'dc-2']);
  });
});

describe('a datacenter that stops speaking', () => {
  it('AC-G179: reports a silence once it is past the timeout, and not one tick early', () => {
    vi.useFakeTimers();
    const { detector, at, tick } = detectorOf();
    const heard: { dcId: string; lastSeen: number; silenceMs: number }[] = [];
    detector.onHeartbeatExpired((event) => heard.push(event));

    detector.start();
    detector.receiveHeartbeat(beat('dc-2', 1, 1_000, at()));

    // 100 ms interval × 3 missed: 300 ms is the last moment that is not silence.
    tick(300);
    expect(heard).toEqual([]);

    tick(100);
    expect(heard).toEqual([{ dcId: 'dc-2', lastSeen: 1_000, silenceMs: 400 }]);
  });

  it('AC-G180: says it once per silence, not once per tick', () => {
    vi.useFakeTimers();
    const { detector, at, tick } = detectorOf();
    const heard: string[] = [];
    detector.onHeartbeatExpired((event) => heard.push(event.dcId));

    detector.start();
    detector.receiveHeartbeat(beat('dc-2', 1, 1_000, at()));
    tick(400);
    tick(2_000);

    expect(heard).toEqual(['dc-2']);
  });

  it('AC-G181: a datacenter that speaks again earns a new report', () => {
    vi.useFakeTimers();
    const { detector, at, tick } = detectorOf();
    const heard: string[] = [];
    detector.onHeartbeatExpired((event) => heard.push(event.dcId));

    detector.start();
    detector.receiveHeartbeat(beat('dc-2', 1, 1_000, at()));
    tick(400);
    detector.receiveHeartbeat(beat('dc-2', 2, 1_000, at()));
    tick(400);

    expect(heard).toEqual(['dc-2', 'dc-2']);
  });

  it('AC-G182: a subscriber can stop listening', () => {
    vi.useFakeTimers();
    const { detector, at, tick } = detectorOf();
    const heard: string[] = [];
    const stop = detector.onHeartbeatExpired((event) => heard.push(event.dcId));

    detector.start();
    detector.receiveHeartbeat(beat('dc-2', 1, 1_000, at()));
    stop();
    tick(400);

    expect(heard).toEqual([]);
  });
});

describe('a divergence', () => {
  it('AC-G182b: a restarted detector has no subscribers left to call', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    const heard: string[] = [];
    detector.onSplitBrainDetected((event) => heard.push(event.winningDc));

    detector.start();
    detector.stop();
    detector.start();
    speakSelfAndPeer(detector, 3);

    expect(detector.hasSplitBrain()).toBe(true);
    expect(heard).toEqual([]);
  });

  it('AC-G183: needs three heartbeats from each side before it is claimed', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    speak(detector, 'dc-1', 2);
    speak(detector, 'dc-2', 3);
    expect(detector.hasSplitBrain()).toBe(false);

    speak(detector, 'dc-1', 1, 3);
    expect(detector.hasSplitBrain()).toBe(true);
  });

  it('AC-G184: names its own datacenter even when it never heard from itself', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    const events: string[][] = [];
    detector.onSplitBrainDetected((event) => events.push([...event.divergedDcs]));
    detector.start();

    // The local chain is built from received heartbeats, so a node that filters
    // its own frames out of the wire still has to appear in the verdict.
    speak(detector, 'dc-2', 3);
    speak(detector, 'dc-3', 3);

    expect(events).toHaveLength(1);
    expect([...(events[0] as string[])].sort()).toEqual(['dc-1', 'dc-2', 'dc-3']);
  });

  it('AC-G185: one side advancing while the other stands still is not a divergence', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    speak(detector, 'dc-1', 3);
    for (let index = 0; index < 3; index++) detector.receiveHeartbeat(beat('dc-2', 5));

    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G186: judges the last three heartbeats, not the whole chain', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    // A datacenter that went to 9, idled at 9, then resumed 1, 2, 3 is advancing
    // now; reading the whole chain would compare 9 with 3 and see a retreat.
    for (const logical of [9, 9, 1, 2, 3]) detector.receiveHeartbeat(beat('dc-2', logical));
    speak(detector, 'dc-1', 3);

    expect(detector.hasSplitBrain()).toBe(true);
  });

  it('AC-G186b: the second chain is read from its last three as well', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    // dc-1 speaks first, so the pair loop holds it as A and dc-2 as B. B idled at
    // 9 and then resumed, exactly as AC-G186 did for A.
    speak(detector, 'dc-1', 3);
    for (const logical of [9, 9, 1, 2, 3]) detector.receiveHeartbeat(beat('dc-2', logical));

    expect(detector.hasSplitBrain()).toBe(true);
  });

  it('AC-G187: a logical clock that ends at zero is not an advance', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    for (const logical of [-2, -1, 0]) detector.receiveHeartbeat(beat('dc-2', logical));
    speak(detector, 'dc-1', 3);

    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G187b: a chain that fell back is not advancing', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    // 5, 4, 3 ends above zero, so only the direction of the comparison refuses
    // it: a detector that read the last value alone would call this advancing.
    for (const logical of [5, 4, 3]) detector.receiveHeartbeat(beat('dc-2', logical));
    speak(detector, 'dc-1', 3);

    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G187c: a chain that stood still is not advancing either', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    for (const logical of [3, 3, 3]) detector.receiveHeartbeat(beat('dc-2', logical));
    speak(detector, 'dc-1', 3);

    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G187d: the second side is judged by the same three rules', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    // dc-1 speaks first, so it is the chain the pair loop reads as A and the
    // other one as B: a rule that only held for A would call this a divergence.
    speak(detector, 'dc-1', 3);
    for (const logical of [-2, -1, 0]) detector.receiveHeartbeat(beat('dc-2', logical));

    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G188: a chain trimmed at a hundred still answers from its last three', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    for (let index = 0; index < 98; index++) detector.receiveHeartbeat(beat('dc-2', 1));
    for (const logical of [2, 3, 4]) detector.receiveHeartbeat(beat('dc-2', logical));
    expect(detector.hasSplitBrain()).toBe(false); // only one datacenter has spoken

    speak(detector, 'dc-1', 3);
    expect(detector.hasSplitBrain()).toBe(true);
  });

  it('AC-G189: stores the event under every datacenter it names', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    speakSelfAndPeer(detector, 3);

    const active = detector.getActiveSplitBrains();
    expect(active).toHaveLength(2);
    expect(active[0]).toBe(active[1]);
  });

  it('AC-G189b: a detector asked to stop listening stops', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    const detected: string[] = [];
    const resolved: string[] = [];
    const stopDetected = detector.onSplitBrainDetected((event) => detected.push(event.winningDc));
    const stopResolved = detector.onSplitBrainResolved((event) => resolved.push(event.winningDc));
    detector.start();

    stopDetected();
    stopResolved();
    speakSelfAndPeer(detector, 3);

    expect(detector.hasSplitBrain()).toBe(true);
    expect(detected).toEqual([]);
    expect(resolved).toEqual([]);
  });

  it('AC-G190: picks the datacenter with the later clock, not the first one seen', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    // dc-3 spoke last in wall time, so it wins even though dc-2 was registered
    // first: a comparison that kept the first entry would fence the newer side.
    speak(detector, 'dc-2', 3, 1, 1_000);
    speak(detector, 'dc-3', 3, 1, 5_000);

    expect(detector.getActiveSplitBrains()[0]?.winningDc).toBe('dc-3');
    expect(detector.getActiveSplitBrains()[0]?.losingDcs).toEqual(['dc-1', 'dc-2']);
  });

  it('AC-G191: breaks a wall-time tie by the identifier the timestamp carries', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();

    speak(detector, 'dc-2', 3, 7, 1_000);
    speak(detector, 'dc-3', 3, 7, 1_000);

    // Same wall time, same logical: `compareHLC` falls back to the node id, and
    // the detector has to pass its own id for each side rather than the winner's.
    expect(detector.getActiveSplitBrains()[0]?.winningDc).toBe('dc-3');
  });
});

describe('a resolution', () => {
  it('AC-G192: fences the losers, empties the active set, and says who lost', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    const resolved: { winningDc: string; losingDcs: string[]; resolution: string }[] = [];
    detector.onSplitBrainResolved((event) => resolved.push(event));
    detector.start();

    speakSelfAndPeer(detector, 3);
    const event = detector.resolveSplitBrain('dc-2');

    expect(event).not.toBeNull();
    expect(event?.winningDc).toBe('dc-2');
    expect(event?.losingDcs).toEqual(['dc-1']);
    expect(event?.resolution).toBe('manual');
    expect(resolved).toHaveLength(1);
    expect(detector.hasSplitBrain()).toBe(false);
    expect(detector.getActiveSplitBrains()).toEqual([]);
  });

  it('AC-G193: a datacenter the event never named resolves nothing', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    detector.start();
    speakSelfAndPeer(detector, 3);

    expect(detector.resolveSplitBrain('dc-9')).toBeNull();
    expect(detector.hasSplitBrain()).toBe(true);
  });

  it('AC-G194: auto-recovery fences the winner and reports it as fenced', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf({ autoRecover: true });
    const resolved: string[] = [];
    detector.onSplitBrainResolved((event) => resolved.push(event.resolution));
    detector.start();

    speakSelfAndPeer(detector, 3);

    expect(resolved).toEqual(['fenced']);
    expect(detector.hasSplitBrain()).toBe(false);
  });

  it('AC-G195: recovery is the default, so an untouched detector does not stay split', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf({ autoRecover: undefined });
    detector.start();

    speakSelfAndPeer(detector, 3);

    expect(detector.hasSplitBrain()).toBe(false);
  });
});

describe('a heartbeat of its own', () => {
  it('AC-G196: counts what the host applied and stamps it with the injected clock', () => {
    const { detector, at, setClock } = detectorOf();
    for (let index = 0; index < 3; index++) detector.recordApply();
    setClock(1_250);

    const generated = detector.generateHeartbeat();

    expect(generated.appliedCount).toBe(3);
    expect(generated.timestamp).toBe(at());
    expect(generated.dcId).toBe('dc-1');
    expect(generated.nodeId).toBe('dc-1/node');
    expect(generated.hlc).toMatchObject({ logical: expect.any(Number), nodeId: 'dc-1/node' });
  });

  it('AC-G197: an injected clock that steps backwards still stamps forwards', () => {
    const { detector, setClock } = detectorOf();
    const first = detector.generateHeartbeat().timestamp;
    setClock(1_010);
    const second = detector.generateHeartbeat().timestamp;
    // `createMonotonicClock` clamps the caller's source; a step back is not an
    // error, it is a floor, and a clock that ran backwards must not make a
    // heartbeat look as old as the silence it is meant to break.
    setClock(900);
    const afterStepBack = detector.generateHeartbeat().timestamp;

    expect(second).toBe(1_010);
    expect(afterStepBack).toBe(1_010);
  });
});

/** Three advancing heartbeats from the local datacenter and one peer. */
function speakSelfAndPeer(detector: DCSplitBrainDetector, count: number): void {
  speak(detector, 'dc-1', count);
  speak(detector, 'dc-2', count);
}

describe('IT-392 pair comparison boundaries', () => {
  it('does not count a progressing chain as a divergence against itself', () => {
    vi.useFakeTimers();
    const { detector } = detectorOf();
    const events: unknown[] = [];
    detector.onSplitBrainDetected((event) => events.push(event));
    detector.start();

    for (let index = 0; index < 3; index++) detector.receiveHeartbeat(beat('dc-1', 5));
    speak(detector, 'dc-2', 3);

    expect(events).toEqual([]);
    expect(detector.hasSplitBrain()).toBe(false);
  });
});
