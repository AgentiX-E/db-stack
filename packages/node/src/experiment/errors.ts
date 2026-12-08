/**
 * The error an experiment runner raises when a request cannot be honoured.
 *
 * Same distinction as `GovernanceError`: naming a suite the node does not
 * register, or a seed that is not an integer, is the caller's mistake and the
 * control plane answers it `400`. A suite that threw is not — it is the host's
 * code failing — and that becomes a *reported run*, not an error, because the
 * answer to "did verification pass" is "no", which is information, not a fault.
 *
 * @module @agentix-e/db-node/experiment
 */
export class ExperimentError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'ExperimentError';
  }
}
