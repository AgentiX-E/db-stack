/**
 * The error a governance component raises when a declaration cannot be honoured.
 *
 * The distinction this class exists to make is *whose fault* the refusal is. A
 * declaration that is not one this node can keep — a view with no columns, a
 * quota of −1, a policy document that would not survive a JSON round-trip — is
 * the caller's mistake, and the control plane answers it `400 E_PROTOCOL`. A
 * store that cannot be written is the node's, and stays a `500` with a stack in
 * the log. Both throw, so the type is the only thing that separates them, and
 * the control-side adapter is the only place that translates.
 *
 * That translation is deliberately *not* done here: a governance component that
 * knew about HTTP status codes could not be used by a data face, which is the
 * other audience for the quota tree.
 *
 * @module @agentix-e/db-node/governance
 */
export class GovernanceError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'GovernanceError';
  }
}
