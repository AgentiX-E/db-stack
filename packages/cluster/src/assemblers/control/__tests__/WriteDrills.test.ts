/**
 * C-21 / C-22: what a write path does under load, measured at the seam.
 *
 * The two drills are pure orchestration over one injected callback: a commit that
 * answers the log index it was acknowledged at. Nothing here knows what a Raft is,
 * which is what makes the same drills usable by any engine that can name a log
 * position.
 *
 * Acceptance criteria:
 *   AC-C21a: every operation is started exactly once, and its payload names it
 *   AC-C21b: the peak in-flight count is measured at the seam, never restated from
 *            the requested concurrency, and never exceeds it
 *   AC-C21c: a rejected commit counts as failed and contributes no index
 *   AC-C21d: two acknowledgements naming one index are counted once — the report
 *            makes a shared log position visible instead of adding it up
 *   AC-C21e: a commit that never settles fails at the deadline and the drill returns
 *   AC-C21f: more concurrency than operations starts no operation twice
 *   AC-C22a: commits are serial, because a per-commit cost measured in parallel is
 *            not a per-commit cost
 *   AC-C22b: checkpoints are spread across the commit stream, so each one has
 *            something new to cover
 *   AC-C22c: a checkpoint that wrote nothing is not a completed checkpoint
 *   AC-C22d: a failing checkpoint does not stop the commits that follow it
 *   AC-C22e: a timed-out commit is not counted, and the stream continues
 *   AC-C22f: `elapsedMs` is the injected clock's reading, start to end
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_DRILL_COMMIT_TIMEOUT_MS,
  runBurstDrill,
  runPersistenceDrill,
  type DrillPayload,
} from '../WriteDrills.js';

/** One turn of the event loop, long enough for a pool to start its next worker. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A commit seam that resolves with the next index, recording what it was asked. */
function recordingWrite() {
  const payloads: DrillPayload[] = [];
  let index = 100;
  return {
    payloads,
    write: {
      commit: async (payload: DrillPayload) => {
        payloads.push(payload);
        index += 1;
        return index;
      },
    },
  };
}

describe('runBurstDrill (C-21)', () => {
  it('starts every operation once and names each in its payload', async () => {
    const seam = recordingWrite();
    const report = await runBurstDrill({ operations: 25, concurrency: 4, write: seam.write });

    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(25);
    expect(seam.payloads).toHaveLength(25);
    expect(new Set(seam.payloads.map((payload) => payload.ordinal)).size).toBe(25);
    expect(seam.payloads[0]).toEqual({ drill: 'burst', ordinal: 0 });
    expect(seam.payloads[24]).toEqual({ drill: 'burst', ordinal: 24 });
  });

  it('reports the peak it observed, which is the limit and not the request', async () => {
    const release: Array<() => void> = [];
    let inFlight = 0;
    let peak = 0;
    let issued = 0;
    const write = {
      commit: (_payload: DrillPayload) => {
        inFlight += 1;
        issued += 1;
        peak = Math.max(peak, inFlight);
        const index = 1_000 + issued;
        return new Promise<number>((resolve) => {
          release.push(() => {
            inFlight -= 1;
            resolve(index);
          });
        });
      },
    };

    let settled = false;
    const completing = runBurstDrill({ operations: 10, concurrency: 3, write }).then((report) => {
      settled = true;
      return report;
    });
    await tick();
    expect(peak).toBe(3);
    expect(release).toHaveLength(3);

    // Drain three at a time, which is what the pool admits.
    while (!settled) {
      for (const resolve of release.splice(0)) resolve();
      await tick();
    }
    const report = await completing;

    expect(report.maxObservedInFlight).toBe(3);
    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(10);
  });

  it('counts a rejected commit as failed and gives it no index', async () => {
    let ticket = 0;
    const write = {
      commit: async () => {
        ticket += 1;
        if (ticket % 2 === 0) throw new Error('no quorum');
        return ticket;
      },
    };

    const report = await runBurstDrill({ operations: 6, concurrency: 2, write });

    expect(report.failed).toBe(3);
    expect(report.distinctIndices).toBe(3);
  });

  it('counts one index once when two acknowledgements name it', async () => {
    // The shape the AC-C11 detector looks for: two writes told they committed at
    // the same position. `distinctIndices < operations - failed` is the finding.
    const write = { commit: async () => 7 };

    const report = await runBurstDrill({ operations: 5, concurrency: 1, write });

    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(1);
  });

  it('fails a commit that never settles, at the deadline, and still returns', async () => {
    const write = { commit: () => new Promise<number>(() => {}) };

    const report = await runBurstDrill({ operations: 2, concurrency: 2, write, timeoutMs: 20 });

    expect(report.failed).toBe(2);
    expect(report.distinctIndices).toBe(0);
    expect(report.maxObservedInFlight).toBe(2);
  }, 10_000);

  it('starts no operation twice when the limit exceeds the work', async () => {
    const seam = recordingWrite();
    const report = await runBurstDrill({ operations: 2, concurrency: 64, write: seam.write });

    expect(seam.payloads).toHaveLength(2);
    expect(report.distinctIndices).toBe(2);
    expect(report.maxObservedInFlight).toBeLessThanOrEqual(2);
  });

  it('runs nothing, and says so, when asked for nothing', async () => {
    const seam = recordingWrite();
    const report = await runBurstDrill({ operations: 0, concurrency: 4, write: seam.write });

    expect(seam.payloads).toHaveLength(0);
    expect(report).toEqual({ failed: 0, maxObservedInFlight: 0, distinctIndices: 0 });
  });

  it('has a deadline long enough to be a deadline and short enough to return', () => {
    expect(DEFAULT_DRILL_COMMIT_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
    expect(DEFAULT_DRILL_COMMIT_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });
});

describe('runPersistenceDrill (C-22)', () => {
  it('commits one at a time, so the cost it reports is per commit', async () => {
    let inFlight = 0;
    let peak = 0;
    const write = {
      commit: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return 1;
      },
    };
    let taken = 0;
    const checkpoint = async () => {
      taken += 1;
      return { taken: true };
    };

    const report = await runPersistenceDrill({ commits: 12, checkpoints: 3, write, checkpoint });

    expect(peak).toBe(1);
    expect(report.perCommitCompleted).toBe(12);
    expect(report.checkpointCompleted).toBe(3);
    expect(taken).toBe(3);
  });

  it('spreads the checkpoints across the stream instead of stacking them at the end', async () => {
    let committed = 0;
    const seen: number[] = [];
    const write = {
      commit: async () => {
        committed += 1;
        return committed;
      },
    };
    const checkpoint = async () => {
      seen.push(committed);
      return { taken: true };
    };

    await runPersistenceDrill({ commits: 10, checkpoints: 4, write, checkpoint });

    // Boundaries at 3, 5, 8 and 10 — every one of them after new applies, and the
    // last one covering the whole stream.
    expect(seen).toEqual([3, 5, 8, 10]);
  });

  it('does not count a checkpoint that wrote nothing', async () => {
    const write = { commit: async () => 1 };
    const checkpoint = async () => ({ taken: false });

    const report = await runPersistenceDrill({ commits: 4, checkpoints: 2, write, checkpoint });

    expect(report.perCommitCompleted).toBe(4);
    expect(report.checkpointCompleted).toBe(0);
  });

  it('keeps committing after a checkpoint fails', async () => {
    let calls = 0;
    const write = { commit: async () => 1 };
    const checkpoint = async () => {
      calls += 1;
      throw new Error('not the leader');
    };

    const report = await runPersistenceDrill({ commits: 6, checkpoints: 2, write, checkpoint });

    expect(calls).toBe(2);
    expect(report.perCommitCompleted).toBe(6);
    expect(report.checkpointCompleted).toBe(0);
  });

  it('keeps the stream alive when one commit times out', async () => {
    let ticket = 0;
    const write = {
      commit: async () => {
        ticket += 1;
        if (ticket === 2) return new Promise<number>(() => {});
        return ticket;
      },
    };
    const checkpoint = async () => ({ taken: true });

    const report = await runPersistenceDrill({
      commits: 5,
      checkpoints: 1,
      write,
      checkpoint,
      timeoutMs: 20,
    });

    expect(report.perCommitCompleted).toBe(4);
  }, 10_000);

  it('measures elapsed time with the clock it was given', async () => {
    let now = 1_000;
    const write = {
      commit: async () => {
        now += 10;
        return 1;
      },
    };
    const checkpoint = async () => {
      now += 100;
      return { taken: true };
    };

    const report = await runPersistenceDrill({
      commits: 3,
      checkpoints: 1,
      write,
      checkpoint,
      now: () => now,
    });

    expect(report.elapsedMs).toBe(130);
  });

  it('does not count a checkpoint that answered nothing', async () => {
    const write = { commit: async () => 1 };
    const checkpoint = async () => null;

    const report = await runPersistenceDrill({ commits: 4, checkpoints: 2, write, checkpoint });

    expect(report.perCommitCompleted).toBe(4);
    expect(report.checkpointCompleted).toBe(0);
  });

  it('does not count a checkpoint that never settles, and keeps committing', async () => {
    const write = { commit: async () => 1 };
    const checkpoint = () => new Promise<{ taken: boolean }>(() => {});

    const report = await runPersistenceDrill({ commits: 4, checkpoints: 1, write, checkpoint, timeoutMs: 20 });

    expect(report.perCommitCompleted).toBe(4);
    expect(report.checkpointCompleted).toBe(0);
  }, 10_000);

  it('commits and takes no boundary when asked for none', async () => {
    const write = { commit: async () => 1 };
    const checkpoint = async () => ({ taken: true });

    const report = await runPersistenceDrill({ commits: 3, checkpoints: 0, write, checkpoint });

    expect(report.perCommitCompleted).toBe(3);
    expect(report.checkpointCompleted).toBe(0);
  });
});
