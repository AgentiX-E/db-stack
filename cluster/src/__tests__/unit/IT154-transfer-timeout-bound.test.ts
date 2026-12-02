/**
 * IT-154 — a leadership transfer is bounded by timeoutMs, not by poll count.
 *
 * api-reference.md promises the wait for a new leader is "bounded by timeoutMs
 * so a target that cannot win does not freeze the group". The transfer config
 * even documents timeoutMs as "Max time to wait for transfer to complete".
 * waitForNewLeader ignored it and polled strictly maxPollAttempts ×
 * pollIntervalMs, so a short timeout still waited the full poll budget and a
 * long timeout gave up early — the group froze (or abandoned) against its own
 * contract. The wall-clock bound must win regardless of the poll budget.
 */
import { describe, it, expect, vi } from 'vitest';
import { LeaderTransferHandler } from '../../consensus/extensions/LeaderTransferHandler';

describe('IT-154 — transfer wait is bounded by timeoutMs', () => {
  it('stops waiting at timeoutMs even when the poll budget is much larger', async () => {
    const handler = new LeaderTransferHandler({
      enabled: true,
      timeoutMs: 120,
      pollIntervalMs: 10,
      maxPollAttempts: 1000,
      appendNoopEntry: true,
    });
    const raftNode = {
      transferLeadership: vi.fn().mockResolvedValue(undefined),
      step: vi.fn(),
      id: '1',
    };
    const proposeFn = vi.fn().mockResolvedValue({ index: '5', term: '2' });
    const getLeaderFn = vi.fn().mockResolvedValue(1); // leader never changes
    const isLeaderFn = vi.fn().mockResolvedValue(true);

    const started = Date.now();
    const result = await handler.transfer(raftNode, 1, '2', proposeFn, getLeaderFn, isLeaderFn);
    const elapsed = Date.now() - started;

    expect(result.success).toBe(false);
    expect(result.error).toContain('Timed out');
    // A 1000-poll budget at 10 ms would take ~10 s; the 120 ms timeout must cut it.
    expect(elapsed).toBeLessThan(2000);
  });

  it('lets the wall-clock bound fire earlier than the poll budget', async () => {
    const handler = new LeaderTransferHandler({
      enabled: true,
      timeoutMs: 100,
      pollIntervalMs: 5,
      maxPollAttempts: 1000,
      appendNoopEntry: true,
    });
    const raftNode = { transferLeadership: vi.fn().mockResolvedValue(undefined), step: vi.fn(), id: '1' };
    const getLeaderFn = vi.fn().mockResolvedValue(1);

    const started = Date.now();
    const result = await handler.transfer(
      raftNode,
      1,
      '2',
      vi.fn().mockResolvedValue({ index: '5', term: '2' }),
      getLeaderFn,
      vi.fn().mockResolvedValue(true),
    );

    expect(result.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
