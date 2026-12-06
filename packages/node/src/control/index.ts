/**
 * Control plane — the privileged surface, in three layers.
 *
 *   contract  `controlApi.ts`      what exists, and what it promises
 *   protocol  `ControlOp.ts`       one opaque command through four gates
 *   routing   `ControlPlane.ts`    named endpoints over one commit point
 *   transport `server/`            HTTP over mTLS, deriving from the contract
 *
 * The layers are independent: the contract is data, the protocol and routing
 * layers hold no engine handle, and the transport binds them to a socket. A
 * host adopts as much as it needs and supplies the rest through ports.
 */

export {
  CONTROL_ROUTES,
  buildControlOpenApi,
  countControlRoutes,
  pathParametersOf,
  renderControlApiMarkdown,
} from './controlApi.js';
export type { ControlMethod, ControlRoute, ControlScope } from './controlApi.js';

export { CONTROL_STATES, ControlOpProcessor } from './ControlOp.js';
export type {
  ControlOp,
  ControlReceipt,
  ControlRejectReason,
  ControlState,
  ControlStateEvent,
  GateVerdict,
  IControlPorts,
} from './ControlOp.js';

export { ControlPlaneRouter } from './ControlPlane.js';
export type {
  ControlEndpoint,
  ControlPlaneRejectReason,
  DispatchResult,
  ICommitLog,
  IEndpointExecutor,
} from './ControlPlane.js';

export { ControlServer, isControlProblem, problem, renderPrometheus } from './server/index.js';
export { DEPENDENCY_NOTES, describeManifest, manifestDependencies } from './server/index.js';
export type {
  ControlDependency,
  ControlHandler,
  ControlPeer,
  ControlProblem,
  ControlProblemCode,
  ControlReply,
  ControlRequestContext,
  ControlServerOptions,
  ControlTlsOptions,
  ManifestShape,
} from './server/index.js';
