/**
 * Access-face configuration, and the one cross-setting rule that matters.
 *
 * An access face exists to hold the queue that the commit pipeline cannot hold
 * for itself. That only works if the face's admission window is the same size
 * as the pipeline: smaller and the pipeline idles with work waiting one hop
 * away; larger and the face reports a healthy queue while the core it fronts is
 * saturated. The two numbers are therefore *validated against each other*, at
 * configuration time, instead of being documented as "must match" and left to
 * an operator to notice.
 *
 * `resolveEdgeConfig` is the only way to build the settings a face accepts, so
 * an inconsistent pair cannot reach a running process through the ordinary API.
 */

import { SUBMIT_PIPELINE_MAX } from '../limits';
import { EdgeError } from './errors';

/** What happens to an admission when the queue is already at its depth. */
export type OverflowPolicy = 'reject' | 'shed-oldest';

/** The three numbers that decide how a face admits work. */
export interface EdgeQueueSettings {
  /** Concurrent requests forwarded upstream. Must equal the commit pipeline ceiling. */
  readonly maxInFlight: number;
  /** Requests held while the window is full. Zero means "never queue". */
  readonly maxQueueDepth: number;
  /** Behaviour when a request arrives and the queue is full. */
  readonly overflowPolicy: OverflowPolicy;
}

/** Defaults for a face that has not been told otherwise. */
export const DEFAULT_QUEUE_SETTINGS: EdgeQueueSettings = Object.freeze({
  maxInFlight: SUBMIT_PIPELINE_MAX,
  maxQueueDepth: 4096,
  overflowPolicy: 'reject',
});

/** Caller-supplied configuration, every field optional. */
export interface EdgeConfigInput {
  readonly queue?: {
    readonly maxInFlight?: number;
    readonly maxQueueDepth?: number;
    readonly overflowPolicy?: OverflowPolicy;
  };
  /** The commit pipeline this face fronts. Defaults to the adapter's ceiling. */
  readonly cluster?: { readonly submitPipelineMax?: number };
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new EdgeError('E_CONFIG_INCONSISTENT', `${name} must be a positive integer, got ${String(value)}`);
  }
}

/**
 * Validate a configuration and fill in defaults.
 *
 * Throws `E_CONFIG_INCONSISTENT` — never a generic error — because this is the
 * refusal an operator has to be able to act on, and the code is what the
 * control plane returns for the same condition.
 */
export function resolveEdgeConfig(input: EdgeConfigInput = {}): EdgeQueueSettings {
  const maxInFlight = input.queue?.maxInFlight ?? DEFAULT_QUEUE_SETTINGS.maxInFlight;
  const maxQueueDepth = input.queue?.maxQueueDepth ?? DEFAULT_QUEUE_SETTINGS.maxQueueDepth;
  const overflowPolicy = input.queue?.overflowPolicy ?? DEFAULT_QUEUE_SETTINGS.overflowPolicy;
  const submitPipelineMax = input.cluster?.submitPipelineMax ?? SUBMIT_PIPELINE_MAX;

  assertPositiveInteger(maxInFlight, 'queue.maxInFlight');
  assertPositiveInteger(submitPipelineMax, 'cluster.submitPipelineMax');
  if (!Number.isSafeInteger(maxQueueDepth) || maxQueueDepth < 0) {
    throw new EdgeError(
      'E_CONFIG_INCONSISTENT',
      `queue.maxQueueDepth must be a non-negative integer, got ${String(maxQueueDepth)}`,
    );
  }
  if (overflowPolicy !== 'reject' && overflowPolicy !== 'shed-oldest') {
    throw new EdgeError(
      'E_CONFIG_INCONSISTENT',
      `queue.overflowPolicy must be "reject" or "shed-oldest", got ${String(overflowPolicy)}`,
    );
  }
  if (maxInFlight !== submitPipelineMax) {
    throw new EdgeError(
      'E_CONFIG_INCONSISTENT',
      `queue.maxInFlight (${maxInFlight}) must equal cluster.submitPipelineMax (${submitPipelineMax}): ` +
        'a face that admits a different number of requests than the commit pipeline accepts ' +
        'either starves the pipeline or hides its saturation',
    );
  }
  return { maxInFlight, maxQueueDepth, overflowPolicy };
}
