/**
 * Control transport — HTTP over mTLS, derived from the contract.
 */

export { ControlServer } from './ControlServer.js';
export type {
  ControlHandler,
  ControlPeer,
  ControlReply,
  ControlRequestContext,
  ControlServerOptions,
  ControlTlsOptions,
} from './ControlServer.js';

export { DEPENDENCY_NOTES, describeManifest, manifestDependencies } from './dependencies.js';
export type { ControlDependency, ManifestShape } from './dependencies.js';

export { isControlProblem, problem } from './Problem.js';
export { PortConflictError, PortRejectionError } from './PortRejection.js';
export type { ControlProblem, ControlProblemCode } from './Problem.js';

export { renderPrometheus } from './prometheus.js';
