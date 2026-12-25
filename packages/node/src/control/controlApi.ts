/**
 * The control-plane surface, as data.
 *
 * Sixty-six privileged endpoints, each with a stable identifier, a method, a
 * path, an idempotency promise and a scope. This module holds no server and no
 * handler: it is the contract, and everything else — the router, the HTTP face,
 * the generated OpenAPI document, the operator reference — is derived from it.
 * One table means an endpoint cannot exist in the server but be missing from the
 * document, which is the defect that turns a reference page into fiction.
 *
 * Two conventions are load-bearing:
 *
 *   - Every path is rooted at `/control`. The control surface is a separate
 *     listener from the data face, so it never shares a port, a codec or a
 *     quota with query traffic.
 *   - Idempotency is a promise about *effects*, not about HTTP methods. `GET`
 *     and `PUT` are idempotent by construction; a `POST` is idempotent only
 *     where replaying it cannot produce a second effect (drain, checkpoint,
 *     partition injection). The five that are not — restart, burst, persistence,
 *     experiment run, upgrade start — are marked so a caller knows to key them
 *     itself.
 */

/** Who may call an endpoint. Enforced at the listener, declared here. */
export type ControlScope = 'read' | 'admin' | 'audit' | 'superadmin';

/** HTTP methods the control surface uses. */
export type ControlMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** One endpoint of the control plane. */
export interface ControlRoute {
  /** Stable identifier, `C-01` … `C-66`. Never reused, never renumbered. */
  readonly id: string;
  readonly method: ControlMethod;
  readonly path: string;
  /** True when replaying the request cannot produce a second effect. */
  readonly idempotent: boolean;
  readonly scope: ControlScope;
  /** One line an operator can act on. */
  readonly summary: string;
  /** Fields the response is guaranteed to carry. */
  readonly response: string;
}

/**
 * The complete surface. Order is the identifier order, so a diff that inserts
 * an endpoint is visible as an insertion rather than a renumbering.
 */
export const CONTROL_ROUTES: readonly ControlRoute[] = [
  {
    id: 'C-01',
    method: 'GET',
    path: '/control/health',
    idempotent: true,
    scope: 'read',
    summary: 'Liveness of this process and the modules it has loaded.',
    response: 'alive, pid, role, uptimeMs, modules',
  },
  {
    id: 'C-02',
    method: 'GET',
    path: '/control/status',
    idempotent: true,
    scope: 'read',
    summary: 'Whole-node status in one answer: faces, groups, federation, queues, positions.',
    // A group row carries the closed timestamp this node can prove, so a federation
    // reading the page does not have to ask each member twice for the same fact.
    response: 'faces[], groups[], federation, queue, positions, groups[].closedTimestamp',
  },
  {
    id: 'C-03',
    method: 'GET',
    path: '/control/config',
    idempotent: true,
    scope: 'read',
    summary: 'The effective configuration tree, with secrets redacted.',
    response: 'config tree',
  },
  {
    id: 'C-04',
    method: 'PUT',
    path: '/control/config',
    idempotent: true,
    scope: 'admin',
    summary: 'Apply a configuration patch; refuse the whole patch when it is inconsistent.',
    response: 'applied, rejected[], restartRequired[]',
  },
  {
    id: 'C-05',
    method: 'GET',
    path: '/control/config/schema',
    idempotent: true,
    scope: 'read',
    summary: 'JSON Schema of the configuration, for client-side validation.',
    response: 'JSON Schema document',
  },
  {
    id: 'C-06',
    method: 'GET',
    path: '/control/faces',
    idempotent: true,
    scope: 'read',
    summary: 'Every access face on this node, with the port it currently owns.',
    response: 'faceId, codec, port, pid, stateKeys, currentPort, redirects',
  },
  {
    id: 'C-07',
    method: 'GET',
    path: '/control/faces/{faceId}',
    idempotent: true,
    scope: 'read',
    summary: 'One face: in-flight high-water mark, queue depth, upstream error counts.',
    response: 'maxObservedInFlight, queueDepth, upstreamErrors',
  },
  {
    id: 'C-08',
    method: 'POST',
    path: '/control/faces/{faceId}/drain',
    idempotent: true,
    scope: 'admin',
    summary: 'Stop admitting new work on a face and finish what is in flight.',
    response: 'drained, inFlight, queueDepth',
  },
  {
    id: 'C-09',
    method: 'POST',
    path: '/control/faces/{faceId}/restart',
    idempotent: false,
    scope: 'admin',
    summary: 'Restart one face process; the state owner is untouched.',
    response: 'oldPid, newPid, port',
  },
  {
    id: 'C-10',
    method: 'POST',
    path: '/control/faces/{faceId}/reload',
    idempotent: true,
    scope: 'admin',
    summary: 'Reload one face in place without dropping its listener.',
    response: 'applied',
  },
  {
    id: 'C-11',
    method: 'GET',
    path: '/control/cluster/groups',
    idempotent: true,
    scope: 'read',
    summary: 'Every consensus group: replicas, leader, term, commit index.',
    response: 'groupId, replicas, leaderId, term, commitIndex',
  },
  {
    id: 'C-12',
    method: 'GET',
    path: '/control/cluster/groups/{groupId}',
    idempotent: true,
    scope: 'read',
    summary: 'One group with per-replica progress and applied positions.',
    response:
      'group detail, replica progress[] (null where unobservable), applyFailure (null when nothing was refused)',
  },
  {
    id: 'C-13',
    method: 'GET',
    path: '/control/cluster/groups/{groupId}/leader',
    idempotent: true,
    scope: 'read',
    summary: 'The leader a client should follow, and whether it is partitioned.',
    response: 'leaderId, leaderPort, term, partitioned (null when unobservable)',
  },
  {
    id: 'C-14',
    method: 'GET',
    path: '/control/cluster/replicas',
    idempotent: true,
    scope: 'read',
    summary: 'Every replica on this node: role, term, applied index, restore state.',
    response: 'groupId, nodeId, pid, role, term, appliedIndex, restore',
  },
  {
    id: 'C-15',
    method: 'POST',
    path: '/control/cluster/checkpoint',
    idempotent: true,
    scope: 'admin',
    summary: 'Take an envelope snapshot now instead of waiting for the threshold.',
    response: 'taken, appliedIndex, term, bytes, boundaryGroupId',
  },
  {
    id: 'C-16',
    method: 'GET',
    path: '/control/cluster/positions',
    idempotent: true,
    scope: 'read',
    summary: 'Cross-group commit positions as `groupId:lsn` pairs.',
    response: 'groupId -> lsn map',
  },
  {
    id: 'C-17',
    method: 'POST',
    path: '/control/cluster/partitions',
    idempotent: true,
    scope: 'admin',
    summary: 'Inject a network partition for one group, for drill purposes.',
    response: 'partitionId, applied, detail',
  },
  {
    id: 'C-18',
    method: 'DELETE',
    path: '/control/cluster/partitions/{partitionId}',
    idempotent: true,
    scope: 'admin',
    summary: 'Remove an injected partition.',
    response: 'removed',
  },
  {
    id: 'C-19',
    method: 'POST',
    path: '/control/cluster/verify/linearizability',
    idempotent: true,
    scope: 'admin',
    summary: 'Check a submitted history for linearizability, including a known-bad case.',
    response: 'linearizable (null when undecided), fuzzyValid, negativeCase, detail',
  },
  {
    id: 'C-20',
    method: 'POST',
    path: '/control/cluster/verify/snapshot',
    idempotent: true,
    scope: 'admin',
    summary: 'Corrupt a snapshot copy and assert the checksum refusal fires.',
    response: 'version, corruptRejected, detail',
  },
  {
    id: 'C-21',
    method: 'POST',
    path: '/control/cluster/verify/burst',
    idempotent: false,
    scope: 'admin',
    summary: 'Drive a burst past the in-flight cap and report the backpressure shape.',
    response: 'failed, maxObservedInFlight, distinctIndices',
  },
  {
    id: 'C-22',
    method: 'POST',
    path: '/control/cluster/verify/persistence',
    idempotent: false,
    scope: 'admin',
    summary: 'Measure per-commit and checkpoint durability on this host.',
    response: 'perCommitCompleted, checkpointCompleted, elapsedMs',
  },
  {
    id: 'C-23',
    method: 'GET',
    path: '/control/federation/status',
    idempotent: true,
    scope: 'read',
    summary: 'Anti-entropy status across data centres: roots, counters and outbox debt.',
    response: 'node, dc, lsn, selfRoot, counters, peers[], outbox',
  },
  {
    id: 'C-24',
    method: 'GET',
    path: '/control/federation/positions',
    idempotent: true,
    scope: 'read',
    summary: 'Per-peer replication position: the root it claimed and what is still owed to it.',
    response: 'peerId, root, entries, heardAt, backlog, oldestBacklogAgeMs',
  },
  {
    id: 'C-25',
    method: 'POST',
    path: '/control/federation/sweep',
    idempotent: false,
    scope: 'admin',
    summary: 'Run one reconciliation round now and report what it asked and what it repaired.',
    response: 'swept, peersAsked, answered, bucketsPushed, entriesPushed, elapsedMs',
  },
  {
    id: 'C-26',
    method: 'POST',
    path: '/control/federation/verify/convergence',
    idempotent: true,
    scope: 'admin',
    summary: 'Compare two data centres key by key and name every divergence.',
    response: 'leftRoot, rightRoot, comparedKeys, divergedBuckets, divergedKeys, agreed',
  },
  {
    id: 'C-27',
    method: 'GET',
    path: '/control/errors',
    idempotent: true,
    scope: 'read',
    summary: 'The error-code dictionary this node can emit, with meanings.',
    response: 'code, meaning, retryable',
  },
  {
    id: 'C-28',
    method: 'GET',
    path: '/control/metrics',
    idempotent: true,
    scope: 'read',
    summary: 'Prometheus text exposition of every registered metric.',
    response: 'text/plain; version=0.0.4',
  },
  {
    id: 'C-29',
    method: 'GET',
    path: '/control/audit/events',
    idempotent: true,
    scope: 'audit',
    summary: 'Audit events since a cursor, filtered by tenant.',
    response: 'events[], nextCursor',
  },
  {
    id: 'C-30',
    method: 'GET',
    path: '/control/policies/views',
    idempotent: true,
    scope: 'read',
    summary: 'Registered views and the policy attached to each.',
    response: 'viewId, columns, policy',
  },
  {
    id: 'C-31',
    method: 'PUT',
    path: '/control/policies/views/{viewId}',
    idempotent: true,
    scope: 'admin',
    summary: 'Register or replace one view policy.',
    response: 'applied',
  },
  {
    id: 'C-32',
    method: 'GET',
    path: '/control/quotas',
    idempotent: true,
    scope: 'read',
    summary: 'The quota tree: concurrency, rows and bytes per scope.',
    response: 'scope -> limits',
  },
  {
    id: 'C-33',
    method: 'PUT',
    path: '/control/quotas/{scope}',
    idempotent: true,
    scope: 'admin',
    summary: 'Replace the limits of one quota scope.',
    response: 'applied',
  },
  {
    id: 'C-34',
    method: 'POST',
    path: '/control/verify/experiments',
    idempotent: false,
    scope: 'admin',
    summary: 'Start an experiment suite; returns the run identifier to poll.',
    response: 'runId',
  },
  {
    id: 'C-35',
    method: 'GET',
    path: '/control/verify/experiments/{runId}',
    idempotent: true,
    scope: 'read',
    summary: 'Status, assertions and metrics of one experiment run.',
    response: 'status, assertions, passed, failed, allGreen, metrics',
  },
  {
    id: 'C-36',
    method: 'GET',
    path: '/control/dependencies',
    idempotent: true,
    scope: 'read',
    summary: 'Every external dependency this build declares, with the role it plays.',
    response: 'name, kind, required, purpose',
  },
  {
    id: 'C-37',
    method: 'GET',
    path: '/control/contracts',
    idempotent: true,
    scope: 'read',
    summary: 'Every contract this deployment knows, who declared it and who implements it.',
    response: 'contractId, contractVersion, compatibilityLevel, scope, ownedBy, declaredBy, implementations',
  },
  {
    id: 'C-38',
    method: 'GET',
    path: '/control/extensions',
    idempotent: true,
    scope: 'read',
    summary: 'Every extension this host loaded or refused, with the verdict and its code.',
    response: 'extensionId, version, contractId, contractVersion, verdict, reason',
  },
  {
    id: 'C-39',
    method: 'GET',
    path: '/control/implementations',
    idempotent: true,
    scope: 'read',
    summary: 'Every registered implementation with the priority the host actually gave it.',
    response: 'token, implId, contractVersion, engineType, effectivePriority, prioritySource',
  },
  {
    id: 'C-40',
    method: 'GET',
    path: '/control/decisions',
    idempotent: true,
    scope: 'read',
    summary: 'The last decisions this process made, newest first, with the key that decided each.',
    response: 'decisions[], nextCursor, dropped',
  },
  {
    id: 'C-41',
    method: 'GET',
    path: '/control/usage',
    idempotent: true,
    scope: 'read',
    summary: 'Per-token lookups, misses and refusals, with the reason of the last decision.',
    response: 'token, lookups, missing, refusals, lastReason, lastDecisionId',
  },
  {
    id: 'C-42',
    method: 'GET',
    path: '/control/warnings',
    idempotent: true,
    scope: 'read',
    summary: 'Everything about the contract plane an operator has to act on, each with a code.',
    response: 'code, subject, detail',
  },
  {
    id: 'C-43',
    method: 'GET',
    path: '/control/tenants',
    idempotent: true,
    scope: 'read',
    summary: 'Every tenant on this node: status, attributes, metrics and resource counts.',
    response: 'tenantId, status, attributes, metrics, resourceCount',
  },
  {
    id: 'C-44',
    method: 'GET',
    path: '/control/tenants/{tenantId}',
    idempotent: true,
    scope: 'read',
    summary: 'One tenant in full: status, attributes, metrics and every resource it holds.',
    response: 'tenantId, status, attributes, metrics, resources[] (resourceId, type, status, attributes, metrics)',
  },
  {
    id: 'C-45',
    method: 'GET',
    path: '/control/tenants/{tenantId}/resources',
    idempotent: true,
    scope: 'read',
    summary: 'Every resource of one tenant, filterable by type and status.',
    response: 'resourceId, type, status, attributes, metrics',
  },
  {
    id: 'C-46',
    method: 'GET',
    path: '/control/tenants/{tenantId}/resources/{resourceId}',
    idempotent: true,
    scope: 'read',
    summary: 'One resource of one tenant in full: status, every attribute and every metric.',
    response: 'resourceId, type, status, attributes, metrics',
  },
  {
    id: 'C-47',
    method: 'POST',
    path: '/control/extensions/{slotId}/upgrade',
    idempotent: true,
    scope: 'admin',
    summary: 'Register, load, drain and retire one extension slot onto a new version.',
    response: 'slotId, fromVersion, toVersion, loaded, retired, phase, pendingVersion, reason',
  },
  {
    id: 'C-48',
    method: 'POST',
    path: '/control/extensions/{slotId}/rollback',
    idempotent: true,
    scope: 'admin',
    summary: 'Swap one extension slot back to its retiring version.',
    response: 'slotId, rolledBack, fromVersion, toVersion, reason',
  },
  {
    id: 'C-49',
    method: 'POST',
    path: '/control/upgrades',
    idempotent: false,
    scope: 'admin',
    summary: 'Start one rolling-upgrade plan in the background and return its status.',
    response:
      'planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events',
  },
  {
    id: 'C-50',
    method: 'GET',
    path: '/control/upgrades/{planId}',
    idempotent: true,
    scope: 'read',
    summary: 'Live status of one rolling-upgrade plan, including batches and events.',
    response:
      'planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events',
  },
  {
    id: 'C-51',
    method: 'POST',
    path: '/control/upgrades/{planId}/pause',
    idempotent: true,
    scope: 'admin',
    summary: 'Pause one running rolling-upgrade plan at its next batch boundary.',
    response:
      'planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events',
  },
  {
    id: 'C-52',
    method: 'POST',
    path: '/control/upgrades/{planId}/resume',
    idempotent: true,
    scope: 'admin',
    summary: 'Resume one paused rolling-upgrade plan.',
    response:
      'planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events',
  },
  {
    id: 'C-53',
    method: 'POST',
    path: '/control/upgrades/{planId}/rollback',
    idempotent: true,
    scope: 'admin',
    summary: 'Roll back one rolling-upgrade plan and report the resulting node states.',
    response:
      'planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events',
  },
  {
    id: 'C-54',
    method: 'GET',
    path: '/control/extension-slots',
    idempotent: true,
    scope: 'read',
    summary: 'Every extension slot lifecycle snapshot on this node.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-55',
    method: 'GET',
    path: '/control/extensions/{slotId}',
    idempotent: true,
    scope: 'read',
    summary: 'One extension slot lifecycle snapshot, including the resources it holds.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-56',
    method: 'POST',
    path: '/control/extensions/{slotId}/install',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Download, verify and unpack one extension version into its slot directory.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-57',
    method: 'POST',
    path: '/control/extensions/{slotId}/load',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Run the standby load lifecycle for one installed extension version.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-58',
    method: 'POST',
    path: '/control/extensions/{slotId}/start',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Start one extension version, loading it first when it is not in standby.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-59',
    method: 'POST',
    path: '/control/extensions/{slotId}/stop',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Stop one active extension version, releasing its serving resources.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-60',
    method: 'POST',
    path: '/control/extensions/{slotId}/unload',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Unload one standby extension version, releasing its standby resources.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-61',
    method: 'POST',
    path: '/control/extensions/{slotId}/restart',
    idempotent: false,
    scope: 'superadmin',
    summary: 'Re-run the lifecycle hooks of the current state with a fresh resource scope.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-62',
    method: 'POST',
    path: '/control/extensions/{slotId}/uninstall',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Remove one installed extension version that is neither loaded nor active.',
    response: 'slotId, state, version, activeVersion, standbyVersion, installedVersions, resources, busy',
  },
  {
    id: 'C-63',
    method: 'POST',
    path: '/control/extensions/{slotId}/rolling-update',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Load a new extension version in standby, collect node confirmations and promote when ready.',
    response: 'slotId, version, verdict, promoted, snapshot',
  },
  {
    id: 'C-64',
    method: 'GET',
    path: '/control/extensions/{slotId}/rollouts',
    idempotent: true,
    scope: 'read',
    summary: 'Every rollout confirmation ledger entry for one extension slot.',
    response: 'slotId, version, policy, phase, nodes, confirmed, failed, missing, ready, reason',
  },
  {
    id: 'C-65',
    method: 'GET',
    path: '/control/extensions/{slotId}/rollouts/{version}',
    idempotent: true,
    scope: 'read',
    summary: 'The current verdict of one extension rollout.',
    response: 'slotId, version, policy, phase, nodes, confirmed, failed, missing, ready, reason',
  },
  {
    id: 'C-66',
    method: 'POST',
    path: '/control/extensions/{slotId}/rollouts/{version}/report',
    idempotent: true,
    scope: 'superadmin',
    summary: 'Record one node confirmation for an extension rollout.',
    response: 'slotId, version, policy, phase, nodes, confirmed, failed, missing, ready, reason',
  },
];

/** Count endpoints by a chosen dimension, for tests and for the reference page. */
export function countControlRoutes(by: 'method' | 'scope' | 'idempotent'): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const route of CONTROL_ROUTES) {
    const key = by === 'idempotent' ? (route.idempotent ? 'idempotent' : 'non-idempotent') : String(route[by]);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Every `{param}` placeholder in a route path, in order of appearance. */
export function pathParametersOf(route: ControlRoute): string[] {
  return [...route.path.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]!);
}

/** One OpenAPI operation object, derived from a route. */
function operationFor(route: ControlRoute): Record<string, unknown> {
  const operation: Record<string, unknown> = {
    operationId: route.id,
    summary: route.summary,
    tags: ['control'],
    'x-idempotent': route.idempotent,
    'x-scope': route.scope,
    parameters: pathParametersOf(route).map((name) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    })),
    responses: {
      '200': { description: route.response },
      '400': { $ref: '#/components/responses/Problem' },
      '401': { $ref: '#/components/responses/Problem' },
      '403': { $ref: '#/components/responses/Problem' },
      '404': { $ref: '#/components/responses/Problem' },
      '409': { $ref: '#/components/responses/Problem' },
      '501': { $ref: '#/components/responses/Problem' },
    },
  };
  if (route.method === 'POST' || route.method === 'PUT') {
    operation['requestBody'] = {
      required: route.method === 'PUT',
      content: { 'application/json': { schema: { type: 'object' } } },
    };
  }
  return operation;
}

/**
 * The whole surface as an OpenAPI 3.1 document.
 *
 * Generated, never hand-maintained: a route added to `CONTROL_ROUTES` appears
 * here in the same commit, and the contract tests compare the two.
 */
export function buildControlOpenApi(info?: { title?: string; version?: string }): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of CONTROL_ROUTES) {
    const entry = paths[route.path] ?? {};
    entry[route.method.toLowerCase()] = operationFor(route);
    paths[route.path] = entry;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: info?.title ?? 'Control plane',
      version: info?.version ?? '1.0.0',
      description:
        'Privileged administration over a separate listener. Errors are RFC 9457 problem documents; ' +
        'a refusal always carries a stable machine-readable `code`.',
    },
    servers: [{ url: '/', description: 'The listener this node was configured with' }],
    security: [{ mtls: [] }],
    paths,
    components: {
      securitySchemes: {
        mtls: {
          type: 'mutualTLS',
          description: 'Client certificates are required; the subject maps to a scope.',
        },
      },
      schemas: {
        Problem: {
          type: 'object',
          required: ['type', 'title', 'status', 'code'],
          properties: {
            type: { type: 'string', format: 'uri' },
            title: { type: 'string' },
            status: { type: 'integer' },
            code: { type: 'string', description: 'Stable machine-readable refusal code.' },
            detail: { type: 'string' },
            instance: { type: 'string' },
          },
        },
      },
      responses: {
        Problem: {
          description: 'A refusal, with a stable code.',
          content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
        },
      },
    },
  };
}

/**
 * The same surface as a Markdown table, for the operator reference.
 *
 * Generated from the table above so the page cannot drift from the server.
 */
export function renderControlApiMarkdown(): string {
  const lines = [
    '| # | Method | Path | Idempotent | Scope | Response |',
    '|---|---|---|:--:|:--:|---|',
    ...CONTROL_ROUTES.map(
      (route) =>
        `| ${route.id} | ${route.method} | \`${route.path}\` | ${route.idempotent ? 'yes' : '**no**'} | ${route.scope} | ${route.response} |`,
    ),
  ];
  return lines.join('\n');
}
