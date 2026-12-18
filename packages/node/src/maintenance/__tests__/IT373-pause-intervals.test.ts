/**
 * IT-373 — the maintenance scheduler owns the pause/resume interval.
 *
 * `PauseRequest.pauseAt`/`resumeAt` and `ResumeRequest.resumeAt` used to be
 * declared and read by no branch: `requestPause` called every `onPaused` at
 * once, so a caller that named a future interval got an immediate pause and no
 * record of what it had asked for. These cases pin the boundary behaviour, the
 * refusals, the tracked interval read view and the error paths.
 *
 * @module @agentix-e/db-node/maintenance/__tests__
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MaintenanceWindowScheduler } from '../impl/MaintenanceWindowScheduler.js';
import type { PauseRequest, ResumeRequest } from '../interfaces/IMaintenanceScheduler.js';

const T0 = Date.UTC(2026, 11, 19, 10, 0, 0, 0);
const SECOND = 1_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Node's maximum timer delay; a longer wait must be split into segments. */
const MAX_TIMER_DELAY = 2_147_483_647;

function pauseRequest(overrides: Partial<PauseRequest> = {}): PauseRequest {
  return {
    instanceId: 'inst-1',
    resources: ['orders', 'ledger'],
    pauseAt: T0,
    resumeAt: T0 + HOUR,
    onPaused: async () => {},
    ...overrides,
  };
}

function resumeRequest(overrides: Partial<ResumeRequest> = {}): ResumeRequest {
  return {
    instanceId: 'inst-1',
    resources: ['orders', 'ledger'],
    resumeAt: T0 + HOUR,
    onResume: async () => {},
    ...overrides,
  };
}

describe('IT-373 — scheduler-owned pause intervals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('IT-373.1: refuses malformed pause timestamps before touching any resource', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];
    const onPaused = async (resource: string): Promise<void> => {
      paused.push(resource);
    };

    const invalidPauseAt: Array<[string, number]> = [
      ['negative', -1],
      ['fractional', 1.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['unsafe', Number.MAX_SAFE_INTEGER + 1],
    ];
    for (const [, pauseAt] of invalidPauseAt) {
      await expect(scheduler.requestPause(pauseRequest({ pauseAt, onPaused }))).rejects.toThrow(
        'pauseAt must be a non-negative safe integer',
      );
    }

    const invalidResumeAt: Array<[string, number]> = [
      ['negative', -1],
      ['fractional', 1.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.NEGATIVE_INFINITY],
      ['unsafe', Number.MAX_SAFE_INTEGER + 1],
    ];
    for (const [, resumeAt] of invalidResumeAt) {
      await expect(scheduler.requestPause(pauseRequest({ resumeAt, onPaused }))).rejects.toThrow(
        'resumeAt must be a non-negative safe integer',
      );
    }

    expect(paused).toEqual([]);
    expect(scheduler.getPauseIntervals()).toEqual([]);
  });

  it('IT-373.2: refuses an interval whose resume boundary is not after its pause boundary', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];

    await expect(
      scheduler.requestPause(
        pauseRequest({
          pauseAt: T0,
          resumeAt: T0,
          onPaused: async (r) => {
            paused.push(r);
          },
        }),
      ),
    ).rejects.toThrow('resumeAt must be after pauseAt');
    await expect(
      scheduler.requestPause(
        pauseRequest({
          pauseAt: T0,
          resumeAt: T0 - 1,
          onPaused: async (r) => {
            paused.push(r);
          },
        }),
      ),
    ).rejects.toThrow('resumeAt must be after pauseAt');

    expect(paused).toEqual([]);
    expect(scheduler.getPauseIntervals()).toEqual([]);
  });

  it('IT-373.3: applies a future pause at pauseAt, not before, and records the phase', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];
    const pending = scheduler.requestPause(
      pauseRequest({
        pauseAt: T0 + 5 * SECOND,
        resumeAt: T0 + HOUR,
        onPaused: async (resource) => {
          paused.push(resource);
        },
      }),
    );

    await Promise.resolve();
    expect(paused).toEqual([]);
    expect(scheduler.getPauseInterval('inst-1')).toEqual({
      instanceId: 'inst-1',
      resources: ['orders', 'ledger'],
      pauseAt: T0 + 5 * SECOND,
      resumeAt: T0 + HOUR,
      state: 'scheduled',
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(paused).toEqual([]);
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('scheduled');

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(paused).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')).toEqual({
      instanceId: 'inst-1',
      resources: ['orders', 'ledger'],
      pauseAt: T0 + 5 * SECOND,
      resumeAt: T0 + HOUR,
      state: 'paused',
      pausedAt: T0 + 5 * SECOND,
    });
  });

  it('IT-373.4: a boundary exactly now applies without waiting for a timer tick', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];
    await scheduler.requestPause(
      pauseRequest({
        pauseAt: T0,
        resumeAt: T0 + HOUR,
        onPaused: async (r) => {
          paused.push(r);
        },
      }),
    );
    expect(paused).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.pausedAt).toBe(T0);
  });

  it('IT-373.5: a pause boundary already in the past applies immediately', async () => {
    vi.setSystemTime(T0);
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];
    await scheduler.requestPause(
      pauseRequest({
        pauseAt: T0 - HOUR,
        resumeAt: T0 - 30 * 60 * 1000,
        onPaused: async (r) => {
          paused.push(r);
        },
      }),
    );
    expect(paused).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.pausedAt).toBe(T0);
  });

  it('IT-373.6: captures the resource list at request time', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];
    const resources = ['orders', 'ledger'];
    const pending = scheduler.requestPause(
      pauseRequest({
        resources,
        pauseAt: T0 + SECOND,
        resumeAt: T0 + HOUR,
        onPaused: async (r) => {
          paused.push(r);
        },
      }),
    );
    resources.push('mutated-after-request');
    await vi.advanceTimersByTimeAsync(SECOND);
    await pending;

    expect(paused).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.resources).toEqual(['orders', 'ledger']);
  });

  it('IT-373.7: awaits callbacks in order and stops at a failing resource', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const order: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = scheduler.requestPause(
      pauseRequest({
        pauseAt: T0,
        onPaused: async (resource) => {
          order.push(resource);
          if (resource === 'orders') await gate;
          if (resource === 'ledger') throw new Error('ledger refused to pause');
        },
      }),
    );

    await Promise.resolve();
    expect(order).toEqual(['orders']);
    release!();
    await expect(pending).rejects.toThrow('ledger refused to pause');
    expect(order).toEqual(['orders', 'ledger']);
  });

  it('IT-373.8: a failed pause leaves no active interval and accepts a retry', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    let fail = true;

    await expect(
      scheduler.requestPause(
        pauseRequest({
          pauseAt: T0,
          onPaused: async () => {
            if (fail) throw new Error('engine busy');
          },
        }),
      ),
    ).rejects.toThrow('engine busy');

    expect(scheduler.getPauseInterval('inst-1')).toBeNull();
    expect(scheduler.getPauseIntervals()).toEqual([]);

    fail = false;
    const paused: string[] = [];
    await scheduler.requestPause(
      pauseRequest({
        pauseAt: T0,
        onPaused: async (r) => {
          paused.push(r);
        },
      }),
    );
    expect(paused).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('paused');
  });

  it('IT-373.9: refuses a second active interval for the same instance', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    await scheduler.requestPause(pauseRequest({ pauseAt: T0, resumeAt: T0 + HOUR }));

    await expect(scheduler.requestPause(pauseRequest({ pauseAt: T0, resumeAt: T0 + HOUR }))).rejects.toThrow(
      'A pause interval for instance "inst-1" is already active',
    );
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('paused');

    await scheduler.requestResume(resumeRequest({ resumeAt: T0 }));
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('resumed');

    // Once resumed the instance may start a new interval, replacing the finished one.
    const paused: string[] = [];
    await scheduler.requestPause(
      pauseRequest({
        resources: ['orders'],
        pauseAt: T0,
        resumeAt: T0 + 2 * HOUR,
        onPaused: async (r) => {
          paused.push(r);
        },
      }),
    );
    expect(paused).toEqual(['orders']);
    expect(scheduler.getPauseInterval('inst-1')).toMatchObject({ resources: ['orders'], state: 'paused' });
  });

  it('IT-373.10: waits until resumeAt before resuming and updates the tracked interval', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    await scheduler.requestPause(pauseRequest({ pauseAt: T0, resumeAt: T0 + HOUR }));

    const resumed: string[] = [];
    const pending = scheduler.requestResume(
      resumeRequest({
        resumeAt: T0 + 10 * SECOND,
        onResume: async (resource) => {
          resumed.push(resource);
        },
      }),
    );

    await Promise.resolve();
    expect(resumed).toEqual([]);
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('paused');

    await vi.advanceTimersByTimeAsync(9_999);
    expect(resumed).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(resumed).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')).toEqual({
      instanceId: 'inst-1',
      resources: ['orders', 'ledger'],
      pauseAt: T0,
      resumeAt: T0 + HOUR,
      state: 'resumed',
      pausedAt: T0,
      resumedAt: T0 + 10 * SECOND,
    });
  });

  it('IT-373.11: a resume boundary exactly now or in the past resumes immediately', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    await scheduler.requestPause(pauseRequest({ pauseAt: T0, resumeAt: T0 + HOUR }));

    const first: string[] = [];
    await scheduler.requestResume(
      resumeRequest({
        resumeAt: T0,
        onResume: async (r) => {
          first.push(r);
        },
      }),
    );
    expect(first).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.resumedAt).toBe(T0);

    const second: string[] = [];
    await scheduler.requestResume(
      resumeRequest({
        resumeAt: T0 - SECOND,
        onResume: async (r) => {
          second.push(r);
        },
      }),
    );
    expect(second).toEqual(['orders', 'ledger']);
  });

  it('IT-373.12: refuses a malformed resume timestamp', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const resumed: string[] = [];
    for (const resumeAt of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        scheduler.requestResume(
          resumeRequest({
            resumeAt,
            onResume: async (r) => {
              resumed.push(r);
            },
          }),
        ),
      ).rejects.toThrow('resumeAt must be a non-negative safe integer');
    }
    expect(resumed).toEqual([]);
  });

  it('IT-373.13: a failing resume keeps the interval paused and stops at the failing resource', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    await scheduler.requestPause(pauseRequest({ pauseAt: T0, resumeAt: T0 + HOUR }));
    const resumed: string[] = [];

    await expect(
      scheduler.requestResume(
        resumeRequest({
          resumeAt: T0,
          onResume: async (resource) => {
            if (resource === 'ledger') throw new Error('ledger refused to resume');
            resumed.push(resource);
          },
        }),
      ),
    ).rejects.toThrow('ledger refused to resume');

    expect(resumed).toEqual(['orders']);
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('paused');
    expect(scheduler.getPauseInterval('inst-1')?.resumedAt).toBeUndefined();
  });

  it('IT-373.14: resuming an untracked instance still calls onResume and creates no interval', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const resumed: string[] = [];
    await scheduler.requestResume(
      resumeRequest({
        instanceId: 'no-pause-requested',
        resumeAt: T0,
        onResume: async (r) => {
          resumed.push(r);
        },
      }),
    );
    expect(resumed).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('no-pause-requested')).toBeNull();
  });

  it('IT-373.15: read views are copies and intervals keep request order', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    await scheduler.requestPause(pauseRequest({ instanceId: 'inst-b', pauseAt: T0 }));
    await scheduler.requestPause(pauseRequest({ instanceId: 'inst-a', pauseAt: T0 }));

    const view = scheduler.getPauseInterval('inst-b')!;
    expect(view.resources).toEqual(['orders', 'ledger']);
    (view.resources as string[]).push('injected');
    expect(scheduler.getPauseInterval('inst-b')?.resources).toEqual(['orders', 'ledger']);

    const list = scheduler.getPauseIntervals();
    expect(list.map((entry) => entry.instanceId)).toEqual(['inst-b', 'inst-a']);
    expect(list[0]!.resources).toEqual(['orders', 'ledger']);
    expect(list[1]!.resources).toEqual(['orders', 'ledger']);
    (list[0]!.resources as string[]).push('injected-again');
    expect(scheduler.getPauseInterval('inst-b')?.resources).toEqual(['orders', 'ledger']);
  });

  it('IT-373.17: accepts epoch zero as a valid boundary for both halves', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];
    await scheduler.requestPause(
      pauseRequest({
        pauseAt: 0,
        resumeAt: 1,
        onPaused: async (r) => {
          paused.push(r);
        },
      }),
    );
    expect(paused).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.pauseAt).toBe(0);

    const resumed: string[] = [];
    await scheduler.requestResume(
      resumeRequest({
        resumeAt: 0,
        onResume: async (r) => {
          resumed.push(r);
        },
      }),
    );
    expect(resumed).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('resumed');
  });

  it('IT-373.18: arms the interval timer with unref so a pending boundary never pins the process', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const unref = vi.fn();
    const delays: Array<number | undefined> = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number) => {
      delays.push(delay);
      return { unref } as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;
    try {
      const pending = scheduler.requestPause(pauseRequest({ pauseAt: T0 + SECOND, resumeAt: T0 + HOUR }));
      await Promise.resolve();
      expect(delays).toEqual([SECOND]);
      expect(unref).toHaveBeenCalledTimes(1);
      // The stub never fires; leaving the promise pending exercises only the
      // arming path this case is about.
      void pending;
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('IT-373.16: waits across the maximum timer range for boundaries months away', async () => {
    const scheduler = new MaintenanceWindowScheduler();
    const paused: string[] = [];
    const target = T0 + 30 * DAY;
    const pending = scheduler.requestPause(
      pauseRequest({
        pauseAt: target,
        resumeAt: target + HOUR,
        onPaused: async (r) => {
          paused.push(r);
        },
      }),
    );

    await Promise.resolve();
    // The first armed timer ends at the maximum timer range, not at the
    // boundary itself: an unsplit timer would jump straight to the target.
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now()).toBe(T0 + MAX_TIMER_DELAY);
    expect(paused).toEqual([]);
    expect(scheduler.getPauseInterval('inst-1')?.state).toBe('scheduled');

    const remaining = 30 * DAY - MAX_TIMER_DELAY;
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(paused).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(paused).toEqual(['orders', 'ledger']);
    expect(scheduler.getPauseInterval('inst-1')?.pausedAt).toBe(target);
  });
});
