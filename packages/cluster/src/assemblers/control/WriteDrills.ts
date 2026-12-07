/**
 * C-21 and C-22: what this node's write path does under load.
 *
 * Both drills are pure orchestration over one injected callback — a commit that
 * answers the log index its write was acknowledged at. Nothing here knows what a
 * Raft is, which is the point: the same drills measure any engine that can name a
 * log position, and the cluster adapter is only the first wiring.
 *
 * Three decisions are worth stating, because each is a place the report could have
 * been more agreeable and less true:
 *
 *   1. **The peak is observed, never restated.** `maxObservedInFlight` is counted at
 *      the seam as commits start and settle. It is bounded by the requested
 *      concurrency, so it cannot exceed it, but it is a measurement: a host whose
 *      seam serialises internally still sees the overlap this layer produced, and a
 *      caller can tell the two apart only because the number is measured.
 *   2. **Distinct indices are a set, not a count.** `distinctIndices` counts the log
 *      positions the acknowledgements named, once each. Two writes told they
 *      committed at the same index leave `distinctIndices < operations - failed`,
 *      and that inequality is the sharpest statement a three-field report can make
 *      about a shared log position — adding them up would hide it.
 *   3. **A per-commit cost is measured one at a time.** C-22 commits serially.
 *      Parallel commits share one fsync and one round trip, so a total divided by a
 *      count under concurrency would report a durability cost no single caller ever
 *      pays.
 *
 * Both drills enforce their own deadline. A seam that never settles would otherwise
 * hold an HTTP request open for as long as the engine is wedged, and an endpoint
 * that hangs is not a measurement of anything.
 *
 * @module @agentix-e/db-cluster
 */

import type { BurstReport, PersistenceReport } from '@agentix-e/db-node/control';

/**
 * How long one commit may take before the drill counts it as failed.
 *
 * Long enough for a commit behind a loaded pipeline, short enough that a wedged
 * engine still produces a report: C-21's default burst is 1 000 operations at 64 in
 * flight, so a dead path answers in about four minutes rather than never.
 */
export const DEFAULT_DRILL_COMMIT_TIMEOUT_MS = 15_000;

/**
 * The engine's half of both drills: commit one payload, answer its log index.
 *
 * The index is required. A host that cannot say where its write landed does not
 * supply this seam at all, and C-21/C-22 are then a capability gap — an endpoint
 * that reported `distinctIndices: 0` for a healthy cluster would be worse than an
 * absent one.
 *
 * `payload` is a description, not bytes: the host decides what its engine accepts.
 * That is not a stylistic choice. An engine that decodes entries refuses a write
 * whose shape it does not recognise, and raft-core treats a failed apply as fatal —
 * it stops the node rather than apply past the hole — so a drill that decided the
 * wire form itself could stop a production node by writing a payload the engine
 * never learned to read. The drill's contribution is the ordinal; the host's is the
 * shape its own engine wrote every other entry in.
 */
export interface DrillWrite {
  commit(payload: DrillPayload, timeoutMs: number): Promise<number>;
}

/** What one drill operation asks the host to commit. */
export interface DrillPayload {
  /** Which drill produced the write, so a log entry can be traced to it. */
  readonly drill: 'burst' | 'persist';
  /** The operation's ordinal within the drill, starting at zero. */
  readonly ordinal: number;
}

/** What C-21 needs to run. */
export interface BurstDrillOptions {
  readonly operations: number;
  readonly concurrency: number;
  readonly write: DrillWrite;
  readonly timeoutMs?: number;
}

/** What C-22 needs to run. */
export interface PersistenceDrillOptions {
  readonly commits: number;
  readonly checkpoints: number;
  readonly write: DrillWrite;
  /** Take one checkpoint and report whether it wrote a boundary. */
  readonly checkpoint: () => Promise<{ readonly taken: boolean } | null>;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Write `operations` payloads through `concurrency` in-flight slots.
 *
 * Tickets are handed out before the first await, so no operation is started twice
 * and every operation is started exactly once whatever order the commits settle in.
 */
export async function runBurstDrill(options: BurstDrillOptions): Promise<BurstReport> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DRILL_COMMIT_TIMEOUT_MS;
  const indices = new Set<number>();
  let started = 0;
  let inFlight = 0;
  let peak = 0;
  let failed = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const ticket = started;
      if (ticket >= options.operations) return;
      started = ticket + 1;
      inFlight += 1;
      if (inFlight > peak) peak = inFlight;
      try {
        indices.add(await commitWithin(options.write, { drill: 'burst', ordinal: ticket }, timeoutMs));
      } catch {
        failed += 1;
      } finally {
        inFlight -= 1;
      }
    }
  };

  const workers = Math.min(Math.max(1, options.concurrency), options.operations);
  await Promise.all(Array.from({ length: workers }, worker));

  return { failed, maxObservedInFlight: peak, distinctIndices: indices.size };
}

/**
 * Commit `commits` payloads one at a time, taking `checkpoints` boundaries across
 * the stream.
 *
 * A boundary is due after every `commits / checkpoints` commits, so each one covers
 * entries the previous one did not: taken back to back they would mostly find
 * nothing new applied and report `taken: false`, which measures the drill rather
 * than the host. A checkpoint that refuses is not a completed checkpoint, and a
 * commit that does not settle is not a completed commit — neither stops the stream,
 * because the question is how much of it completed.
 */
export async function runPersistenceDrill(options: PersistenceDrillOptions): Promise<PersistenceReport> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DRILL_COMMIT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const start = now();
  let completed = 0;
  let boundaries = 0;
  let due = 0;

  for (let done = 1; done <= options.commits; done += 1) {
    try {
      await commitWithin(options.write, { drill: 'persist', ordinal: done }, timeoutMs);
      completed += 1;
    } catch {
      // A commit that did not settle is not a completed commit; the stream goes on.
    }

    if (
      options.checkpoints > 0 &&
      due < options.checkpoints &&
      done >= Math.ceil(((due + 1) * options.commits) / options.checkpoints)
    ) {
      due += 1;
      try {
        const report = await withinDeadline(options.checkpoint(), timeoutMs, 'the checkpoint');
        if (report?.taken === true) boundaries += 1;
      } catch {
        // A checkpoint that refused or did not settle wrote no boundary, and the
        // commits after it still count: the drill measures what completed.
      }
    }
  }

  return { perCommitCompleted: completed, checkpointCompleted: boundaries, elapsedMs: Math.max(0, now() - start) };
}

/** One commit, with the budget this layer allows a host to spend on it. */
function commitWithin(write: DrillWrite, payload: DrillPayload, timeoutMs: number): Promise<number> {
  return withinDeadline(write.commit(payload, timeoutMs), timeoutMs, 'the commit');
}

/**
 * Await `work`, but not past a deadline this layer owns.
 *
 * The seam is told the same budget so a host can cancel its own work; the race is
 * the backstop for a seam that ignores it, because an endpoint that waits forever
 * on a wedged engine is not a measurement of anything. `Promise.race` keeps its
 * handlers attached to both inputs, so work that settles after the deadline is
 * observed rather than surfacing as an unhandled rejection.
 */
async function withinDeadline<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${timeoutMs} ms`)), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
