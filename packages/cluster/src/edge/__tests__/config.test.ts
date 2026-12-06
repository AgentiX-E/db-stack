/**
 * The one cross-setting rule: the face's admission window and the commit
 * pipeline are the same number.
 *
 * The second case in this file is the important one. It reads the ceiling from
 * `RaftAdapter` and compares it with the edge default, so the two cannot drift
 * apart silently — a change to one that forgets the other fails here.
 */

import { describe, expect, it } from 'vitest';
import { RaftAdapter } from '../../consensus/core/RaftAdapter';
import { SUBMIT_PIPELINE_MAX } from '../../limits';
import { DEFAULT_QUEUE_SETTINGS, resolveEdgeConfig } from '../config';
import { EdgeError } from '../errors';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof EdgeError ? error.code : `NOT_EDGE_ERROR:${String(error)}`;
  }
  return 'NO_THROW';
}

describe('resolveEdgeConfig', () => {
  it('defaults the window to the commit pipeline ceiling', () => {
    const settings = resolveEdgeConfig();
    expect(settings.maxInFlight).toBe(SUBMIT_PIPELINE_MAX);
    expect(settings.maxQueueDepth).toBe(4096);
    expect(settings.overflowPolicy).toBe('reject');
  });

  it('states the same ceiling as the Raft adapter, not a copy of it', () => {
    expect(RaftAdapter.submitPipelineMax).toBe(SUBMIT_PIPELINE_MAX);
    expect(DEFAULT_QUEUE_SETTINGS.maxInFlight).toBe(RaftAdapter.submitPipelineMax);
  });

  it('accepts an explicitly matching pair', () => {
    const settings = resolveEdgeConfig({ queue: { maxInFlight: 32 }, cluster: { submitPipelineMax: 32 } });
    expect(settings.maxInFlight).toBe(32);
  });

  it('refuses a window that disagrees with the pipeline', () => {
    expect(codeOf(() => resolveEdgeConfig({ queue: { maxInFlight: 64 } }))).toBe('E_CONFIG_INCONSISTENT');
    expect(codeOf(() => resolveEdgeConfig({ queue: { maxInFlight: 8 } }))).toBe('E_CONFIG_INCONSISTENT');
  });

  it('refuses a non-positive or non-integer window', () => {
    expect(codeOf(() => resolveEdgeConfig({ queue: { maxInFlight: 0 } }))).toBe('E_CONFIG_INCONSISTENT');
    expect(codeOf(() => resolveEdgeConfig({ queue: { maxInFlight: 1.5 } }))).toBe('E_CONFIG_INCONSISTENT');
    expect(codeOf(() => resolveEdgeConfig({ cluster: { submitPipelineMax: 0 } }))).toBe('E_CONFIG_INCONSISTENT');
  });

  it('refuses a negative queue depth but allows zero', () => {
    expect(codeOf(() => resolveEdgeConfig({ queue: { maxQueueDepth: -1 } }))).toBe('E_CONFIG_INCONSISTENT');
    expect(codeOf(() => resolveEdgeConfig({ queue: { maxQueueDepth: 1.5 } }))).toBe('E_CONFIG_INCONSISTENT');
    expect(resolveEdgeConfig({ queue: { maxQueueDepth: 0 } }).maxQueueDepth).toBe(0);
  });

  it('refuses an unknown overflow policy', () => {
    expect(codeOf(() => resolveEdgeConfig({ queue: { overflowPolicy: 'drop' as unknown as 'reject' } }))).toBe(
      'E_CONFIG_INCONSISTENT',
    );
  });

  it('names the two settings in the refusal so an operator can fix it', () => {
    try {
      resolveEdgeConfig({ queue: { maxInFlight: 4 }, cluster: { submitPipelineMax: 16 } });
    } catch (error) {
      expect((error as EdgeError).message).toContain('queue.maxInFlight (4)');
      expect((error as EdgeError).message).toContain('cluster.submitPipelineMax (16)');
    }
  });
});
