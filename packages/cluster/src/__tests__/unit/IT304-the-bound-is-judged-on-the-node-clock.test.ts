/**
 * IT-304 — the bound is judged on the node's clock.
 *
 * Issue #12's measurement, reduced to the seam it came from. `bounded_stale` compares
 * a proof stamped by *this* node's tracker against a required timestamp, and until this
 * iteration the required timestamp was derived from a number the caller put on the
 * frame. Nothing related the two clocks, so the same proof about the same state was
 * too stale for one caller and fresh enough for the next:
 *
 * | asked by | `nowMs` sent | `maxStaleMs` | verdict before | verdict now |
 * | --- | --- | --- | --- | --- |
 * | duration only | — | 500 | `E_CAPABILITY_GAP` | judged on this node's clock |
 * | on the node's clock | nodeNow | 500 | `E_STALE_BOUND_EXCEEDED` | same |
 * | on the node's clock | nodeNow | 5000 | allowed | allowed |
 * | 5 s behind | nodeNow − 5000 | 500 | **allowed** (3 s-old proof, 500 ms bound) | refused |
 * | 5 s ahead | nodeNow + 5000 | 5000 | **refused** (proof is 3 s old) | allowed |
 *
 * The two middle rows are the control: the same proof refused at 500 ms and served at
 * 5 s, so what changed below is the clock and not the node's willingness.
 *
 * These cases drive the real barrier with a real `closedTimestamp` signal built from the
 * same numbers a tracker would produce. The clock is injected rather than waited for,
 * because a case about a five-second skew should not take five seconds to run — and the
 * injected clock is the *node's*, which is the point: the caller's `nowMs` never reaches
 * the subtraction.
 */

import { describe, expect, it } from 'vitest';

import {
  FollowerReadBarrier,
  type FollowerReadRejectReason,
  type FollowerReadRequest,
  type IFollowerReadSignals,
  type FollowerReadVerdict,
} from '../../multiraft/FollowerReadBarrier';

/** The node's instant in every case: a fixed number, so a delta is the whole story. */
const NODE_NOW = 1_000_000;

/** Three seconds of a proof this node can no longer refresh — what a partition leaves. */
const PROOF = NODE_NOW - 3000;

/**
 * A node that holds one proof and a clock that does not move.
 *
 * `closedTimestamp` is the only signal `bounded_stale` consults, and it is the node's
 * own answer: the numbers are the same for every caller in a case, which is what makes
 * a difference between two verdicts attributable to the caller's clock alone.
 */
function node(options: { closedTs?: number } = { closedTs: PROOF }): {
  barrier: FollowerReadBarrier;
  ticks: () => number;
} {
  let ticks = 0;
  const signals: IFollowerReadSignals = {
    closedTimestamp: () => options.closedTs,
  };
  const barrier = new FollowerReadBarrier(signals, {
    now: () => {
      ticks += 1;
      return NODE_NOW;
    },
  });
  return { barrier, ticks: () => ticks };
}

function ask(overrides: Partial<FollowerReadRequest> = {}): FollowerReadRequest {
  return {
    queryId: 'q-1',
    groupId: '0',
    nodeId: '1',
    mode: 'bounded_stale',
    ...overrides,
  };
}

describe('IT-304 — a duration is measured from the node’s clock', () => {
  it('refuses a caller behind the node, for the proof the node can see', async () => {
    // The bug, exactly: the caller's clock is 5 s behind, so its derived bound is
    // `nodeNow − 5500` — an instant the node's 3 s-old proof satisfies while the
    // deployment asked for 500 ms. Before this iteration this read was served.
    const { barrier } = node();
    const verdict: FollowerReadVerdict = await barrier.decide(ask({ nowMs: NODE_NOW - 5000, maxStaleMs: 500 }));

    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe<FollowerReadRejectReason>('E_STALE_BOUND_EXCEEDED');
    // Judged on this node's clock, so the bound is the one the deployment chose.
    expect(verdict.witness?.requiredTs).toBe(NODE_NOW - 500);
    expect(verdict.witness?.closedTs).toBe(PROOF);
  });

  it('serves a caller ahead of the node, for the proof the node can see', async () => {
    // The false refusal in the other direction: 5 s ahead, the caller's derived bound
    // is `nodeNow + 4500`, which no proof can meet.
    const { barrier } = node();
    const verdict = await barrier.decide(ask({ nowMs: NODE_NOW + 5000, maxStaleMs: 5000 }));

    expect(verdict.allowed).toBe(true);
    expect(verdict.witness?.requiredTs).toBe(NODE_NOW - 5000);
    expect(verdict.witness?.closedTs).toBe(PROOF);
  });

  it('gives the same verdict to three callers whose clocks disagree', async () => {
    // One node, one proof, one instant, three claimed clocks: behind, on, ahead.
    // Before IT-304 these produced allowed/refused/refused; the node cannot tell a
    // frame field from a machine that drifts, so it must answer all three alike.
    const { barrier } = node();
    const clocks = [NODE_NOW - 5000, NODE_NOW, NODE_NOW + 5000];
    const verdicts = await Promise.all(clocks.map((nowMs) => barrier.decide(ask({ nowMs, maxStaleMs: 500 }))));

    for (const verdict of verdicts) {
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
      expect(verdict.witness?.requiredTs).toBe(NODE_NOW - 500);
    }
    // The skew is the one thing that does differ, and it is reported rather than acted on.
    expect(verdicts.map((verdict) => verdict.witness?.clockSkewMs)).toEqual([-5000, 0, 5000]);
  });

  it('judges a frame that states a duration and no instant', async () => {
    // This used to be refused before any proof was read — `E_CAPABILITY_GAP` for a
    // request that stated a complete policy. A bound is a duration; only the instant
    // needs a clock, and the node has one.
    const { barrier } = node();
    const verdict = await barrier.decide(ask({ maxStaleMs: 5000 }));

    expect(verdict.allowed).toBe(true);
    expect(verdict.witness?.requiredTs).toBe(NODE_NOW - 5000);
    expect(verdict.witness?.nowMs).toBe(NODE_NOW);
    // No instant was stated, so there is no skew to state.
    expect(verdict.witness?.clockSkewMs).toBeUndefined();
  });

  it('refuses a frame that states neither a duration nor an instant', async () => {
    const { barrier } = node();
    const verdict = await barrier.decide(ask());

    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe('E_CAPABILITY_GAP');
    expect(verdict.detail).toMatch(/minTs or maxStaleMs/);
  });

  it('keeps minTs an explicit instant, and does not derive anything alongside it', async () => {
    // A caller that names an instant means it; that is a different request from a
    // caller that names a duration. `nowMs` is ignored when `minTs` is present, even
    // a `nowMs` that would have produced a different bound.
    const { barrier } = node();
    const verdict = await barrier.decide(ask({ minTs: NODE_NOW - 2000, nowMs: NODE_NOW - 60_000, maxStaleMs: 1 }));

    expect(verdict.allowed).toBe(false);
    expect(verdict.witness?.requiredTs).toBe(NODE_NOW - 2000);
    // The stated clock is still reported: it is a fact about the caller, not an input.
    expect(verdict.witness?.clockSkewMs).toBe(-60_000);
  });

  it('states the clock it judged on, on a refusal as well as on a verdict', async () => {
    const { barrier } = node({ closedTs: NODE_NOW - 9000 });

    const refused = await barrier.decide(ask({ maxStaleMs: 500 }));
    const allowed = await barrier.decide(ask({ maxStaleMs: 10_000 }));

    expect(refused.witness?.nowMs).toBe(NODE_NOW);
    expect(refused.witness?.closedTs).toBe(NODE_NOW - 9000);
    expect(allowed.witness?.nowMs).toBe(NODE_NOW);
    // A refusal that names no numbers is a refusal a caller cannot check.
    expect(refused.detail).toContain(`nodeNow=${NODE_NOW}`);
  });

  it('consults the clock once per bounded_stale decision, and not at all for strong', async () => {
    // The count is the claim: one read of the clock means the bound cannot be derived
    // twice from two different instants, and `strong` compares indexes, so a clock read
    // there would be a number nothing uses.
    const bounded = node();
    await bounded.barrier.decide(ask({ maxStaleMs: 500 }));
    expect(bounded.ticks()).toBe(1);

    const strong = node();
    const verdict = await strong.barrier.decide(ask({ mode: 'strong' }));
    expect(strong.ticks()).toBe(0);
    // No readIndex signal, so the refusal is the capability gap and not a stale read.
    expect(verdict.reason).toBe('E_CAPABILITY_GAP');
  });

  it('defaults its clock to Date.now when the host injects none', async () => {
    // A live host does not pass a clock, so the default is the one that ships. Stated as
    // a window rather than an equality: the assertion is that the bound is derived from
    // *a* real instant at decision time, not from the caller's.
    const before = Date.now();
    const barrier = new FollowerReadBarrier({ closedTimestamp: () => before - 1000 });
    const verdict = await barrier.decide(ask({ nowMs: before - 600_000, maxStaleMs: 5000 }));
    const after = Date.now();

    expect(verdict.allowed).toBe(true);
    expect(verdict.witness?.nowMs).toBeGreaterThanOrEqual(before);
    expect(verdict.witness?.nowMs).toBeLessThanOrEqual(after);
    expect(verdict.witness?.clockSkewMs).toBeLessThan(-500_000);
  });

  it('refuses by name when the node holds no proof, whatever the caller states', async () => {
    const { barrier } = node({});
    const verdict = await barrier.decide(ask({ nowMs: NODE_NOW + 60_000, maxStaleMs: 500 }));

    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe('E_NO_CLOSED_TS');
    // Nothing was compared, so there is no witness claiming otherwise.
    expect(verdict.witness).toBeUndefined();
  });
});
