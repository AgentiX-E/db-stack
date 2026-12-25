/**
 * IT-396 — rollout confirmation ledger.
 *
 * The coordinator decides when a rollout has been confirmed by enough nodes to
 * be promoted. These cases pin the two policies, the moment a refusal makes the
 * target impossible, and that a promoted or failed ledger refuses further
 * reports instead of rewriting history.
 */

import { describe, expect, it } from 'vitest';

import {
  ExtensionRolloutCoordinator,
  ExtensionRolloutError,
  type ExtensionRolloutErrorCode,
  type ExtensionRolloutVerdict,
} from '../ExtensionRolloutCoordinator.js';

function codeOf(error: unknown): ExtensionRolloutErrorCode {
  expect(error).toBeInstanceOf(ExtensionRolloutError);
  expect((error as Error).name).toBe('ExtensionRolloutError');
  return (error as ExtensionRolloutError).code;
}

function refusal(run: () => unknown): ExtensionRolloutError {
  try {
    run();
  } catch (error) {
    codeOf(error);
    return error as ExtensionRolloutError;
  }
  throw new Error('expected a refusal');
}

describe('ExtensionRolloutCoordinator', () => {
  it('opens a collecting rollout with every target node missing', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    const verdict = coordinator.open({ slotId: 'billing', version: '2.0.0', nodes: ['n1', 'n2'] });
    expect(verdict).toEqual({
      slotId: 'billing',
      version: '2.0.0',
      policy: 'all',
      phase: 'collecting',
      nodes: ['n1', 'n2'],
      confirmed: [],
      failed: [],
      missing: ['n1', 'n2'],
      ready: false,
    });
    expect(coordinator.verdict('billing', '2.0.0')).toEqual(verdict);
    expect('reason' in verdict).toBe(false);
    expect(coordinator.verdict('billing', '9.9.9')).toBeNull();
    expect(coordinator.list()).toEqual([verdict]);
  });

  it('refuses an empty target, a repeated node and a second open for the same version', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    const empty = refusal(() => coordinator.open({ slotId: 's', version: '1', nodes: [] }));
    expect(empty.code).toBe('E_ROLLOUT_INVALID_TARGET');
    expect(empty.message).toBe('a rollout target needs at least one node');
    const twice = refusal(() => coordinator.open({ slotId: 's', version: '1', nodes: ['n1', 'n1'] }));
    expect(twice.code).toBe('E_ROLLOUT_INVALID_TARGET');
    expect(twice.message).toBe('a rollout target lists a node twice');
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1'] });
    const duplicate = refusal(() => coordinator.open({ slotId: 's', version: '1', nodes: ['n2'] }));
    expect(duplicate.code).toBe('E_ROLLOUT_DUPLICATE');
    expect(duplicate.message).toBe('a rollout for "s@1" is already open');
  });

  it('reports unknown targets and nodes, and closes reports once promoted', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    const unknown = refusal(() => coordinator.report('s', '1', 'n1', true));
    expect(unknown.code).toBe('E_ROLLOUT_UNKNOWN');
    expect(unknown.message).toBe('no rollout confirmation is open for "s@1"');
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1', 'n2'] });
    const stranger = refusal(() => coordinator.report('s', '1', 'n9', true));
    expect(stranger.code).toBe('E_ROLLOUT_NODE_UNKNOWN');
    expect(stranger.message).toBe('node "n9" is not a target of "s@1"');
    coordinator.report('s', '1', 'n1', true);
    coordinator.report('s', '1', 'n2', true);
    expect(coordinator.promote('s', '1').phase).toBe('promoted');
    expect(coordinator.promote('s', '1').phase).toBe('promoted');
    const closed = refusal(() => coordinator.report('s', '1', 'n1', true));
    expect(closed.code).toBe('E_ROLLOUT_CLOSED');
    expect(closed.message).toBe('the rollout for "s@1" is already promoted');
  });

  it('requires every node under the all policy and records reasons on failures', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1', 'n2', 'n3'] });

    const one = coordinator.report('s', '1', 'n1', true);
    expect(one.phase).toBe('collecting');
    expect(one.confirmed).toEqual(['n1']);
    expect(one.ready).toBe(false);

    // `all` needs every target, so one refusal makes the target impossible.
    const refused = coordinator.report('s', '1', 'n2', false, 'module failed to load');
    expect(refused.failed).toEqual([{ nodeId: 'n2', reason: 'module failed to load' }]);
    expect(refused.missing).toEqual(['n3']);
    expect(refused.phase).toBe('failed');
    expect(refused.ready).toBe(false);
    const refusedAfter = refusal(() => coordinator.report('s', '1', 'n3', true));
    expect(refusedAfter.code).toBe('E_ROLLOUT_CLOSED');
    expect(refusedAfter.message).toBe('the rollout for "s@1" is already failed');
    const early = refusal(() => coordinator.promote('s', '1'));
    expect(early.code).toBe('E_ROLLOUT_NOT_READY');
    expect(early.message).toBe('the rollout for "s@1" is failed, not ready to promote');
  });

  it('marks a quorum target failed as soon as a refusal makes the majority unreachable', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1', 'n2', 'n3', 'n4'], policy: 'quorum' });
    const first = coordinator.report('s', '1', 'n1', false, 'bad build');
    expect(first.phase).toBe('collecting');
    expect(first.failed).toEqual([{ nodeId: 'n1', reason: 'bad build' }]);
    const second = coordinator.report('s', '1', 'n2', false, 'bad build');
    expect(second.phase).toBe('failed');
    expect(second.ready).toBe(false);
  });

  it('needs a strict majority under the quorum policy', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1', 'n2', 'n3'], policy: 'quorum' });
    expect(coordinator.report('s', '1', 'n1', true).phase).toBe('collecting');
    const ready = coordinator.report('s', '1', 'n2', true);
    expect(ready.phase).toBe('ready');
    expect(ready.ready).toBe(true);
    expect(ready.confirmed).toEqual(['n1', 'n2']);
    expect(ready.missing).toEqual(['n3']);
    const promoted = coordinator.promote('s', '1');
    expect(promoted.phase).toBe('promoted');
    expect(promoted.ready).toBe(true);
  });

  it('refuses to fail a promoted rollout and carries the reason on a failed one', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1'] });
    coordinator.report('s', '1', 'n1', true);
    coordinator.promote('s', '1');
    const late = refusal(() => coordinator.fail('s', '1', 'too late'));
    expect(late.code).toBe('E_ROLLOUT_CLOSED');
    expect(late.message).toBe('the rollout for "s@1" is already promoted');

    coordinator.open({ slotId: 's', version: '2', nodes: ['n1'] });
    const failed = coordinator.fail('s', '2', 'operator cancelled');
    expect(failed.phase).toBe('failed');
    expect(failed.reason).toBe('operator cancelled');
    expect(failed.ready).toBe(false);
    expect(coordinator.list().map((entry: ExtensionRolloutVerdict) => entry.version)).toEqual(['1', '2']);
  });

  it('closes and forgets a rollout', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1'] });
    coordinator.close('s', '1');
    expect(coordinator.verdict('s', '1')).toBeNull();
    expect(coordinator.list()).toEqual([]);
    coordinator.close('s', 'missing');
  });

  it('records a failed node without a reason when none is given', () => {
    const coordinator = new ExtensionRolloutCoordinator();
    coordinator.open({ slotId: 's', version: '1', nodes: ['n1'] });
    const verdict = coordinator.report('s', '1', 'n1', false);
    expect(verdict.phase).toBe('failed');
    expect(verdict.failed).toEqual([{ nodeId: 'n1' }]);
    expect('reason' in verdict.failed[0]!).toBe(false);
  });
});
