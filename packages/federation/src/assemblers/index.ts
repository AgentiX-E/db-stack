/**
 * @agentix-e/db-federation — the assemblers that bind this package to a host.
 *
 * Everything in `core/` and `replication/` decides something; everything here
 * connects that decision to an interface the host already owns. The split is the
 * one the other packages use: a decision that has to be replayed after an
 * incident cannot depend on the process it ran in, and a binding that does
 * nothing but read cannot be the place a bug hides.
 *
 *   - `federationControlPort` — answers the control plane's federation endpoints
 *     from a live manager: per-peer roots and debt for status, a real sweep for
 *     `reconcile`, and a key-level audit for convergence.
 *
 * @module @agentix-e/db-federation
 */

export { federationControlPort } from './control/FederationControlPort.js';
export type { FederationControlManager, FederationControlOptions } from './control/FederationControlPort.js';
