/**
 * The surface, exercised through the listener by every one of its endpoints.
 *
 * These cases are about translation: a request in, a document out, a refusal
 * where a capability is missing. The host is a real object — the audit trail and
 * the configuration watcher are this package's own components — and the ports
 * that describe a cluster or a federation, which this package cannot host by
 * design, are a small in-memory state machine so a state-changing endpoint is
 * observed changing state rather than returning a constant.
 *
 * The engine-facing half of that contract is not asserted here: it belongs to
 * the packages that own a Raft group and a federation engine, where the ports
 * are bound to real components.
 */

import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { CONTROL_ROUTES, type ControlRoute } from '../controlApi.js';
import { ControlServer } from '../server/ControlServer.js';
import type { ControlHandler, ControlRequestContext } from '../server/ControlServer.js';
import { CONTROL_CAPABILITIES, buildControlHandlers } from '../surface.js';
import { auditStorePort, configWatcherPort, errorCataloguePort } from '../adapters.js';
import type { RollingUpgradePlan, RollingUpgradeStatus } from '../../rollingupgrade/interfaces/index.js';
import { ConfigWatcher } from '../../configwatcher/impl/ConfigWatcher.js';
import { InMemoryAuditStore } from '../../audit/impl/InMemoryAuditStore.js';
import { SuperAdminGate } from '../../auth/identity/SuperAdminGate.js';
import type {
  BurstOptions,
  ControlHostPorts,
  ExperimentRequest,
  ExtensionInstallRequest,
  ExtensionLifecycleRollingUpdateResult,
  ExtensionLifecycleSnapshot,
  ExtensionRollingUpdateRequest,
  ExtensionRolloutReportRequest,
  ExtensionRolloutVerdict,
  ExtensionUpgradeRequest,
  JsonRecord,
  PartitionRequest,
  PersistenceOptions,
  QuotaLimits,
  TenancyPort,
  TenantDetail,
  TenantResourceView,
  TenantSummary,
  ViewPolicy,
} from '../ports.js';

interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  readonly json: unknown;
}

interface CallOptions {
  readonly method?: string;
  readonly path: string;
  readonly body?: string;
}

function call(port: number, options: CallOptions): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        ...(options.body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json });
        });
      },
    );
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

const servers: ControlServer[] = [];

async function listening(options: ConstructorParameters<typeof ControlServer>[0]): Promise<ControlServer> {
  const server = new ControlServer(options);
  await server.start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
});

/** The gate and principal that let the lifecycle endpoints pass authorization. */
const SUPER_ADMIN = new SuperAdminGate({ isSuperAdmin: (principalId) => principalId === 'root' });
const ROOT_PRINCIPAL = (): string => 'root';

const PARAMS: Readonly<Record<string, string>> = {
  faceId: 'edge-a',
  groupId: 'g1',
  partitionId: 'p1',
  viewId: 'orders',
  scope: 'tenant-a',
  runId: 'run-1',
  tenantId: 'acme',
  resourceId: 'table.orders',
  slotId: 'billing',
  planId: 'plan-1',
  version: '2.0.0',
};

/** Substitute the template parameters of a route path. */
function pathOf(route: ControlRoute): string {
  return route.path.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => PARAMS[name] ?? name);
}

/** What the host observed, so a case can prove plumbing rather than a constant. */
interface Observed {
  drainTimeout?: number;
  patch?: JsonRecord;
  dryRun?: boolean;
  partition?: PartitionRequest;
  burst?: BurstOptions;
  persistence?: PersistenceOptions;
  convergence?: readonly [string, string];
  view?: ViewPolicy;
  quota?: readonly [string, QuotaLimits];
  experiment?: ExperimentRequest;
  decisionQuery?: { readonly limit?: number; readonly since?: number };
  extensionUpgrade?: { readonly slotId: string; readonly request: ExtensionUpgradeRequest };
  extensionRollback?: string;
  plan?: RollingUpgradePlan;
  upgradeAction?: string;
  lifecycleInstall?: { readonly slotId: string; readonly request: ExtensionInstallRequest };
  lifecycleAction?: { readonly action: string; readonly slotId: string; readonly version?: string };
  lifecycleRolling?: { readonly slotId: string; readonly request: ExtensionRollingUpdateRequest };
  lifecycleReport?: {
    readonly slotId: string;
    readonly version: string;
    readonly report: ExtensionRolloutReportRequest;
  };
}

/** The rollout status every upgrade endpoint reports for `plan-1`. */
function upgradeStatusOf(planId: string): RollingUpgradeStatus {
  return {
    planId,
    phase: 'rolling',
    totalNodes: 2,
    upgradedNodes: 0,
    failedNodes: 0,
    rolledBackNodes: 0,
    totalBatches: 1,
    completedBatches: 0,
    startedAt: 1_700_000_000_000,
    batches: [],
    events: [],
  };
}

/** The lifecycle snapshot every lifecycle endpoint reports for the `billing` slot. */
const LIFECYCLE_SNAPSHOT: ExtensionLifecycleSnapshot = {
  slotId: 'billing',
  state: 'active',
  version: '2.0.0',
  activeVersion: '2.0.0',
  standbyVersion: '2.0.0',
  installedVersions: ['1.0.0', '2.0.0'],
  resources: [{ name: 'pool', kind: 'pool', phase: 'load', registeredAt: 1_000, version: '2.0.0' }],
  busy: false,
};

/** The rollout verdict every rollout endpoint reports for `billing@2.0.0`. */
const LIFECYCLE_VERDICT: ExtensionRolloutVerdict = {
  slotId: 'billing',
  version: '2.0.0',
  policy: 'quorum',
  phase: 'ready',
  nodes: ['node-1', 'node-2'],
  confirmed: ['node-1'],
  failed: [],
  missing: ['node-2'],
  ready: true,
};

/** The result of a rolling update of `billing` onto `2.0.0`. */
const LIFECYCLE_ROLLING_RESULT: ExtensionLifecycleRollingUpdateResult = {
  slotId: 'billing',
  version: '2.0.0',
  verdict: LIFECYCLE_VERDICT,
  promoted: false,
  snapshot: LIFECYCLE_SNAPSHOT,
};

/** A host that answers everything, with one entry of real state per family. */
function fullHost(observed: Observed): ControlHostPorts {
  const quotas: Record<string, QuotaLimits> = { 'tenant-a': { concurrency: 8, rows: 1_000, bytes: 10_000 } };
  const views = new Map<string, ViewPolicy>();
  const acmeResources: readonly TenantResourceView[] = [
    {
      resourceId: 'table.orders',
      type: 'novadb.table',
      status: 'ready',
      attributes: { pii: true, owner: 'ops' },
      metrics: { rows: 10, bytes: 100 },
    },
    {
      resourceId: 'llm.default',
      type: 'novadb.extension.llm',
      status: 'degraded',
      attributes: { provider: 'llm' },
      metrics: { errors: 2 },
    },
  ];
  const acmeDetail: TenantDetail = {
    tenantId: 'acme',
    status: 'active',
    attributes: { tier: 'gold', region: 'eu' },
    metrics: { queries: 12, storage_bytes: 2_048 },
    resources: acmeResources,
  };
  const tenantSummaries: readonly TenantSummary[] = [
    {
      tenantId: 'acme',
      status: 'active',
      attributes: { tier: 'gold', region: 'eu' },
      metrics: { queries: 12, storage_bytes: 2_048 },
      resourceCount: 2,
    },
    {
      tenantId: 'beta',
      status: 'suspended',
      attributes: { tier: 'free' },
      metrics: { queries: 0 },
      resourceCount: 0,
    },
  ];
  const tenants: TenancyPort = {
    list: () => tenantSummaries,
    tenant: (tenantId) => (tenantId === 'acme' ? acmeDetail : null),
    resources: (tenantId) => (tenantId === 'acme' ? acmeResources : null),
    resource: (tenantId, resourceId) =>
      tenantId === 'acme' && resourceId === 'table.orders' ? acmeResources[0]! : null,
  };
  return {
    status: {
      read: () => ({
        faces: [
          {
            faceId: 'edge-a',
            codec: 'frame',
            port: 7_001,
            pid: 4_242,
            stateKeys: ['session'],
            currentPort: null,
            redirects: 0,
          },
        ],
        groups: [{ groupId: 'g1', replicas: ['n1', 'n2', 'n3'], leaderId: 'n1', term: 4, commitIndex: 19 }],
        federation: {
          nodeId: 'node-1',
          dc: 'dc-a',
          lsn: 19,
          selfRoot: 'root-a',
          selfEntries: 1,
          counters: {
            sweeps: 0,
            requestsSent: 0,
            repliesSent: 0,
            repliesReceived: 0,
            pushesSent: 0,
            pushesReceived: 0,
            fetchesSent: 0,
            fetchesAnswered: 0,
            fetchEntriesSent: 0,
            fetchEntriesReceived: 0,
            entriesApplied: 0,
            entriesSkipped: 0,
            conflicts: 0,
            pushEntriesSent: 0,
            timeouts: 0,
            malformed: 0,
            unsolicited: 0,
          },
          peers: [],
          outbox: null,
          lastError: null,
        },
        queue: { depth: 0, inFlight: 1, rejected: 0 },
        positions: { g1: 19 },
      }),
    },
    config: {
      read: () => ({ 'listen.port': 7_001 }),
      apply: (patch, settings) => {
        observed.patch = patch;
        observed.dryRun = settings.dryRun;
        return settings.dryRun
          ? { applied: false, rejected: [], restartRequired: [] }
          : { applied: true, rejected: [], restartRequired: ['listen.port'] };
      },
      schema: () => ({ type: 'object', properties: { 'listen.port': { type: 'number' } } }),
    },
    faces: {
      list: () => [
        {
          faceId: 'edge-a',
          codec: 'frame',
          port: 7_001,
          pid: 4_242,
          stateKeys: ['session'],
          currentPort: null,
          redirects: 0,
        },
      ],
      describe: (faceId) =>
        faceId === 'edge-a' ? { faceId, maxObservedInFlight: 3, queueDepth: 0, upstreamErrors: 1 } : null,
      drain: (faceId, options) => {
        observed.drainTimeout = options.timeoutMs;
        return { drained: true, inFlight: 0, queueDepth: 0 };
      },
      restart: () => ({ oldPid: 4_242, newPid: 4_243, port: 7_001 }),
      reload: () => ({ applied: true }),
    },
    cluster: {
      groups: () => [{ groupId: 'g1', replicas: ['n1', 'n2', 'n3'], leaderId: 'n1', term: 4, commitIndex: 19 }],
      group: (groupId) =>
        groupId === 'g1'
          ? {
              groupId,
              leaderId: 'n1',
              term: 4,
              commitIndex: 19,
              appliedIndex: 19,
              // A group that has accepted every entry it was handed. `null` is the
              // answer, not a zeroed record: index 0 is the empty log.
              applyFailure: null,
              replicas: [{ replicaId: 'n1', matchIndex: 19, nextIndex: 20, appliedIndex: 19, state: 'leader' }],
            }
          : null,
      leader: (groupId) =>
        groupId === 'g1' ? { leaderId: 'n1', leaderPort: 7_101, term: 4, partitioned: false } : null,
      replicas: () => [
        { groupId: 'g1', nodeId: 'n1', pid: 4_242, role: 'leader', term: 4, appliedIndex: 19, restore: 'complete' },
      ],
      checkpoint: (groupId) =>
        groupId === undefined || groupId === 'g1'
          ? { taken: true, bytes: 4_096, term: 3, appliedIndex: groupId === undefined ? 19 : 18, boundaryGroupId: 'g1' }
          : null,
      positions: () => ({ g1: 19, g2: 7 }),
      injectPartition: (request) => {
        observed.partition = request;
        return { partitionId: 'p1', applied: true, detail: 'cut 1 link on group g1' };
      },
      removePartition: (partitionId) => partitionId === 'p1',
      verifyLinearizability: (input) => ({
        detail: null,
        linearizable: input.negative === undefined,
        fuzzyValid: true,
        negativeCase: { detected: input.negative !== undefined, detail: 'known-bad history rejected' },
      }),
      verifySnapshot: () => ({ version: 3, corruptRejected: true, detail: 'checksum mismatch rejected' }),
      verifyBurst: (options) => {
        observed.burst = options;
        return { failed: 1, maxObservedInFlight: 64, distinctIndices: 1_000 };
      },
      verifyPersistence: (options) => {
        observed.persistence = options;
        return { perCommitCompleted: 200, checkpointCompleted: 5, elapsedMs: 1_200 };
      },
    },
    federation: {
      status: () => ({
        nodeId: 'node-1',
        dc: 'dc-a',
        lsn: 19,
        selfRoot: 'root-a',
        selfEntries: 2,
        counters: {
          sweeps: 2,
          requestsSent: 3,
          repliesSent: 1,
          repliesReceived: 3,
          pushesSent: 1,
          pushesReceived: 0,
          fetchesSent: 0,
          fetchesAnswered: 0,
          fetchEntriesSent: 0,
          fetchEntriesReceived: 0,
          entriesApplied: 0,
          entriesSkipped: 0,
          conflicts: 0,
          pushEntriesSent: 0,
          timeouts: 0,
          malformed: 0,
          unsolicited: 0,
        },
        peers: [
          {
            peerId: 'dc-b',
            root: 'root-b',
            entries: 2,
            heardAt: 1_700_000_000_000,
            backlog: 1,
            oldestBacklogAgeMs: 5,
            agrees: false,
            heartbeatSeq: 4,
            heartbeatAppliedCount: 9,
            heartbeatAgeMs: 12,
          },
        ],
        outbox: { pending: 1, delivered: 3, dead: 0, oldestPendingAgeMs: 5 },
        lastError: null,
      }),
      positions: () => [
        {
          peerId: 'dc-b',
          root: 'root-b',
          entries: 2,
          heardAt: 1_700_000_000_000,
          backlog: 1,
          oldestBacklogAgeMs: 5,
        },
      ],
      sweep: () => ({
        swept: true,
        peersAsked: 1,
        answered: 1,
        bucketsPushed: 2,
        entriesPushed: 3,
        selfRoot: 'root-a',
        elapsedMs: 4,
      }),
      verifyConvergence: (left, right) => {
        observed.convergence = [left, right];
        return {
          left,
          right,
          leftRoot: 'root-a',
          rightRoot: 'root-b',
          comparedKeys: 42,
          divergedBuckets: ['0101'],
          divergedKeys: [{ key: `${left}/${right}`, kind: 'value', left: '1', right: '2' }],
          unreadableBuckets: [],
          agreed: false,
          diagnosis: null,
        };
      },
    },
    errors: errorCataloguePort([{ code: 'E_QUORUM_LOST', meaning: 'The group lost its quorum.', retryable: true }]),
    audit: auditStorePort(seedAudit()),
    policies: {
      list: () => [...views.values()],
      put: (viewId, policy) => {
        observed.view = policy;
        views.set(viewId, policy);
        return { applied: true };
      },
    },
    quotas: {
      list: () => quotas,
      put: (scope, limits) => {
        observed.quota = [scope, limits];
        quotas[scope] = limits;
        return { applied: true };
      },
    },
    experiments: {
      start: (request) => {
        observed.experiment = request;
        return { runId: 'run-1' };
      },
      get: (runId) =>
        runId === 'run-1'
          ? {
              runId,
              status: 'complete',
              assertions: [{ name: 'linearizable', passed: true, detail: '' }],
              passed: 1,
              failed: 0,
              allGreen: true,
              metrics: { p99Ms: 3 },
            }
          : null,
    },
    tenants,
    contracts: {
      contracts: (query) =>
        query.contractId === undefined || query.contractId === 'db-node.host'
          ? [
              {
                contractId: 'db-node.host',
                contractVersion: '2.0.0',
                compatibilityLevel: 'exact',
                scope: 'process',
                ownedBy: '@agentix-e/db-node',
                declaredBy: ['@agentix-e/db-node'],
                implementations: [
                  {
                    token: 'health.probe',
                    implId: 'health.sqlvec',
                    contractVersion: '2.0.0',
                    engineType: 'sqlvec',
                    effectivePriority: 5,
                    prioritySource: 'host-policy',
                  },
                ],
              },
            ]
          : [],
      extensions: () => [
        {
          extensionId: 'vector-search',
          version: '1.4.0',
          contractId: 'db-node.host',
          contractVersion: '2.0.0',
          verdict: 'accepted',
          reason: null,
        },
      ],
      implementations: (query) => {
        if (query.token !== undefined && query.token !== 'health.probe') return [];
        return [
          {
            token: 'health.probe',
            implId: 'health.sqlvec',
            contractVersion: '2.0.0',
            engineType: 'sqlvec',
            effectivePriority: 5,
            prioritySource: 'host-policy',
          },
        ];
      },
      decisions: (query) => {
        observed.decisionQuery = query;
        return {
          decisions: [
            {
              decisionId: '0123456789abcdef',
              token: 'health.probe',
              catalog: 'db-node.host',
              contractId: 'db-node.host',
              contractEpoch: 7,
              reason: 'only-candidate',
              selected: 'health.sqlvec',
              degraded: false,
              candidates: ['health.sqlvec'],
            },
          ],
          nextCursor: '1',
          dropped: 0,
        };
      },
      usage: () => [
        {
          token: 'health.probe',
          lookups: 3,
          missing: 0,
          refusals: 0,
          lastReason: 'only-candidate',
          lastDecisionId: '0123456789abcdef',
        },
      ],
      warnings: () => [{ code: 'E_CONTRACT_DECLARATION_CONFLICT', subject: 'db-node.host', detail: 'two versions' }],
    },
    extensions: {
      upgrade: (slotId, request) => {
        observed.extensionUpgrade = { slotId, request };
        return slotId === 'billing'
          ? {
              slotId,
              fromVersion: '1.0.0',
              toVersion: request.version,
              loaded: true,
              retired: false,
              phase: 'retiring',
              pendingVersion: '1.0.0',
              reason: 'E_EXTENSION_RETIRE_TIMEOUT',
            }
          : null;
      },
      rollback: (slotId) => {
        observed.extensionRollback = slotId;
        return slotId === 'billing' ? { slotId, rolledBack: true, fromVersion: '2.0.0', toVersion: '1.0.0' } : null;
      },
    },
    upgrades: {
      start: (plan) => {
        observed.plan = plan;
        return upgradeStatusOf(plan.id);
      },
      status: (planId) => (planId === 'plan-1' ? upgradeStatusOf(planId) : null),
      pause: (planId) => {
        observed.upgradeAction = 'pause';
        return planId === 'plan-1' ? upgradeStatusOf(planId) : null;
      },
      resume: (planId) => {
        observed.upgradeAction = 'resume';
        return planId === 'plan-1' ? upgradeStatusOf(planId) : null;
      },
      rollback: (planId) => {
        observed.upgradeAction = 'rollback';
        return planId === 'plan-1' ? upgradeStatusOf(planId) : null;
      },
    },
    extensionLifecycle: {
      list: () => [LIFECYCLE_SNAPSHOT],
      get: (slotId) => (slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null),
      install: (slotId, request) => {
        observed.lifecycleInstall = { slotId, request };
        return slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null;
      },
      load: (slotId, version) => {
        observed.lifecycleAction = { action: 'load', slotId, version };
        return slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null;
      },
      start: (slotId, version) => {
        observed.lifecycleAction = { action: 'start', slotId, version };
        return slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null;
      },
      stop: (slotId, version) => {
        observed.lifecycleAction = { action: 'stop', slotId, version };
        return slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null;
      },
      unload: (slotId, version) => {
        observed.lifecycleAction = { action: 'unload', slotId, version };
        return slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null;
      },
      restart: (slotId, version) => {
        observed.lifecycleAction = {
          action: 'restart',
          slotId,
          ...(version === undefined ? {} : { version }),
        };
        return slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null;
      },
      uninstall: (slotId, version) => {
        observed.lifecycleAction = { action: 'uninstall', slotId, version };
        return slotId === 'billing' ? LIFECYCLE_SNAPSHOT : null;
      },
      rollingUpdate: (slotId, request) => {
        observed.lifecycleRolling = { slotId, request };
        return slotId === 'billing' ? LIFECYCLE_ROLLING_RESULT : null;
      },
      rollouts: (slotId) => (slotId === 'billing' ? [LIFECYCLE_VERDICT] : null),
      rollout: (slotId, version) => (slotId === 'billing' && version === '2.0.0' ? LIFECYCLE_VERDICT : null),
      reportRollout: (slotId, version, report) => {
        observed.lifecycleReport = { slotId, version, report };
        return slotId === 'billing' && version === '2.0.0' ? LIFECYCLE_VERDICT : null;
      },
    },
  };
}

/**
 * Two audit entries, one of them for another tenant.
 *
 * Written synchronously from the module's point of view: `write` is awaited
 * nowhere, so the store is a real store seeded before any case runs and the
 * entries exist by the time a request arrives.
 */
function seedAudit(): InMemoryAuditStore {
  const store = new InMemoryAuditStore('test-writer');
  void store.write({
    operation: 'login',
    actor: 'ops',
    resource: '/db',
    result: 'success',
    severity: 'info',
    details: { tenant: 'acme' },
  });
  void store.write({
    operation: 'login',
    actor: 'bot',
    resource: '/db',
    result: 'denied',
    severity: 'warning',
    details: { tenant: 'other' },
  });
  return store;
}

/** The body each endpoint answers with, when every capability is wired. */
const EXPECTED: Readonly<Record<string, unknown>> = {
  'C-01': {
    alive: true,
    pid: expect.any(Number),
    role: 'node',
    uptimeMs: expect.any(Number),
    modules: expect.any(Number),
  },
  'C-02': {
    faces: [expect.objectContaining({ faceId: 'edge-a' })],
    groups: [expect.objectContaining({ groupId: 'g1', commitIndex: 19 })],
    federation: expect.objectContaining({ nodeId: 'node-1', selfRoot: 'root-a', lsn: 19 }),
    queue: { depth: 0, inFlight: 1, rejected: 0 },
    positions: { g1: 19 },
  },
  'C-03': { 'listen.port': 7_001 },
  'C-04': { applied: false, rejected: [], restartRequired: [] },
  'C-05': { type: 'object', properties: { 'listen.port': { type: 'number' } } },
  'C-06': [expect.objectContaining({ faceId: 'edge-a', codec: 'frame' })],
  'C-07': { faceId: 'edge-a', maxObservedInFlight: 3, queueDepth: 0, upstreamErrors: 1 },
  'C-08': { drained: true, inFlight: 0, queueDepth: 0 },
  'C-09': { oldPid: 4_242, newPid: 4_243, port: 7_001 },
  'C-10': { applied: true },
  'C-11': [expect.objectContaining({ groupId: 'g1', replicas: ['n1', 'n2', 'n3'] })],
  'C-12': expect.objectContaining({ groupId: 'g1', replicas: [expect.objectContaining({ replicaId: 'n1' })] }),
  'C-13': { leaderId: 'n1', leaderPort: 7_101, term: 4, partitioned: false },
  'C-14': [expect.objectContaining({ nodeId: 'n1', role: 'leader' })],
  'C-15': { taken: true, bytes: 4_096, term: 3, appliedIndex: 18, boundaryGroupId: 'g1' },
  'C-16': { g1: 19, g2: 7 },
  'C-17': { partitionId: 'p1', applied: true, detail: 'cut 1 link on group g1' },
  'C-18': { removed: true },
  'C-19': {
    detail: null,
    linearizable: false,
    fuzzyValid: true,
    negativeCase: { detected: true, detail: 'known-bad history rejected' },
  },
  'C-20': { version: 3, corruptRejected: true, detail: 'checksum mismatch rejected' },
  'C-21': { failed: 1, maxObservedInFlight: 64, distinctIndices: 1_000 },
  'C-22': { perCommitCompleted: 200, checkpointCompleted: 5, elapsedMs: 1_200 },
  'C-23': expect.objectContaining({ nodeId: 'node-1', dc: 'dc-a', selfRoot: 'root-a', lsn: 19 }),
  'C-24': [expect.objectContaining({ peerId: 'dc-b', backlog: 1, root: 'root-b' })],
  'C-25': {
    swept: true,
    peersAsked: 1,
    answered: 1,
    bucketsPushed: 2,
    entriesPushed: 3,
    selfRoot: 'root-a',
    elapsedMs: 4,
  },
  'C-26': expect.objectContaining({
    comparedKeys: 42,
    divergedBuckets: ['0101'],
    divergedKeys: [expect.objectContaining({ kind: 'value' })],
    agreed: false,
  }),
  'C-27': expect.arrayContaining([expect.objectContaining({ code: 'E_QUORUM_LOST', retryable: true })]),
  'C-29': {
    events: [
      expect.objectContaining({ actor: 'ops', tenant: 'acme', result: 'success' }),
      expect.objectContaining({ actor: 'bot', tenant: 'other', result: 'denied' }),
    ],
    nextCursor: null,
  },
  'C-30': [],
  'C-31': { applied: true },
  'C-32': { 'tenant-a': { concurrency: 8, rows: 1_000, bytes: 10_000 } },
  'C-33': { applied: true },
  'C-34': { runId: 'run-1' },
  'C-35': {
    runId: 'run-1',
    status: 'complete',
    assertions: [{ name: 'linearizable', passed: true, detail: '' }],
    passed: 1,
    failed: 0,
    allGreen: true,
    metrics: { p99Ms: 3 },
  },
  'C-36': expect.arrayContaining([expect.objectContaining({ name: '@agentix-e/db-extension' })]),
  'C-37': [
    expect.objectContaining({
      contractId: 'db-node.host',
      declaredBy: ['@agentix-e/db-node'],
      implementations: [expect.objectContaining({ implId: 'health.sqlvec' })],
    }),
  ],
  'C-38': [expect.objectContaining({ extensionId: 'vector-search', verdict: 'accepted', reason: null })],
  'C-39': [expect.objectContaining({ token: 'health.probe', implId: 'health.sqlvec', effectivePriority: 5 })],
  'C-40': {
    decisions: [expect.objectContaining({ decisionId: '0123456789abcdef', reason: 'only-candidate' })],
    nextCursor: '1',
    dropped: 0,
  },
  'C-41': [expect.objectContaining({ token: 'health.probe', lookups: 3, refusals: 0 })],
  'C-42': [expect.objectContaining({ code: 'E_CONTRACT_DECLARATION_CONFLICT', subject: 'db-node.host' })],
  'C-43': [
    {
      tenantId: 'acme',
      status: 'active',
      attributes: { tier: 'gold', region: 'eu' },
      metrics: { queries: 12, storage_bytes: 2_048 },
      resourceCount: 2,
    },
    {
      tenantId: 'beta',
      status: 'suspended',
      attributes: { tier: 'free' },
      metrics: { queries: 0 },
      resourceCount: 0,
    },
  ],
  'C-44': {
    tenantId: 'acme',
    status: 'active',
    attributes: { tier: 'gold', region: 'eu' },
    metrics: { queries: 12, storage_bytes: 2_048 },
    resources: [
      {
        resourceId: 'table.orders',
        type: 'novadb.table',
        status: 'ready',
        attributes: { pii: true, owner: 'ops' },
        metrics: { rows: 10, bytes: 100 },
      },
      {
        resourceId: 'llm.default',
        type: 'novadb.extension.llm',
        status: 'degraded',
        attributes: { provider: 'llm' },
        metrics: { errors: 2 },
      },
    ],
  },
  'C-45': [
    {
      resourceId: 'table.orders',
      type: 'novadb.table',
      status: 'ready',
      attributes: { pii: true, owner: 'ops' },
      metrics: { rows: 10, bytes: 100 },
    },
    {
      resourceId: 'llm.default',
      type: 'novadb.extension.llm',
      status: 'degraded',
      attributes: { provider: 'llm' },
      metrics: { errors: 2 },
    },
  ],
  'C-46': {
    resourceId: 'table.orders',
    type: 'novadb.table',
    status: 'ready',
    attributes: { pii: true, owner: 'ops' },
    metrics: { rows: 10, bytes: 100 },
  },
  'C-47': {
    slotId: 'billing',
    fromVersion: '1.0.0',
    toVersion: '2.0.0',
    loaded: true,
    retired: false,
    phase: 'retiring',
    pendingVersion: '1.0.0',
    reason: 'E_EXTENSION_RETIRE_TIMEOUT',
  },
  'C-48': { slotId: 'billing', rolledBack: true, fromVersion: '2.0.0', toVersion: '1.0.0' },
  'C-49': upgradeStatusOf('plan-1'),
  'C-50': upgradeStatusOf('plan-1'),
  'C-51': upgradeStatusOf('plan-1'),
  'C-52': upgradeStatusOf('plan-1'),
  'C-53': upgradeStatusOf('plan-1'),
  'C-54': [LIFECYCLE_SNAPSHOT],
  'C-55': LIFECYCLE_SNAPSHOT,
  'C-56': LIFECYCLE_SNAPSHOT,
  'C-57': LIFECYCLE_SNAPSHOT,
  'C-58': LIFECYCLE_SNAPSHOT,
  'C-59': LIFECYCLE_SNAPSHOT,
  'C-60': LIFECYCLE_SNAPSHOT,
  'C-61': LIFECYCLE_SNAPSHOT,
  'C-62': LIFECYCLE_SNAPSHOT,
  'C-63': LIFECYCLE_ROLLING_RESULT,
  'C-64': [LIFECYCLE_VERDICT],
  'C-65': LIFECYCLE_VERDICT,
  'C-66': LIFECYCLE_VERDICT,
};

/** The request body each endpoint needs to reach its answer. */
const BODIES: Readonly<Record<string, unknown>> = {
  'C-04': { patch: { 'listen.port': 7_002 }, dryRun: true },
  'C-08': { timeoutMs: 500 },
  'C-15': { groupId: 'g1' },
  'C-17': { groupId: 'g1', targets: ['n2'], durationMs: 1_000 },
  'C-19': { history: [{ op: 'write', key: 'k', value: 1 }], negative: [{ op: 'read', key: 'k', value: 2 }] },
  'C-21': { operations: 1_000, concurrency: 64 },
  'C-22': { commits: 200, checkpoints: 5 },
  'C-26': { left: 'dc-a', right: 'dc-b' },
  'C-31': { columns: ['id', 'total'], policy: { rowFilter: 'tenant = current' } },
  'C-33': { concurrency: 4, rows: 500, bytes: 5_000 },
  'C-34': { suite: 'linearizability', seed: 7 },
  'C-47': { version: '2.0.0', retireTimeoutMs: 0 },
  'C-49': {
    id: 'plan-1',
    name: 'rollout',
    targetVersion: '2.0.0',
    nodes: ['n1', 'n2'],
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: ['node_health'],
  },
  'C-56': {
    version: '2.0.0',
    packageName: '@agentix-e/billing',
    registry: 'primary',
    entry: 'dist/index.js',
  },
  'C-57': { version: '2.0.0' },
  'C-58': { version: '2.0.0' },
  'C-59': { version: '2.0.0' },
  'C-60': { version: '2.0.0' },
  'C-61': { version: '2.0.0' },
  'C-62': { version: '2.0.0' },
  'C-63': {
    version: '2.0.0',
    nodes: ['node-1', 'node-2'],
    policy: 'quorum',
    packageName: '@agentix-e/billing',
    registry: 'primary',
    entry: 'dist/index.js',
  },
  'C-66': { nodeId: 'node-1', ok: true, reason: 'looks good' },
};

describe('every endpoint, answered through the listener', () => {
  it('covers the contract exactly: three listener built-ins and sixty-three host ports', () => {
    const ids = CONTROL_ROUTES.map((route) => route.id);
    expect(Object.keys(CONTROL_CAPABILITIES).sort()).toEqual(
      ids.filter((id) => !['C-01', 'C-28', 'C-36'].includes(id)).sort(),
    );
    expect(ids).toHaveLength(66);
  });

  it('answers all sixty-six with the fields the contract promises', async () => {
    const observed: Observed = {};
    const server = await listening({
      port: 0,
      capabilities: fullHost(observed),
      authorize: () => ['read', 'admin', 'audit'],
      superAdmin: SUPER_ADMIN,
      principal: () => 'root',
      metrics: () => ({ points: [], capturedAt: 0 }),
    });

    for (const route of CONTROL_ROUTES) {
      const body = BODIES[route.id];
      const answer = await call(server.port!, {
        method: route.method,
        path: pathOf(route),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(`${route.id} ${answer.status}`).toBe(`${route.id} 200`);
      if (route.id === 'C-28') {
        expect(String(answer.headers['content-type']).startsWith('text/plain')).toBe(true);
      } else {
        expect(answer.json).toEqual(EXPECTED[route.id]);
      }
    }
  });

  it('applies the documented defaults when an optional field is omitted', async () => {
    const observed: Observed = {};
    const server = await listening({
      port: 0,
      capabilities: fullHost(observed),
      authorize: () => ['read', 'admin', 'audit'],
    });

    const drain = await call(server.port!, { method: 'POST', path: '/control/faces/edge-a/drain' });
    expect(drain.status).toBe(200);
    expect(observed.drainTimeout).toBeUndefined();

    const checkpoint = await call(server.port!, { method: 'POST', path: '/control/cluster/checkpoint' });
    expect(checkpoint.json).toEqual({ taken: true, bytes: 4_096, term: 3, appliedIndex: 19, boundaryGroupId: 'g1' });

    const partition = await call(server.port!, {
      method: 'POST',
      path: '/control/cluster/partitions',
      body: '{"groupId":"g1","targets":["n2"]}',
    });
    expect(partition.status).toBe(200);
    expect(observed.partition).toEqual({ groupId: 'g1', targets: ['n2'] });

    const linearizable = await call(server.port!, {
      method: 'POST',
      path: '/control/cluster/verify/linearizability',
      body: '{"history":[]}',
    });
    expect(linearizable.status).toBe(200);
    expect(linearizable.json).toMatchObject({ linearizable: true, negativeCase: { detected: false } });

    const burst = await call(server.port!, { method: 'POST', path: '/control/cluster/verify/burst' });
    expect(burst.status).toBe(200);
    expect(observed.burst).toEqual({ operations: 1_000, concurrency: 64 });

    const persistence = await call(server.port!, { method: 'POST', path: '/control/cluster/verify/persistence' });
    expect(persistence.status).toBe(200);
    expect(observed.persistence).toEqual({ commits: 200, checkpoints: 5 });

    const experiment = await call(server.port!, { method: 'POST', path: '/control/verify/experiments' });
    expect(experiment.status).toBe(200);
    expect(observed.experiment).toEqual({});
  });

  it('passes path parameters, query parameters and bodies to the port intact', async () => {
    const observed: Observed = {};
    const server = await listening({
      port: 0,
      capabilities: fullHost(observed),
      authorize: () => ['read', 'admin', 'audit'],
      superAdmin: SUPER_ADMIN,
      principal: ROOT_PRINCIPAL,
    });

    await call(server.port!, { method: 'POST', path: '/control/faces/edge-a/drain', body: '{"timeoutMs":750}' });
    expect(observed.drainTimeout).toBe(750);

    await call(server.port!, {
      method: 'PUT',
      path: '/control/config',
      body: '{"patch":{"a":1},"dryRun":false}',
    });
    expect(observed.patch).toEqual({ a: 1 });
    expect(observed.dryRun).toBe(false);

    await call(server.port!, {
      method: 'POST',
      path: '/control/cluster/partitions',
      body: '{"groupId":"g1","targets":["n2","n3"],"durationMs":250}',
    });
    expect(observed.partition).toEqual({ groupId: 'g1', targets: ['n2', 'n3'], durationMs: 250 });

    await call(server.port!, {
      method: 'PUT',
      path: '/control/policies/views/orders',
      body: '{"columns":["id"],"policy":{"rowFilter":"x"}}',
    });
    expect(observed.view).toEqual({ viewId: 'orders', columns: ['id'], policy: { rowFilter: 'x' } });

    await call(server.port!, {
      method: 'PUT',
      path: '/control/quotas/tenant-b',
      body: '{"concurrency":2,"rows":10,"bytes":20}',
    });
    expect(observed.quota).toEqual(['tenant-b', { concurrency: 2, rows: 10, bytes: 20 }]);

    const audit = await call(server.port!, { path: '/control/audit/events?tenant=acme&limit=1' });
    expect(audit.status).toBe(200);
    expect(audit.json).toEqual({ events: [expect.objectContaining({ tenant: 'acme' })], nextCursor: null });

    const paged = await call(server.port!, { path: '/control/audit/events?cursor=0&limit=1' });
    expect(paged.status).toBe(200);
    expect(paged.json).toEqual({ events: [expect.objectContaining({ actor: 'ops' })], nextCursor: '1' });

    // A query string whose segments are not all `name=value`, which must be
    // decoded rather than dropped.
    const spaced = await call(server.port!, { path: '/control/audit/events?tenant=a%20b&&flag' });
    expect(spaced.status).toBe(200);

    await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/billing/upgrade',
      body: '{"version":"2.0.0","retireTimeoutMs":250}',
    });
    expect(observed.extensionUpgrade).toEqual({
      slotId: 'billing',
      request: { version: '2.0.0', retireTimeoutMs: 250 },
    });

    await call(server.port!, { method: 'POST', path: '/control/extensions/billing/rollback' });
    expect(observed.extensionRollback).toBe('billing');

    await call(server.port!, {
      method: 'POST',
      path: '/control/upgrades',
      body: JSON.stringify({
        id: 'plan-1',
        name: 'rollout',
        targetVersion: '2.0.0',
        nodes: ['n1', 'n2'],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
        healthCheckNames: ['node_health'],
        batchSize: 1,
        maxDurationMs: 5_000,
        allowInfeasible: true,
      }),
    });
    expect(observed.plan).toMatchObject({
      id: 'plan-1',
      nodes: ['n1', 'n2'],
      batchSize: 1,
      maxDurationMs: 5_000,
      allowInfeasible: true,
    });

    await call(server.port!, { method: 'POST', path: '/control/upgrades/plan-1/pause' });
    expect(observed.upgradeAction).toBe('pause');
    await call(server.port!, { method: 'POST', path: '/control/upgrades/plan-1/resume' });
    expect(observed.upgradeAction).toBe('resume');
    await call(server.port!, { method: 'POST', path: '/control/upgrades/plan-1/rollback' });
    expect(observed.upgradeAction).toBe('rollback');

    await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/billing/install',
      body: JSON.stringify({
        version: '2.0.0',
        packageName: '@agentix-e/billing',
        registry: 'primary',
        entry: 'dist/index.js',
      }),
    });
    expect(observed.lifecycleInstall).toEqual({
      slotId: 'billing',
      request: {
        version: '2.0.0',
        packageName: '@agentix-e/billing',
        registry: 'primary',
        entry: 'dist/index.js',
      },
    });

    await call(server.port!, { method: 'POST', path: '/control/extensions/billing/restart' });
    expect(observed.lifecycleAction).toEqual({ action: 'restart', slotId: 'billing' });
    await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/billing/restart',
      body: '{"version":"1.0.0"}',
    });
    expect(observed.lifecycleAction).toEqual({ action: 'restart', slotId: 'billing', version: '1.0.0' });
    await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/billing/load',
      body: '{"version":"2.0.0"}',
    });
    expect(observed.lifecycleAction).toEqual({ action: 'load', slotId: 'billing', version: '2.0.0' });

    await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/billing/rolling-update',
      body: JSON.stringify({
        version: '2.0.0',
        nodes: ['node-1', 'node-2'],
        policy: 'quorum',
        registry: 'primary',
      }),
    });
    expect(observed.lifecycleRolling).toEqual({
      slotId: 'billing',
      request: { version: '2.0.0', nodes: ['node-1', 'node-2'], policy: 'quorum', registry: 'primary' },
    });

    await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/billing/rollouts/2.0.0/report',
      body: '{"nodeId":"node-1","ok":false,"reason":"bad"}',
    });
    expect(observed.lifecycleReport).toEqual({
      slotId: 'billing',
      version: '2.0.0',
      report: { nodeId: 'node-1', ok: false, reason: 'bad' },
    });
  });
});

describe('what the surface does when a capability is absent', () => {
  it('refuses every port-backed endpoint by naming the callback the host did not supply', async () => {
    const server = await listening({
      port: 0,
      capabilities: {},
      authorize: () => ['read', 'admin', 'audit'],
      superAdmin: SUPER_ADMIN,
      principal: ROOT_PRINCIPAL,
    });

    for (const route of CONTROL_ROUTES) {
      const capability = CONTROL_CAPABILITIES[route.id];
      if (capability === undefined) continue;
      const answer = await call(server.port!, {
        method: route.method,
        path: pathOf(route),
        ...(BODIES[route.id] === undefined ? {} : { body: JSON.stringify(BODIES[route.id]) }),
      });
      expect(`${route.id} ${answer.status}`).toBe(`${route.id} 501`);
      expect(answer.headers['content-type']).toBe('application/problem+json; charset=utf-8');
      expect(answer.json).toMatchObject({ code: 'E_CAPABILITY_GAP' });
      expect(String((answer.json as { detail: string }).detail)).toContain(`\`${capability}\``);
    }
  });

  it('refuses a port object whose member is missing, rather than treating the port as a promise', async () => {
    const server = await listening({
      port: 0,
      capabilities: { faces: { list: () => [] } },
      authorize: () => ['read', 'admin', 'audit'],
    });

    const listed = await call(server.port!, { path: '/control/faces' });
    expect(listed.status).toBe(200);

    const drained = await call(server.port!, { method: 'POST', path: '/control/faces/edge-a/drain' });
    expect(drained.status).toBe(501);
    expect((drained.json as { detail: string }).detail).toContain('`faces.drain`');
  });

  it('answers a resource that does not exist with 404, not an empty document', async () => {
    const server = await listening({
      port: 0,
      capabilities: fullHost({}),
      authorize: () => ['read', 'admin', 'audit'],
      superAdmin: SUPER_ADMIN,
      principal: ROOT_PRINCIPAL,
    });

    const face = await call(server.port!, { path: '/control/faces/nope' });
    expect(face.status).toBe(404);
    expect(face.json).toMatchObject({ code: 'E_NOT_FOUND', detail: expect.stringContaining('nope') });

    const group = await call(server.port!, { path: '/control/cluster/groups/nope' });
    expect(group.status).toBe(404);

    const leader = await call(server.port!, { path: '/control/cluster/groups/nope/leader' });
    expect(leader.status).toBe(404);

    const partition = await call(server.port!, { method: 'DELETE', path: '/control/cluster/partitions/nope' });
    expect(partition.status).toBe(404);

    // A forced checkpoint of a group this node does not own is absence, not a
    // report of zero bytes — an operator reading "checkpointed 0" would only
    // learn otherwise during a recovery.
    const checkpoint = await call(server.port!, {
      method: 'POST',
      path: '/control/cluster/checkpoint',
      body: '{"groupId":"g9"}',
    });
    expect(checkpoint.status).toBe(404);
    expect(checkpoint.json).toMatchObject({ detail: expect.stringContaining('g9') });

    const run = await call(server.port!, { path: '/control/verify/experiments/nope' });
    expect(run.status).toBe(404);

    const extension = await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/nope/upgrade',
      body: '{"version":"2.0.0"}',
    });
    expect(extension.status).toBe(404);
    expect(extension.json).toMatchObject({ detail: expect.stringContaining('nope') });

    const extensionRollback = await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/nope/rollback',
    });
    expect(extensionRollback.status).toBe(404);

    const plan = await call(server.port!, { path: '/control/upgrades/nope' });
    expect(plan.status).toBe(404);
    expect(plan.json).toMatchObject({ detail: expect.stringContaining('nope') });

    const lifecycleSlot = await call(server.port!, { path: '/control/extensions/nope' });
    expect(lifecycleSlot.status).toBe(404);
    expect(lifecycleSlot.json).toMatchObject({ code: 'E_NOT_FOUND', detail: expect.stringContaining('nope') });

    const lifecycleLoad = await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/nope/load',
      body: '{"version":"2.0.0"}',
    });
    expect(lifecycleLoad.status).toBe(404);

    const lifecycleRolling = await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/nope/rolling-update',
      body: '{"version":"2.0.0","nodes":["node-1"]}',
    });
    expect(lifecycleRolling.status).toBe(404);

    const lifecycleRollouts = await call(server.port!, { path: '/control/extensions/nope/rollouts' });
    expect(lifecycleRollouts.status).toBe(404);

    const lifecycleRollout = await call(server.port!, { path: '/control/extensions/billing/rollouts/9.9.9' });
    expect(lifecycleRollout.status).toBe(404);
    expect(lifecycleRollout.json).toMatchObject({
      code: 'E_NOT_FOUND',
      detail: expect.stringContaining('billing@9.9.9'),
    });

    const lifecycleReport = await call(server.port!, {
      method: 'POST',
      path: '/control/extensions/billing/rollouts/9.9.9/report',
      body: '{"nodeId":"node-1","ok":true}',
    });
    expect(lifecycleReport.status).toBe(404);
  });
});

describe('what the surface does with a malformed request', () => {
  const cases: readonly {
    readonly name: string;
    readonly method: string;
    readonly path: string;
    readonly body?: string;
  }[] = [
    { name: 'no body where one is required', method: 'PUT', path: '/control/config' },
    { name: 'a body that is not an object', method: 'PUT', path: '/control/config', body: '[]' },
    { name: 'a patch that is not an object', method: 'PUT', path: '/control/config', body: '{"patch":[]}' },
    { name: 'a dryRun that is not a boolean', method: 'PUT', path: '/control/config', body: '{"patch":{},"dryRun":1}' },
    {
      name: 'a drain timeout that is not a number',
      method: 'POST',
      path: '/control/faces/edge-a/drain',
      body: '{"timeoutMs":-1}',
    },
    {
      name: 'a checkpoint groupId that is not a string',
      method: 'POST',
      path: '/control/cluster/checkpoint',
      body: '{"groupId":7}',
    },
    {
      name: 'a partition without a group',
      method: 'POST',
      path: '/control/cluster/partitions',
      body: '{"targets":["n2"]}',
    },
    {
      name: 'a partition with an empty group',
      method: 'POST',
      path: '/control/cluster/partitions',
      body: '{"groupId":"","targets":["n2"]}',
    },
    {
      name: 'a partition with an empty target',
      method: 'POST',
      path: '/control/cluster/partitions',
      body: '{"groupId":"g1","targets":[""]}',
    },
    {
      name: 'a partition with empty targets',
      method: 'POST',
      path: '/control/cluster/partitions',
      body: '{"groupId":"g1","targets":[]}',
    },
    {
      name: 'a partition with a negative duration',
      method: 'POST',
      path: '/control/cluster/partitions',
      body: '{"groupId":"g1","targets":["n2"],"durationMs":-1}',
    },
    {
      name: 'a history that is not an array',
      method: 'POST',
      path: '/control/cluster/verify/linearizability',
      body: '{"history":{}}',
    },
    {
      name: 'a negative case that is not an array',
      method: 'POST',
      path: '/control/cluster/verify/linearizability',
      body: '{"history":[],"negative":{}}',
    },
    {
      name: 'a burst size that is not an integer',
      method: 'POST',
      path: '/control/cluster/verify/burst',
      body: '{"operations":1.5}',
    },
    {
      name: 'a burst concurrency of zero',
      method: 'POST',
      path: '/control/cluster/verify/burst',
      body: '{"concurrency":0}',
    },
    {
      name: 'a persistence count that is a string',
      method: 'POST',
      path: '/control/cluster/verify/persistence',
      body: '{"commits":"many"}',
    },
    {
      name: 'a checkpoint count that is negative',
      method: 'POST',
      path: '/control/cluster/verify/persistence',
      body: '{"commits":10,"checkpoints":-1}',
    },
    {
      name: 'a convergence request with one side',
      method: 'POST',
      path: '/control/federation/verify/convergence',
      body: '{"left":"dc-a"}',
    },
    {
      name: 'a convergence request with a missing left side',
      method: 'POST',
      path: '/control/federation/verify/convergence',
      body: '{"left":"","right":"dc-b"}',
    },
    {
      name: 'a convergence request with an empty right side',
      method: 'POST',
      path: '/control/federation/verify/convergence',
      body: '{"left":"dc-a","right":""}',
    },
    { name: 'a policy without columns', method: 'PUT', path: '/control/policies/views/orders', body: '{"policy":{}}' },
    {
      name: 'a policy that is not an object',
      method: 'PUT',
      path: '/control/policies/views/orders',
      body: '{"columns":["id"],"policy":[]}',
    },
    {
      name: 'quota limits with a missing field',
      method: 'PUT',
      path: '/control/quotas/tenant-a',
      body: '{"concurrency":1,"rows":2}',
    },
    {
      name: 'a quota limit that is negative',
      method: 'PUT',
      path: '/control/quotas/tenant-a',
      body: '{"concurrency":-1,"rows":2,"bytes":3}',
    },
    {
      name: 'a quota row limit that is a string',
      method: 'PUT',
      path: '/control/quotas/tenant-a',
      body: '{"concurrency":1,"rows":"x","bytes":3}',
    },
    {
      name: 'a quota byte limit that is a string',
      method: 'PUT',
      path: '/control/quotas/tenant-a',
      body: '{"concurrency":1,"rows":2,"bytes":"x"}',
    },
    {
      name: 'an experiment suite that is not a string',
      method: 'POST',
      path: '/control/verify/experiments',
      body: '{"suite":7}',
    },
    {
      name: 'an experiment seed that is not an integer',
      method: 'POST',
      path: '/control/verify/experiments',
      body: '{"seed":1.5}',
    },
    { name: 'an extension upgrade without a body', method: 'POST', path: '/control/extensions/billing/upgrade' },
    {
      name: 'an extension upgrade without a version',
      method: 'POST',
      path: '/control/extensions/billing/upgrade',
      body: '{}',
    },
    {
      name: 'an extension upgrade timeout that is negative',
      method: 'POST',
      path: '/control/extensions/billing/upgrade',
      body: '{"version":"2.0.0","retireTimeoutMs":-1}',
    },
    { name: 'an upgrade plan without a body', method: 'POST', path: '/control/upgrades' },
    {
      name: 'an upgrade plan without an id',
      method: 'POST',
      path: '/control/upgrades',
      body: '{"name":"r","targetVersion":"2.0.0","nodes":["n1"],"batchStrategy":"one_by_one","rollbackTrigger":"manual_only","healthCheckNames":["node_health"]}',
    },
    {
      name: 'an upgrade plan with no nodes',
      method: 'POST',
      path: '/control/upgrades',
      body: '{"id":"p","name":"r","targetVersion":"2.0.0","nodes":[],"batchStrategy":"one_by_one","rollbackTrigger":"manual_only","healthCheckNames":["node_health"]}',
    },
    {
      name: 'an upgrade plan with a non-boolean allowInfeasible',
      method: 'POST',
      path: '/control/upgrades',
      body: '{"id":"p","name":"r","targetVersion":"2.0.0","nodes":["n1"],"batchStrategy":"one_by_one","rollbackTrigger":"manual_only","healthCheckNames":["node_health"],"allowInfeasible":"yes"}',
    },
    { name: 'an extension install without a body', method: 'POST', path: '/control/extensions/billing/install' },
    {
      name: 'an extension install without a version',
      method: 'POST',
      path: '/control/extensions/billing/install',
      body: '{"packageName":"@agentix-e/billing"}',
    },
    {
      name: 'an extension install with a non-string registry',
      method: 'POST',
      path: '/control/extensions/billing/install',
      body: '{"version":"2.0.0","registry":7}',
    },
    { name: 'an extension load without a body', method: 'POST', path: '/control/extensions/billing/load' },
    {
      name: 'an extension load with an empty version',
      method: 'POST',
      path: '/control/extensions/billing/load',
      body: '{"version":""}',
    },
    {
      name: 'an extension restart whose body is an array',
      method: 'POST',
      path: '/control/extensions/billing/restart',
      body: '[]',
    },
    {
      name: 'an extension restart with a non-string version',
      method: 'POST',
      path: '/control/extensions/billing/restart',
      body: '{"version":2}',
    },
    {
      name: 'an extension rolling update without a body',
      method: 'POST',
      path: '/control/extensions/billing/rolling-update',
    },
    {
      name: 'an extension rolling update without a version',
      method: 'POST',
      path: '/control/extensions/billing/rolling-update',
      body: '{"nodes":["node-1"]}',
    },
    {
      name: 'an extension rolling update without nodes',
      method: 'POST',
      path: '/control/extensions/billing/rolling-update',
      body: '{"version":"2.0.0"}',
    },
    {
      name: 'an extension rolling update with an empty node',
      method: 'POST',
      path: '/control/extensions/billing/rolling-update',
      body: '{"version":"2.0.0","nodes":[""]}',
    },
    {
      name: 'an extension rolling update with an unknown policy',
      method: 'POST',
      path: '/control/extensions/billing/rolling-update',
      body: '{"version":"2.0.0","nodes":["node-1"],"policy":"most"}',
    },
    {
      name: 'an extension rolling update with a non-string entry',
      method: 'POST',
      path: '/control/extensions/billing/rolling-update',
      body: '{"version":"2.0.0","nodes":["node-1"],"entry":7}',
    },
    {
      name: 'a rollout report without a body',
      method: 'POST',
      path: '/control/extensions/billing/rollouts/2.0.0/report',
    },
    {
      name: 'a rollout report without a node',
      method: 'POST',
      path: '/control/extensions/billing/rollouts/2.0.0/report',
      body: '{"ok":true}',
    },
    {
      name: 'a rollout report whose ok is not a boolean',
      method: 'POST',
      path: '/control/extensions/billing/rollouts/2.0.0/report',
      body: '{"nodeId":"node-1","ok":"yes"}',
    },
    {
      name: 'a rollout report with a non-string reason',
      method: 'POST',
      path: '/control/extensions/billing/rollouts/2.0.0/report',
      body: '{"nodeId":"node-1","ok":false,"reason":7}',
    },
    { name: 'an audit limit that is not a number', method: 'GET', path: '/control/audit/events?limit=lots' },
    { name: 'an audit cursor that is empty', method: 'GET', path: '/control/audit/events?cursor=' },
    { name: 'an audit tenant that is empty', method: 'GET', path: '/control/audit/events?tenant=' },
    { name: 'a malformed query escape', method: 'GET', path: '/control/audit/events?tenant=%zz' },
  ];

  for (const testCase of cases) {
    it(`refuses ${testCase.name} with 400`, async () => {
      const server = await listening({
        port: 0,
        capabilities: fullHost({}),
        authorize: () => ['read', 'admin', 'audit'],
        superAdmin: SUPER_ADMIN,
        principal: ROOT_PRINCIPAL,
      });

      const answer = await call(server.port!, {
        method: testCase.method,
        path: testCase.path,
        ...(testCase.body === undefined ? {} : { body: testCase.body }),
      });

      expect(answer.status).toBe(400);
      expect(answer.headers['content-type']).toBe('application/problem+json; charset=utf-8');
      expect(answer.json).toMatchObject({ code: 'E_PROTOCOL', status: 400 });
    });
  }
});

describe('the surface when it is called without the listener', () => {
  /** The endpoints whose handler reads a path parameter. */
  const WITH_PARAMETER = new Set([
    'C-07',
    'C-08',
    'C-09',
    'C-10',
    'C-12',
    'C-13',
    'C-18',
    'C-31',
    'C-33',
    'C-35',
    'C-47',
    'C-48',
    'C-50',
    'C-51',
    'C-52',
    'C-53',
    'C-55',
    'C-56',
    'C-57',
    'C-58',
    'C-59',
    'C-60',
    'C-61',
    'C-62',
    'C-63',
    'C-64',
    'C-65',
    'C-66',
  ]);

  /** The endpoints whose handler reads a request body. */
  const WITH_BODY = new Set([
    'C-04',
    'C-08',
    'C-15',
    'C-17',
    'C-19',
    'C-21',
    'C-22',
    'C-26',
    'C-31',
    'C-33',
    'C-34',
    'C-47',
    'C-49',
    'C-56',
    'C-57',
    'C-58',
    'C-59',
    'C-60',
    'C-61',
    'C-62',
    'C-63',
    'C-66',
  ]);

  const handlers = buildControlHandlers(fullHost({}));

  function context(id: string, params: Record<string, string>, body: unknown): ControlRequestContext {
    return {
      route: CONTROL_ROUTES.find((route) => route.id === id)!,
      params,
      query: {},
      body,
      peer: { authenticated: true, subject: null },
    };
  }

  function handlerOf(id: string): ControlHandler {
    return handlers[id]!;
  }

  it('refuses every endpoint whose path parameter is absent, instead of passing undefined to a port', async () => {
    for (const id of WITH_PARAMETER) {
      const answer = await handlerOf(id)(context(id, {}, undefined));
      expect(`${id} ${answer.status}`).toBe(`${id} 400`);
      expect(answer.body).toMatchObject({ code: 'E_PROTOCOL', detail: expect.stringContaining('path parameter') });
    }
  });

  it('refuses every endpoint whose body is not an object, before the body reaches a port', async () => {
    for (const id of WITH_BODY) {
      const answer = await handlerOf(id)(context(id, PARAMS, []));
      expect(`${id} ${answer.status}`).toBe(`${id} 400`);
      expect(answer.body).toMatchObject({ code: 'E_PROTOCOL', detail: expect.stringContaining('JSON object') });
    }
  });
});

describe('the adapters over this package’s own subsystems', () => {
  it('reads and patches the real configuration watcher', async () => {
    const watcher = new ConfigWatcher();
    watcher.registerSchema({ 'listen.port': { type: 'number', required: true } });
    await watcher.set('listen.port', 7_001);

    const port = configWatcherPort(watcher, {
      schema: () => ({ type: 'object' }),
      restartRequired: (keys) => keys.filter((key) => key === 'listen.port'),
    });
    const server = await listening({
      port: 0,
      capabilities: { config: port },
      authorize: () => ['read', 'admin'],
    });

    const read = await call(server.port!, { path: '/control/config' });
    expect(read.json).toEqual({ 'listen.port': 7_001 });

    const schema = await call(server.port!, { path: '/control/config/schema' });
    expect(schema.json).toEqual({ type: 'object' });

    const rejected = await call(server.port!, {
      method: 'PUT',
      path: '/control/config',
      body: '{"patch":{"listen.port":"not-a-number"}}',
    });
    expect(rejected.status).toBe(200);
    expect(rejected.json).toMatchObject({
      applied: false,
      rejected: [{ key: 'listen.port', reason: expect.stringContaining('listen.port') }],
      restartRequired: [],
    });

    const applied = await call(server.port!, {
      method: 'PUT',
      path: '/control/config',
      body: '{"patch":{"listen.port":7002}}',
    });
    expect(applied.json).toMatchObject({ applied: true, rejected: [], restartRequired: ['listen.port'] });
    expect(watcher.get<number>('listen.port')).toBe(7002);
  });
});
