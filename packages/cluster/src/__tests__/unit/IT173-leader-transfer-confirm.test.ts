/**
 * IT-173 — LeaderTransferHandler must confirm the target is caught up.
 *
 * Contract (LeaderTransferHandler.ts:8): "1. Leader confirms target is
 * up-to-date (matchIndex ≈ commitIndex)" — listed BEFORE sending TimeoutNow.
 * The implementation went straight to the no-op entry and transferLeadership,
 * so a transfer to a lagging target could start an election it was not
 * eligible to win, causing an availability wobble.
 *
 * The agreed semantic adds an optional progress port. When the caller can
 * report target progress, a transfer to a target behind the leader's commit
 * index is refused before any side effect. Callers that omit the port keep the
 * historical best-effort behaviour (backward compatible).
 */

import { describe, it, expect, vi } from 'vitest';
import { LeaderTransferHandler } from '../../consensus/extensions/LeaderTransferHandler';

function setup(overrides: Record<string, unknown> = {}) {
  const handler = new LeaderTransferHandler({
    enabled: true,
    timeoutMs: 5000,
    pollIntervalMs: 50,
    maxPollAttempts: 10,
    appendNoopEntry: true,
    ...overrides,
  } as any);
  const raftNode: any = {
    transferLeadership: vi.fn().mockResolvedValue(undefined),
    stepDown: vi.fn().mockResolvedValue(undefined),
    step: vi.fn(),
    id: '1',
  };
  const proposeFn = vi.fn().mockResolvedValue({ index: '5', term: '2' });
  const getLeaderFn = vi.fn().mockResolvedValue(1);
  const isLeaderFn = vi.fn().mockResolvedValue(true);
  return { handler, raftNode, proposeFn, getLeaderFn, isLeaderFn };
}

describe('IT-173: leader transfer confirms target progress', () => {
  it('refuses a lagging target before sending TimeoutNow', async () => {
    const getTargetProgress = vi.fn().mockResolvedValue({ matchIndex: 5, commitIndex: 100 }); // far behind
    const { handler, raftNode, proposeFn, getLeaderFn, isLeaderFn } = setup({ getTargetProgress });

    const result = await handler.transfer(raftNode, 1, '2', proposeFn, getLeaderFn, isLeaderFn);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/up.to.date|lagging|not caught up|behind/i);
    expect(raftNode.transferLeadership).not.toHaveBeenCalled();
    expect(proposeFn).not.toHaveBeenCalled();
  });

  it('refuses when target progress is unknown (fail-closed)', async () => {
    const getTargetProgress = vi.fn().mockResolvedValue(null);
    const { handler, raftNode, proposeFn, getLeaderFn, isLeaderFn } = setup({ getTargetProgress });

    const result = await handler.transfer(raftNode, 1, '2', proposeFn, getLeaderFn, isLeaderFn);

    expect(result.success).toBe(false);
    expect(raftNode.transferLeadership).not.toHaveBeenCalled();
  });

  it('proceeds when the target is caught up', async () => {
    const getTargetProgress = vi.fn().mockResolvedValue({ matchIndex: 100, commitIndex: 100 });
    let polls = 0;
    const { handler, raftNode, proposeFn, getLeaderFn, isLeaderFn } = setup({ getTargetProgress });
    (getLeaderFn as any).mockImplementation(async () => (++polls <= 2 ? 1 : 2));

    const result = await handler.transfer(raftNode, 1, '2', proposeFn, getLeaderFn, isLeaderFn);

    expect(result.success).toBe(true);
    expect(raftNode.transferLeadership).toHaveBeenCalled();
  });

  it('omitting the port keeps the best-effort behaviour', async () => {
    let polls = 0;
    const { handler, raftNode, proposeFn, getLeaderFn, isLeaderFn } = setup();
    (getLeaderFn as any).mockImplementation(async () => (++polls <= 2 ? 1 : 2));

    const result = await handler.transfer(raftNode, 1, '2', proposeFn, getLeaderFn, isLeaderFn);

    expect(result.success).toBe(true);
    expect(raftNode.transferLeadership).toHaveBeenCalled();
  });
});
