/**
 * C-21 / C-22 at the port: the drills are offered only by a host that can name a
 * log position, and their reports come from the host's own write and checkpoint
 * paths.
 *
 * The drills themselves are exercised in `WriteDrills.test.ts`; what is tested here
 * is the wiring — that a supplied seam is measured with the endpoint's defaults,
 * that the checkpoints counted are the ones this node's own `trySnapshot()` made,
 * and that a host with no seam produces a capability gap rather than a report full
 * of zeroes.
 *
 * Acceptance criteria:
 *   AC-C21a: with a write seam, `verifyBurst` runs the endpoint's default drill
 *   AC-C21b: the caller's `operations` and `concurrency` reach the drill
 *   AC-C22a: `verifyPersistence` counts the boundaries this node's checkpoint made
 *   AC-C22b: a checkpoint that wrote nothing is reported as not completed
 *   AC-C21c: with no seam both members are absent, which the surface reports as a
 *            capability gap
 */

import { describe, expect, it } from 'vitest';

import { clusterControlPort } from '../ClusterControlPort.js';
import type { DrillPayload, DrillWrite } from '../WriteDrills.js';

/** A write seam that answers consecutive indices and records what it was asked. */
function indexSeam(): DrillWrite & { readonly seen: DrillPayload[] } {
  const seen: DrillPayload[] = [];
  let index = 0;
  return {
    seen,
    commit: async (payload: DrillPayload) => {
      seen.push(payload);
      index += 1;
      return index;
    },
  };
}

/**
 * A group whose snapshot boundary moves only when the case says it does.
 *
 * `behind` makes the first progress read report a commit index the apply side has
 * not reached, which is what a node looks like between an acknowledgement and the
 * apply that covers it.
 */
function snapshotGroup(fires: boolean, behind = 0) {
  let applied = 0;
  let boundary: number | null = null;
  let lagging = behind;
  /**
   * Whether the apply side was still behind when the boundary was asked for.
   *
   * The settle loop exists so a checkpoint covers what has been *applied*; a loop
   * that returned immediately, or never ran, would take the boundary anyway and
   * look identical from the report. Recording the state at the moment of the
   * request is what makes the wait observable.
   */
  let behindAtSnapshot = false;
  return {
    get behindAtSnapshot() {
      return behindAtSnapshot;
    },
    readSnapshotMeta: () =>
      boundary === null ? null : { lastIncludedIndex: boundary, lastIncludedTerm: 1, lastIncludedChecksum: '' },
    trySnapshot: async () => {
      behindAtSnapshot = lagging > 0;
      applied += 10;
      if (fires) boundary = applied;
    },
    getProgress: async () => {
      const lag = lagging > 0 ? 5 : 0;
      if (lagging > 0) lagging -= 1;
      return { commit: applied + lag, applied, lastLog: applied + lag };
    },
    getTerm: async () => 1,
    // The checkpoint path never asks for membership, but the port resolves names
    // through it and a double that throws on the wrong question is worth nothing.
    getRaftAdapter: () => ({
      getMembership: async () => ({ voters: [1], learners: [] }),
      getNodeId: () => 1,
    }),
  };
}

function managerOf(group: ReturnType<typeof snapshotGroup>) {
  return {
    getLocalShardIds: () => [1],
    getGroup: (shardId: number) => (shardId === 1 ? group : undefined),
    getPeerDataPorts: () => new Map(),
    getLocalDataPort: () => 0,
  } as never;
}

describe('C-21 over a supplied write seam', () => {
  it('runs the endpoint default drill when the caller names no options', async () => {
    const write = indexSeam();
    const port = clusterControlPort({ manager: managerOf(snapshotGroup(true)), writes: write });

    const report = await port.verifyBurst!({});

    expect(write.seen).toHaveLength(1_000);
    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(1_000);
    expect(report.maxObservedInFlight).toBe(64);
  });

  it('uses the operations and concurrency the caller asked for', async () => {
    const write = indexSeam();
    const port = clusterControlPort({ manager: managerOf(snapshotGroup(true)), writes: write });

    const report = await port.verifyBurst!({ operations: 8, concurrency: 2 });

    expect(write.seen).toHaveLength(8);
    expect(report.maxObservedInFlight).toBe(2);
    expect(report.distinctIndices).toBe(8);
  });

  it('measures a seam that repeats an index as one position, not as many writes', async () => {
    const write: DrillWrite = { commit: async () => 42 };
    const port = clusterControlPort({ manager: managerOf(snapshotGroup(true)), writes: write });

    const report = await port.verifyBurst!({ operations: 5, concurrency: 1 });

    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(1);
  });
});

describe('C-22 over a supplied write seam', () => {
  it('counts the boundaries this node made, and only those', async () => {
    const write = indexSeam();
    const port = clusterControlPort({ manager: managerOf(snapshotGroup(true)), writes: write });

    const report = await port.verifyPersistence!({ commits: 8, checkpoints: 2 });

    expect(write.seen).toHaveLength(8);
    expect(report.perCommitCompleted).toBe(8);
    expect(report.checkpointCompleted).toBe(2);
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('reports a checkpoint that wrote nothing as not completed', async () => {
    const port = clusterControlPort({ manager: managerOf(snapshotGroup(false)), writes: indexSeam() });

    const report = await port.verifyPersistence!({ commits: 4, checkpoints: 2 });

    expect(report.perCommitCompleted).toBe(4);
    expect(report.checkpointCompleted).toBe(0);
  });

  it('runs the endpoint default drill when the caller names no options', async () => {
    const write = indexSeam();
    // The defaults under test are the drill's (200 commits, 5 boundaries), not the
    // settle budget. That budget is set small here so a settle loop which never
    // exits early costs 50 ms per boundary instead of 5 s: the cases that judge the
    // early exit assert on elapsed time, and this one must not be the case that
    // makes a broken exit look like a timed-out run.
    const port = clusterControlPort({
      manager: managerOf(snapshotGroup(true)),
      writes: write,
      settleTimeoutMs: 50,
    });

    const report = await port.verifyPersistence!({});

    expect(write.seen).toHaveLength(200);
    expect(report.perCommitCompleted).toBe(200);
    expect(report.checkpointCompleted).toBe(5);
  });

  it('stops waiting when the apply side never catches up, and still answers', async () => {
    // A node whose apply loop is stopped keeps `applied` behind `commit` forever. The
    // wait exists so a boundary covers what was applied; it must not become a
    // request that never returns, so it expires and the checkpoint is taken anyway.
    const port = clusterControlPort({
      manager: managerOf(snapshotGroup(true, Number.POSITIVE_INFINITY)),
      writes: indexSeam(),
      settleTimeoutMs: 20,
    });

    const report = await port.verifyPersistence!({ commits: 2, checkpoints: 1 });

    expect(report.perCommitCompleted).toBe(2);
    expect(report.checkpointCompleted).toBe(1);
  });

  it('waits while the apply side is behind, and the boundary is taken after it catches up', async () => {
    const group = snapshotGroup(true, 3);
    const port = clusterControlPort({ manager: managerOf(group), writes: indexSeam(), settleTimeoutMs: 5_000 });

    await port.verifyPersistence!({ commits: 1, checkpoints: 1 });

    // Read by the group itself at the moment `trySnapshot()` was called: a settle
    // that returned at once would have asked while `applied < commit`, which is the
    // state the wait is for.
    expect(group.behindAtSnapshot).toBe(false);
  });

  it('does not spend the settle budget when nothing is behind', async () => {
    // `settleTimeoutMs` is a ceiling, not a pause. A loop whose exit condition was
    // wrong — `applied <= commit`, or an unconditional retry — would still produce
    // the same report and burn the whole budget doing it.
    const port = clusterControlPort({
      manager: managerOf(snapshotGroup(true)),
      writes: indexSeam(),
      settleTimeoutMs: 5_000,
    });

    const startedAt = Date.now();
    await port.verifyPersistence!({ commits: 1, checkpoints: 1 });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it('waits for the apply side before asking for a boundary', async () => {
    // A boundary covers what has been applied. A node that acknowledges a commit
    // before its apply loop has seen it would otherwise report every checkpoint as
    // having written nothing — a working host described as a broken one.
    const write = indexSeam();
    const port = clusterControlPort({ manager: managerOf(snapshotGroup(true, 1)), writes: write });

    const report = await port.verifyPersistence!({ commits: 4, checkpoints: 2 });

    expect(report.perCommitCompleted).toBe(4);
    expect(report.checkpointCompleted).toBe(2);
  });
});

describe('a host with no write seam', () => {
  it('offers neither drill, so the surface reports a capability gap', () => {
    const port = clusterControlPort({ manager: managerOf(snapshotGroup(true)) });

    expect(port.verifyBurst).toBeUndefined();
    expect(port.verifyPersistence).toBeUndefined();
  });
});
