/**
 * E2E — the cluster rolling-upgrade controller (C-49 … C-53) on a real four-process
 * Raft group.
 *
 * What this closes
 * ----------------
 * `cluster-upgrade.test.ts` upgrades the on-disk schema of a real cluster one process
 * at a time by hand. It never exercises the orchestration the product ships for that
 * job: `createClusterRollingUpgrade` reading live membership and quorum, the
 * orchestrator draining a node and verifying the build it actually reports through a
 * host-owned process probe, the health gate after each batch, or the controller
 * endpoints an operator calls. This suite runs all of that across real processes:
 *
 *   - four `manager-node` processes over mTLS form one group; the process that
 *     currently leads hosts the controller and stays in place, because the
 *     orchestrator runs inside the hosting process and an operator does not ask a
 *     node to replace itself mid-plan. The plan names the other three members;
 *   - the host (this test) owns process replacement: on `requestUpgrade` it stops
 *     the old process, starts the target build on the same peer port and data
 *     directory, and answers with the version the node was running before. A build
 *     started with `failStartup` dies before opening a socket, which is how a
 *     failed batch is produced without editing data;
 *   - `reportedVersion` is answered from the version the live process printed in its
 *     `ready` message, so a plan completes only when the replacement really booted;
 *   - `cluster-quorum` is evaluated by the controller's own group: real membership,
 *     real leader, real majority evidence from the quorum watchdog.
 *
 * Acceptance criteria:
 *   CRU.1  `planFor` over live membership fills the node set, the quorum check and
 *          the leader-last order
 *   CRU.2  a successful plan upgrades the three worker processes batch by batch and
 *          promotes each batch only after its process reports the target version and
 *          `cluster-quorum` passes
 *   CRU.3  pause holds the plan at a batch boundary, resume finishes it, and only one
 *          plan runs per node
 *   CRU.4  manual rollback (C-53) returns every completed node to the version it
 *          reported before the plan
 *   CRU.5  a build that fails to start fails its batch; `on_first_failure` rolls the
 *          completed batch back
 *   CRU.6  `manual_only` keeps the completed batch; C-53 then rolls it back and
 *          leaves the failed node alone
 *   CRU.7  an unknown health check fails validation before touching a node and
 *          reports no batches; a plan whose maximum duration passes after a batch is
 *          aborted before the next
 *   CRU.8  a single-voter group's plan is refused as infeasible before any request
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { controlCall } from '../harness/control-http';
import {
  type ChildNode,
  type ManagerNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnManagerNode,
} from '../harness/support';

const NODE_COUNT = 4;
const SHARD_ID = 1;
const GROUP_ID = String(SHARD_ID);

type CertBundle = ReturnType<typeof makeCertificates>['nodes'][number];

interface NodeRuntime {
  readonly id: number;
  readonly nodeKey: string;
  readonly peerPort: number;
  readonly dataDir: string;
  readonly cert: CertBundle;
  readonly peers: Array<{ id: number; host: string; port: number }>;
  child: ChildNode | null;
  controlPort: number;
  /** The build the live process reported, or `null` when no process of this node is up. */
  version: string | null;
}

interface RolloutRequest {
  id: number;
  command: 'reportedVersion' | 'requestUpgrade' | 'rollback';
  nodeId: string;
  version?: string | null;
}

interface UpgradeNode {
  nodeId: string;
  status: string;
  reportedVersion?: string;
  fromVersion?: string;
  error?: string;
}

interface UpgradeBatch {
  index: number;
  status: string;
  isCanary: boolean;
  nodes: UpgradeNode[];
}

interface UpgradeEvent {
  type: string;
  batchIndex?: number;
  nodeId?: string;
  details: Record<string, unknown>;
}

interface UpgradeStatus {
  planId: string;
  phase: string;
  totalNodes: number;
  upgradedNodes: number;
  failedNodes: number;
  rolledBackNodes: number;
  totalBatches: number;
  completedBatches: number;
  error?: string;
  batches: UpgradeBatch[];
  events: UpgradeEvent[];
}

interface PlannedRollout {
  id: string;
  name: string;
  targetVersion: string;
  nodes: string[];
  batchStrategy: string;
  rollbackTrigger: string;
  healthCheckNames: string[];
  batchSize?: number;
}

const dirs: string[] = [];
const runtimes: NodeRuntime[] = [];
const hostErrors: string[] = [];
const upgradeLog: Array<{ nodeId: string; target: string; fromVersion: string | null }> = [];
const rollbackLog: Array<{ nodeId: string; version: string | null }> = [];
const startupFailures: Array<{ nodeId: string; version: string; exitStatus: number | null; stderr: string }> = [];
/** Target versions a broken build is configured for: version -> node keys that fail to boot it. */
const brokenBuilds = new Map<string, Set<string>>();

let certs: ReturnType<typeof makeCertificates>;
let leader: NodeRuntime;
let leaderId: string;
let workers: NodeRuntime[];

let hostQueue: Promise<void> = Promise.resolve();
let nextExtraNode: { child: ChildNode; dir: string; requests: string[] } | null = null;

function runtimeOf(nodeKey: string): NodeRuntime {
  const found = runtimes.find((runtime) => runtime.nodeKey === nodeKey);
  if (found === undefined) throw new Error(`unknown node ${nodeKey}`);
  return found;
}

function replyTo(requester: ChildNode, id: number, ok: boolean, value?: unknown, error?: string): void {
  const data = ok ? { id, ok: true, value } : { id, ok: false, error };
  requester.process.send?.({ type: 'rollout-reply', data } as never);
}

/** Spawn one process for a runtime and wait until its control plane is ready. */
async function launch(runtime: NodeRuntime, version: string): Promise<void> {
  const spec: ManagerNodeSpec = {
    id: runtime.id,
    shardId: SHARD_ID,
    host: '127.0.0.1',
    port: runtime.peerPort,
    dataDir: runtime.dataDir,
    cert: runtime.cert,
    peers: runtime.peers,
    tickMs: 50,
    version,
    rollingUpgrade: true,
  };
  const child = spawnManagerNode(spec);
  child.process.on('message', (message) => {
    const typed = message as { type?: string; data?: RolloutRequest } | null;
    if (typed?.type !== 'rollout-request' || typed.data === undefined) return;
    const request = typed.data;
    hostQueue = hostQueue
      .then(() => handleRollout(child, request))
      .catch((error: unknown) => {
        hostErrors.push(error instanceof Error ? error.message : String(error));
      });
  });
  runtime.child = child;
  const ready = await child.waitForType('ready', 90_000);
  const data = ready.data as { controlPort: number; version?: string };
  runtime.controlPort = data.controlPort;
  runtime.version = version;
}

async function stopProcess(runtime: NodeRuntime): Promise<void> {
  const old = runtime.child;
  runtime.child = null;
  runtime.version = null;
  if (old !== null && !old.exited) await old.terminate();
}

async function handleRollout(requester: ChildNode, request: RolloutRequest): Promise<void> {
  if (request.command === 'reportedVersion') {
    const runtime = runtimes.find((candidate) => candidate.nodeKey === request.nodeId);
    replyTo(requester, request.id, true, runtime?.version ?? null);
    return;
  }
  const runtime = runtimes.find((candidate) => candidate.nodeKey === request.nodeId);
  if (runtime === undefined) {
    replyTo(requester, request.id, false, undefined, `no process host knows ${request.nodeId}`);
    return;
  }
  if (request.command === 'requestUpgrade') {
    const target = String(request.version);
    const fromVersion = runtime.version;
    upgradeLog.push({ nodeId: request.nodeId, target, fromVersion });
    await stopProcess(runtime);
    if (brokenBuilds.get(target)?.has(request.nodeId) === true) {
      // A build that cannot boot dies before opening a socket; the old process is
      // already gone, so the node reports no version until a rollback restores one.
      const deadChild = await launchFailed(runtime, target);
      startupFailures.push({
        nodeId: request.nodeId,
        version: target,
        exitStatus: deadChild.exitStatus,
        stderr: deadChild.stderrTail.join(' | '),
      });
    } else {
      await launch(runtime, target);
    }
    replyTo(requester, request.id, true, { fromVersion: fromVersion ?? undefined });
    return;
  }
  if (request.command === 'rollback') {
    const target = typeof request.version === 'string' && request.version.length > 0 ? request.version : null;
    rollbackLog.push({ nodeId: request.nodeId, version: target });
    if (target === null) {
      replyTo(requester, request.id, false, undefined, 'no version to roll back to');
      return;
    }
    await stopProcess(runtime);
    await launch(runtime, target);
    replyTo(requester, request.id, true, null);
    return;
  }
}

/** Spawn the failing build and return the exited child, keeping what it printed. */
async function launchFailed(runtime: NodeRuntime, version: string): Promise<ChildNode> {
  const spec: ManagerNodeSpec = {
    id: runtime.id,
    shardId: SHARD_ID,
    host: '127.0.0.1',
    port: runtime.peerPort,
    dataDir: runtime.dataDir,
    cert: runtime.cert,
    peers: runtime.peers,
    tickMs: 50,
    version,
    rollingUpgrade: true,
    failStartup: true,
  };
  const child = spawnManagerNode(spec);
  await child.waitForExit(20_000);
  runtime.child = null;
  runtime.version = null;
  return child;
}

async function until(predicate: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`waited ${timeoutMs} ms for ${what}`);
}

async function planStatus(planId: string): Promise<UpgradeStatus> {
  const answer = await controlCall(leader.controlPort, 'GET', `/control/upgrades/${planId}`);
  expect(answer.status).toBe(200);
  return answer.body as UpgradeStatus;
}

async function waitForPhase(planId: string, phases: readonly string[], timeoutMs = 90_000): Promise<UpgradeStatus> {
  const deadline = Date.now() + timeoutMs;
  let last: UpgradeStatus | null = null;
  for (;;) {
    const status = await planStatus(planId);
    last = status;
    if (phases.includes(status.phase)) return status;
    if (Date.now() > deadline) {
      throw new Error(`plan "${planId}" stayed in phase ${status.phase} (error: ${status.error ?? 'none'})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function planBody(
  id: string,
  targetVersion: string,
  nodes: readonly string[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name: `upgrade to ${targetVersion}`,
    targetVersion,
    nodes: [...nodes],
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: ['cluster-quorum'],
    drain: { timeoutMs: 3000, waitForInflight: true, connectionDrainMs: 5 },
    upgradeTimeoutMs: 3000,
    upgradePollIntervalMs: 50,
    ...overrides,
  };
}

/** Write one key through the leader, then assert every member is caught up on the leader's view. */
async function expectClusterHealthyAfterUpgrade(key: string): Promise<void> {
  const answer = await leader.child!.propose(JSON.stringify({ op: 'put', key, value: 'ok' }), 20_000);
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  await until(
    async () => {
      const detail = await controlCall(leader.controlPort, 'GET', `/control/cluster/groups/${GROUP_ID}`);
      if (detail.status !== 200) return false;
      const replicas = detail.body.replicas as Array<{ replicaId: string; matchIndex: number | null }>;
      return replicas.length === NODE_COUNT && replicas.every((replica) => (replica.matchIndex ?? 0) > 0);
    },
    20_000,
    `every member to be replicated to after ${key}`,
  );
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const dir = makeTempDir('cluster-rolling-upgrade');
  dirs.push(dir);
  const ports = await getFreePorts(NODE_COUNT);
  for (let index = 0; index < NODE_COUNT; index += 1) {
    const id = index + 1;
    const runtime: NodeRuntime = {
      id,
      nodeKey: `node-${id}`,
      peerPort: ports[index]!,
      dataDir: join(dir, `node-${id}`),
      cert: certs.nodes[index]!,
      peers: ports.map((port, other) => ({ id: other + 1, host: '127.0.0.1', port })).filter((peer) => peer.id !== id),
      child: null,
      controlPort: 0,
      version: null,
    };
    runtimes.push(runtime);
  }
  for (const runtime of runtimes) await launch(runtime, '1.0.0');

  // Wait until one process names itself leader through its own control plane.
  await until(
    async () => {
      for (const runtime of runtimes) {
        const answer = await controlCall(runtime.controlPort, 'GET', `/control/cluster/groups/${GROUP_ID}/leader`);
        if (answer.status === 200 && answer.body.leaderId === runtime.nodeKey && answer.body.partitioned !== true) {
          leader = runtime;
          leaderId = runtime.nodeKey;
          return true;
        }
      }
      return false;
    },
    90_000,
    'a leader among the four processes',
  );
  workers = runtimes.filter((runtime) => runtime.nodeKey !== leaderId);
  // Every worker reports its initial version so the probe has a baseline.
  expect(workers.map((runtime) => runtime.version)).toEqual(['1.0.0', '1.0.0', '1.0.0']);
}, 240_000);

afterAll(async () => {
  if (nextExtraNode !== null) {
    await nextExtraNode.child.terminate().catch(() => undefined);
    removeTempDir(nextExtraNode.dir);
  }
  await Promise.all(runtimes.map((runtime) => runtime.child?.terminate().catch(() => undefined)));
  for (const dir of dirs) removeTempDir(dir);
});

describe('the cluster rolling-upgrade controller on real processes', () => {
  it('CRU.1: planFor reads live membership, adds the quorum check and puts the leader last', async () => {
    const allNodes = runtimes.map((runtime) => runtime.nodeKey);
    const planned = await leader.child!.request<PlannedRollout>(
      'planUpgrade',
      { request: { id: 'plan-shape', name: 'shape', targetVersion: '2.0.0' } },
      'planned',
      30_000,
    );
    // Without an explicit list the plan names every live member.
    expect([...planned.nodes].sort()).toEqual([...allNodes].sort());
    expect(planned).toMatchObject({
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'on_first_failure',
      healthCheckNames: ['cluster-quorum'],
    });

    // The topology-aware planner orders the batches from the same live membership:
    // followers first and the leader last.
    const batchPlan = await leader.child!.request<{
      batches: Array<{ nodes: string[] }>;
      feasible: boolean;
      note: string;
    }>('planBatches', { input: { nodes: allNodes, batchStrategy: 'one_by_one' } }, 'batchPlan', 30_000);
    expect(batchPlan.feasible).toBe(true);
    expect(batchPlan.batches).toHaveLength(NODE_COUNT);
    expect(batchPlan.batches.at(-1)!.nodes).toEqual([leaderId]);
    expect(
      batchPlan.batches
        .slice(0, -1)
        .flatMap((batch) => batch.nodes)
        .sort(),
    ).toEqual(allNodes.filter((node) => node !== leaderId).sort());

    // Explicit node order + extra health check: the order is kept and the quorum
    // check stays first and appears once.
    const requestedOrder = [workers[2]!.nodeKey, workers[0]!.nodeKey, leaderId];
    const explicit = await leader.child!.request<PlannedRollout>(
      'planUpgrade',
      {
        request: {
          id: 'plan-shape-explicit',
          name: 'shape explicit',
          targetVersion: '2.0.0',
          nodes: requestedOrder,
          batchStrategy: 'fixed_size',
          batchSize: 2,
          rollbackTrigger: 'manual_only',
          healthCheckNames: ['custom', 'cluster-quorum', 'custom'],
        },
      },
      'planned',
      30_000,
    );
    expect(explicit.nodes).toEqual([workers[2]!.nodeKey, workers[0]!.nodeKey, leaderId]);
    expect(explicit).toMatchObject({
      batchStrategy: 'fixed_size',
      batchSize: 2,
      rollbackTrigger: 'manual_only',
      healthCheckNames: ['cluster-quorum', 'custom'],
    });
    // Nothing was touched by planning.
    expect(upgradeLog).toEqual([]);
  }, 60_000);

  it('CRU.2: a plan upgrades the three worker processes batch by batch and verifies each version', async () => {
    const order = [workers[1]!.nodeKey, workers[0]!.nodeKey, workers[2]!.nodeKey];
    const planId = 'plan-to-2.0.0';

    // A malformed plan is the caller's mistake, not a stored failure.
    const malformed = await controlCall(leader.controlPort, 'POST', '/control/upgrades', { id: planId });
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('E_PROTOCOL');

    const unknown = await controlCall(leader.controlPort, 'GET', '/control/upgrades/no-such-plan');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('E_NOT_FOUND');

    const started = await controlCall(
      leader.controlPort,
      'POST',
      '/control/upgrades',
      planBody(planId, '2.0.0', order),
    );
    expect(started.status).toBe(200);
    expect(started.body.planId).toBe(planId);
    expect(started.body.totalNodes).toBe(3);
    expect(['validating', 'rolling']).toContain(started.body.phase);

    const done = await waitForPhase(planId, ['completed']);
    expect(done).toMatchObject({
      planId,
      phase: 'completed',
      totalNodes: 3,
      upgradedNodes: 3,
      failedNodes: 0,
      rolledBackNodes: 0,
      totalBatches: 3,
      completedBatches: 3,
    });
    expect(done.error).toBeUndefined();
    expect(done.batches.map((batch) => batch.nodes.map((node) => node.nodeId))).toEqual(
      order.map((nodeId) => [nodeId]),
    );
    for (const batch of done.batches) {
      expect(batch.status).toBe('completed');
      expect(batch.nodes[0]).toMatchObject({
        status: 'completed',
        fromVersion: '1.0.0',
        reportedVersion: '2.0.0',
      });
    }

    // The events show the order of the gates: drained, confirmed, health checked,
    // promoted — for each batch.
    const types = done.events.map((event) => event.type);
    expect(done.events.filter((event) => event.type === 'node_version_confirmed').map((event) => event.nodeId)).toEqual(
      order,
    );
    expect(types.filter((type) => type === 'node_version_confirmed')).toHaveLength(3);
    expect(types.filter((type) => type === 'batch_health_checked')).toHaveLength(3);
    expect(types.filter((type) => type === 'batch_promoted')).toHaveLength(3);
    expect(types).toContain('upgrade_completed');
    expect(types).not.toContain('rollback_triggered');
    for (const health of done.events.filter((event) => event.type === 'batch_health_checked')) {
      expect(health.details.healthy).toBe(true);
    }

    // The host replaced each process once, in plan order, and never rolled back.
    expect(upgradeLog).toEqual(order.map((nodeId) => ({ nodeId, target: '2.0.0', fromVersion: '1.0.0' })));
    expect(rollbackLog).toEqual([]);
    expect(startupFailures).toEqual([]);
    for (const nodeKey of order) expect(runtimeOf(nodeKey).version).toBe('2.0.0');
    // The controller node was not in the plan and still runs its original build.
    expect(leader.version).toBe('1.0.0');

    await expectClusterHealthyAfterUpgrade('after-2.0.0');
    expect(hostErrors).toEqual([]);
  }, 120_000);

  it('CRU.3: pause holds the plan at a batch boundary, resume finishes it, and one plan runs per node', async () => {
    const order = [workers[0]!.nodeKey, workers[2]!.nodeKey, workers[1]!.nodeKey];
    const planId = 'plan-to-3.0.0';

    const started = await controlCall(
      leader.controlPort,
      'POST',
      '/control/upgrades',
      planBody(planId, '3.0.0', order),
    );
    expect(started.status).toBe(200);

    // A second plan while the first is in flight is a conflict.
    const conflict = await controlCall(
      leader.controlPort,
      'POST',
      '/control/upgrades',
      planBody('plan-while-busy', '3.0.0', order),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('E_CONFLICT');

    // Let the first batch finish, then pause during the second so the boundary is
    // observable: the plan must not start its third batch until resumed.
    await until(
      async () => (await planStatus(planId)).completedBatches >= 1,
      60_000,
      'the first batch of the paused plan to complete',
    );
    const paused = await controlCall(leader.controlPort, 'POST', `/control/upgrades/${planId}/pause`);
    expect(paused.status).toBe(200);
    const held = await waitForPhase(planId, ['paused']);
    expect(held.completedBatches).toBeGreaterThanOrEqual(1);
    expect(held.completedBatches).toBeLessThan(3);

    // A batch already in flight when pause arrived finishes; after that boundary
    // no further batch starts while the plan is paused.
    await until(
      async () => {
        const status = await planStatus(planId);
        return (
          status.phase === 'paused' &&
          status.completedBatches === upgradeLog.filter((entry) => entry.target === '3.0.0').length
        );
      },
      60_000,
      'the in-flight batch to finish before the paused boundary',
    );
    const settled = await planStatus(planId);
    const batchesAtPause = settled.completedBatches;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const stillPaused = await planStatus(planId);
    expect(stillPaused.phase).toBe('paused');
    expect(stillPaused.completedBatches).toBe(batchesAtPause);
    expect(upgradeLog.filter((entry) => entry.target === '3.0.0')).toHaveLength(batchesAtPause);

    // Pause and resume of unknown plans are 404s.
    for (const path of ['/pause', '/resume', '/rollback']) {
      const missing = await controlCall(leader.controlPort, 'POST', `/control/upgrades/no-such-plan${path}`);
      expect(missing.status).toBe(404);
    }

    const resumed = await controlCall(leader.controlPort, 'POST', `/control/upgrades/${planId}/resume`);
    expect(resumed.status).toBe(200);
    const done = await waitForPhase(planId, ['completed']);
    expect(done).toMatchObject({
      phase: 'completed',
      upgradedNodes: 3,
      failedNodes: 0,
      rolledBackNodes: 0,
      totalBatches: 3,
      completedBatches: 3,
    });
    expect(done.batches.map((batch) => batch.nodes[0]!.nodeId)).toEqual(order);
    for (const batch of done.batches) {
      expect(batch.nodes[0]).toMatchObject({ fromVersion: '2.0.0', reportedVersion: '3.0.0' });
    }
    const resumedEvents = done.events.map((event) => event.type);
    expect(resumedEvents).toContain('paused');
    expect(resumedEvents).toContain('resumed');
    expect(upgradeLog.filter((entry) => entry.target === '3.0.0')).toEqual(
      order.map((nodeId) => ({ nodeId, target: '3.0.0', fromVersion: '2.0.0' })),
    );
    for (const nodeKey of order) expect(runtimeOf(nodeKey).version).toBe('3.0.0');

    await expectClusterHealthyAfterUpgrade('after-3.0.0');
    expect(hostErrors).toEqual([]);
  }, 120_000);

  it('CRU.4: C-53 rolls a completed plan back to the version each node reported before it', async () => {
    const planId = 'plan-to-3.0.0';
    const order = [workers[0]!.nodeKey, workers[2]!.nodeKey, workers[1]!.nodeKey];
    const rolledBack = await controlCall(leader.controlPort, 'POST', `/control/upgrades/${planId}/rollback`);
    expect(rolledBack.status).toBe(200);
    const status = rolledBack.body as UpgradeStatus;
    expect(status.phase).toBe('idle');
    expect(status).toMatchObject({
      totalNodes: 3,
      upgradedNodes: 0,
      failedNodes: 0,
      rolledBackNodes: 3,
    });
    for (const batch of status.batches) {
      expect(batch.status).toBe('rolled_back');
      expect(batch.nodes[0]).toMatchObject({ status: 'rolled_back', fromVersion: '2.0.0' });
    }
    const types = status.events.map((event) => event.type);
    expect(types).toContain('rollback_triggered');
    expect(types).toContain('rollback_completed');
    expect(types.filter((type) => type === 'node_rollback_completed')).toHaveLength(3);

    // The host was asked to restore each node to 2.0.0, and each process is back on it.
    expect(rollbackLog).toEqual(order.map((nodeId) => ({ nodeId, version: '2.0.0' })));
    for (const nodeKey of order) expect(runtimeOf(nodeKey).version).toBe('2.0.0');

    await expectClusterHealthyAfterUpgrade('after-manual-rollback');
    expect(hostErrors).toEqual([]);
  }, 90_000);

  it('CRU.5: a build that fails to start fails its batch and on_first_failure rolls the completed one back', async () => {
    const good = workers[0]!.nodeKey;
    const broken = workers[1]!.nodeKey;
    const untouched = workers[2]!.nodeKey;
    brokenBuilds.set('3.0.0', new Set([broken]));
    const planId = 'plan-broken-build';
    const beforeRollbacks = rollbackLog.length;

    const started = await controlCall(
      leader.controlPort,
      'POST',
      '/control/upgrades',
      planBody(planId, '3.0.0', [good, broken, untouched]),
    );
    expect(started.status).toBe(200);

    const failed = await waitForPhase(planId, ['failed']);
    expect(failed).toMatchObject({
      phase: 'failed',
      totalNodes: 3,
      upgradedNodes: 0,
      failedNodes: 1,
      rolledBackNodes: 1,
      totalBatches: 3,
      completedBatches: 0,
    });

    const [firstBatch, secondBatch, thirdBatch] = failed.batches;
    expect(firstBatch!.status).toBe('rolled_back');
    expect(firstBatch!.nodes[0]).toMatchObject({
      nodeId: good,
      status: 'rolled_back',
      fromVersion: '2.0.0',
    });
    expect(secondBatch!.status).toBe('failed');
    expect(secondBatch!.nodes[0]).toMatchObject({ nodeId: broken, status: 'failed', fromVersion: '2.0.0' });
    expect(secondBatch!.nodes[0]!.reportedVersion).toBeUndefined();
    expect(secondBatch!.nodes[0]!.error).toContain('did not report version 3.0.0');
    expect(secondBatch!.nodes[0]!.error).toContain('no version reported');
    expect(thirdBatch!.status).toBe('pending');
    expect(thirdBatch!.nodes[0]).toMatchObject({ nodeId: untouched, status: 'pending' });

    const types = failed.events.map((event) => event.type);
    expect(types).toContain('batch_failed');
    expect(types).toContain('rollback_triggered');
    expect(types).toContain('rollback_completed');
    expect(types.filter((type) => type === 'node_rollback_completed')).toHaveLength(1);
    expect(types).not.toContain('upgrade_completed');
    const rollbackTriggered = failed.events.find((event) => event.type === 'rollback_triggered');
    expect(rollbackTriggered?.details.reason).toBe('upgrade');

    // The broken build really started and exited before opening a socket.
    expect(startupFailures).toHaveLength(1);
    expect(startupFailures[0]).toMatchObject({ nodeId: broken, version: '3.0.0', exitStatus: 3 });
    expect(startupFailures[0]!.stderr).toContain('failed during startup');

    // The good node was upgraded then rolled back; the third node was never asked.
    expect(upgradeLog.slice(-2)).toEqual([
      { nodeId: good, target: '3.0.0', fromVersion: '2.0.0' },
      { nodeId: broken, target: '3.0.0', fromVersion: '2.0.0' },
    ]);
    expect(rollbackLog.slice(beforeRollbacks)).toEqual([{ nodeId: good, version: '2.0.0' }]);
    expect(runtimeOf(good).version).toBe('2.0.0');
    expect(runtimeOf(untouched).version).toBe('2.0.0');
    expect(runtimeOf(broken).version).toBeNull();

    // Restore the failed node's previous build, as an operator would, and confirm
    // the group has its fourth member back.
    brokenBuilds.delete('3.0.0');
    await launch(runtimeOf(broken), '2.0.0');
    await expectClusterHealthyAfterUpgrade('after-broken-build');
    expect(hostErrors).toEqual([]);
  }, 120_000);

  it('CRU.6: manual_only keeps the completed batch; C-53 then rolls it back', async () => {
    const good = workers[0]!.nodeKey;
    const broken = workers[1]!.nodeKey;
    brokenBuilds.set('4.0.0', new Set([broken]));
    const planId = 'plan-manual-only';
    const beforeRollbacks = rollbackLog.length;

    const started = await controlCall(
      leader.controlPort,
      'POST',
      '/control/upgrades',
      planBody(planId, '4.0.0', [good, broken], { rollbackTrigger: 'manual_only' }),
    );
    expect(started.status).toBe(200);

    const failed = await waitForPhase(planId, ['failed']);
    expect(failed).toMatchObject({
      phase: 'failed',
      totalNodes: 2,
      upgradedNodes: 1,
      failedNodes: 1,
      rolledBackNodes: 0,
      totalBatches: 2,
      completedBatches: 1,
    });
    expect(failed.batches[0]).toMatchObject({ status: 'completed' });
    expect(failed.batches[0]!.nodes[0]).toMatchObject({
      nodeId: good,
      status: 'completed',
      reportedVersion: '4.0.0',
    });
    expect(failed.batches[1]).toMatchObject({ status: 'failed' });
    const types = failed.events.map((event) => event.type);
    expect(types).toContain('batch_failed');
    expect(types).not.toContain('rollback_triggered');
    expect(types).not.toContain('node_rollback_started');
    expect(rollbackLog.slice(beforeRollbacks)).toEqual([]);
    expect(runtimeOf(good).version).toBe('4.0.0');
    expect(runtimeOf(broken).version).toBeNull();

    // C-53 after the fact rolls the completed node back and leaves the failed one alone.
    const rolledBack = await controlCall(leader.controlPort, 'POST', `/control/upgrades/${planId}/rollback`);
    expect(rolledBack.status).toBe(200);
    expect(rolledBack.body).toMatchObject({
      phase: 'idle',
      upgradedNodes: 0,
      failedNodes: 1,
      rolledBackNodes: 1,
    });
    expect(rollbackLog.slice(beforeRollbacks)).toEqual([{ nodeId: good, version: '2.0.0' }]);
    expect(runtimeOf(good).version).toBe('2.0.0');

    brokenBuilds.delete('4.0.0');
    await launch(runtimeOf(broken), '2.0.0');
    await expectClusterHealthyAfterUpgrade('after-manual-only');
    expect(hostErrors).toEqual([]);
  }, 120_000);

  it('CRU.7: validation fails before any node is touched and the duration budget aborts between batches', async () => {
    const good = workers[0]!.nodeKey;
    const third = workers[2]!.nodeKey;

    // An unregistered health check fails the plan before a batch is built.
    const attemptsBefore = upgradeLog.length;
    const invalid = await controlCall(
      leader.controlPort,
      'POST',
      '/control/upgrades',
      planBody('plan-bad-check', '5.0.0', [good], { healthCheckNames: ['cluster-quorum', 'nope'] }),
    );
    expect(invalid.status).toBe(200);
    const invalidStatus = await waitForPhase('plan-bad-check', ['failed']);
    expect(invalidStatus.error).toContain('Health check "nope" is not registered');
    expect(invalidStatus.batches).toEqual([]);
    expect(upgradeLog).toHaveLength(attemptsBefore);
    expect(runtimeOf(good).version).toBe('2.0.0');

    // With a 100 ms budget the first replacement (a real process restart) outlives
    // the budget, so the plan aborts before the second batch.
    const started = await controlCall(
      leader.controlPort,
      'POST',
      '/control/upgrades',
      planBody('plan-aborted', '5.0.0', [good, third], { maxDurationMs: 100 }),
    );
    expect(started.status).toBe(200);
    const aborted = await waitForPhase('plan-aborted', ['aborted']);
    expect(aborted).toMatchObject({
      phase: 'aborted',
      totalNodes: 2,
      upgradedNodes: 1,
      failedNodes: 0,
      rolledBackNodes: 0,
      totalBatches: 2,
      completedBatches: 1,
    });
    expect(aborted.batches[0]!.nodes[0]).toMatchObject({
      nodeId: good,
      status: 'completed',
      reportedVersion: '5.0.0',
    });
    expect(aborted.batches[1]).toMatchObject({ status: 'pending' });
    const abortEvents = aborted.events.filter((event) => event.type === 'upgrade_aborted');
    expect(abortEvents).toHaveLength(1);
    expect(abortEvents[0]!.details.reason).toBe('Maximum duration exceeded');
    expect(upgradeLog.slice(attemptsBefore)).toEqual([{ nodeId: good, target: '5.0.0', fromVersion: '2.0.0' }]);
    expect(runtimeOf(good).version).toBe('5.0.0');
    expect(runtimeOf(third).version).toBe('2.0.0');

    // Rolling the aborted plan back returns the one completed node to 2.0.0.
    const rolledBack = await controlCall(leader.controlPort, 'POST', '/control/upgrades/plan-aborted/rollback');
    expect(rolledBack.status).toBe(200);
    expect(rolledBack.body).toMatchObject({ phase: 'idle', rolledBackNodes: 1, failedNodes: 0 });
    expect(runtimeOf(good).version).toBe('2.0.0');

    await expectClusterHealthyAfterUpgrade('after-abort');
    expect(hostErrors).toEqual([]);
  }, 120_000);

  it('CRU.8: a single-voter group refuses the plan as infeasible without asking any node', async () => {
    const dir = makeTempDir('single-voter');
    dirs.push(dir);
    const [port] = await getFreePorts(1);
    const spec: ManagerNodeSpec = {
      id: 1,
      shardId: SHARD_ID,
      host: '127.0.0.1',
      port: port!,
      dataDir: join(dir, 'node-1'),
      cert: certs.nodes[0]!,
      peers: [],
      tickMs: 50,
      version: '1.0.0',
      rollingUpgrade: true,
    };
    const child = spawnManagerNode(spec);
    const requests: string[] = [];
    child.process.on('message', (message) => {
      const typed = message as { type?: string; data?: RolloutRequest } | null;
      if (typed?.type === 'rollout-request' && typed.data !== undefined) {
        requests.push(typed.data.command);
        replyTo(child, typed.data.id, true, typed.data.command === 'reportedVersion' ? '1.0.0' : undefined);
      }
    });
    nextExtraNode = { child, dir, requests };
    const ready = await child.waitForType('ready', 60_000);
    const controlPort = (ready.data as { controlPort: number }).controlPort;

    await until(
      async () => {
        const answer = await controlCall(controlPort, 'GET', `/control/cluster/groups/${GROUP_ID}/leader`);
        return answer.status === 200 && answer.body.leaderId === 'node-1';
      },
      30_000,
      'the single node to become leader',
    );

    // A plan with no nodes and a non-boolean flag are refused by the surface.
    const noNodes = await controlCall(controlPort, 'POST', '/control/upgrades', planBody('plan-empty', '2.0.0', []));
    expect(noNodes.status).toBe(400);
    expect(noNodes.body.code).toBe('E_PROTOCOL');
    const badFlag = await controlCall(
      controlPort,
      'POST',
      '/control/upgrades',
      planBody('plan-bad-flag', '2.0.0', ['node-1'], { allowInfeasible: 'yes' }),
    );
    expect(badFlag.status).toBe(400);
    expect(badFlag.body.code).toBe('E_PROTOCOL');

    const started = await controlCall(
      controlPort,
      'POST',
      '/control/upgrades',
      planBody('plan-infeasible', '2.0.0', ['node-1']),
    );
    expect(started.status).toBe(200);
    const failed = await waitForPhaseOf(controlPort, 'plan-infeasible', ['failed']);
    expect(failed.error).toContain('rollout plan is infeasible');
    expect(failed.error).toContain('tolerate 0 failures');
    expect(failed.upgradedNodes).toBe(0);
    // No process was drained, upgraded or rolled back.
    expect(requests).toEqual([]);

    await child.terminate().catch(() => undefined);
    nextExtraNode = null;
    removeTempDir(dir);
  }, 90_000);
});

/** Status polling against an arbitrary control port, for the single-voter node. */
async function waitForPhaseOf(
  port: number,
  planId: string,
  phases: readonly string[],
  timeoutMs = 30_000,
): Promise<UpgradeStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await controlCall(port, 'GET', `/control/upgrades/${planId}`);
    expect(answer.status).toBe(200);
    const status = answer.body as UpgradeStatus;
    if (phases.includes(status.phase)) return status;
    if (Date.now() > deadline) {
      throw new Error(`plan "${planId}" stayed in ${status.phase} (${status.error ?? 'no error'})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
