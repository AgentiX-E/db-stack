/**
 * The checker lives in the product now (`src/consistency`), because the control
 * plane's linearizability drill runs it on a caller-supplied history.
 *
 * This file keeps the published `@agentix-e/db-cluster/testing` entry point
 * stable: the chaos suites and any user of `./testing` import the same class,
 * from the same place, with one implementation behind both paths.
 */
export * from '../consistency/LinearizabilityChecker';
