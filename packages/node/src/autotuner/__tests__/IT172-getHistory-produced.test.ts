/**
 * IT-172 — getHistory() must record every recommendation PRODUCED, not only
 * the ones applied.
 *
 * Contract (node/docs/autotuner/api/tuning.md:31,
 * node/docs/autotuner/README.md:50): "Every recommendation produced so far".
 * The implementation recorded recommendations only in apply(), so a
 * recommendation that analyze() produced but the worker skipped (cooldown,
 * confidence, or the per-cycle cap) was invisible — the audit trail could not
 * answer "why was this suggestion never adopted?".
 *
 * Under the agreed semantic every produced recommendation is recorded with an
 * `applied` flag, and getAppliedHistory() keeps the "applied only" view.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryAutoTuner } from '../impl/InMemoryAutoTuner';
import type { AutoScalerMetrics } from '../interfaces/types';

// All three thresholds fire: cpu>0.7, latency>100, qps>5000.
const busy: AutoScalerMetrics = {
  cpu: 0.9,
  latency: 200,
  qps: 10000,
};

describe('IT-172: getHistory records produced recommendations', () => {
  it('analyze() alone records all produced recommendations with applied=false', async () => {
    const tuner = new InMemoryAutoTuner();
    const produced = await tuner.analyze(busy);
    expect(produced.length).toBe(3);

    const history = tuner.getHistory();
    expect(history.length).toBe(3);
    expect(history.every((r) => r.applied === false)).toBe(true);
  });

  it('apply() marks a produced recommendation as applied, not added twice', async () => {
    const tuner = new InMemoryAutoTuner();
    const produced = await tuner.analyze(busy);
    const target = produced[0]!;

    await tuner.apply(target);

    expect(tuner.getHistory().length).toBe(3); // still three, no duplicate
    expect(tuner.getHistory().find((r) => r.parameter === target.parameter)!.applied).toBe(true);
    expect(tuner.getAppliedHistory().length).toBe(1);
  });

  it('getAppliedHistory() filters to applied-only', async () => {
    const tuner = new InMemoryAutoTuner();
    const produced = await tuner.analyze(busy);
    await tuner.apply(produced[0]!);
    await tuner.apply(produced[1]!);

    expect(tuner.getHistory().length).toBe(3);
    expect(tuner.getAppliedHistory().length).toBe(2);
    expect(tuner.getAppliedHistory().every((r) => r.applied === true)).toBe(true);
  });
});
