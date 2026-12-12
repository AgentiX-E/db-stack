/**
 * E2E — the cluster control plane on three real processes over mTLS.
 *
 * Acceptance criteria covered:
 *   AC-C37  C-02 is assembled from the same callbacks C-11 answers from: on every
 *           node the status page's `groups` equal the group page's rows in every
 *           field except the instant each was read at, and its `positions` equal
 *           the commit index C-11, C-12 and C-16 report
 *   AC-C38  C-12 on the leader names real per-peer positions, while a follower
 *           answers `null` exactly where it cannot see — across processes, not in one
 *   AC-C39  C-15 takes a boundary that covers what this process applied, and C-14
 *           names the pid the OS knows
 *   AC-C40  C-17 cuts the links of every node through HTTP, the leader can no longer
 *           commit and says so, C-18 restores them, and the cluster converges again
 *   AC-C41  an endpoint without a port in this deployment refuses by name
 *           (`E_CAPABILITY_GAP`), and an unknown group is `404 E_NOT_FOUND`
 *
 * Why three processes
 * -------------------
 * `cluster/src/__tests__/integration/ControlPortCluster.test.ts` holds three managers
 * in one process: real TLS sockets, real logs, but one heap. The failures this suite
 * is written for are the ones a single heap cannot show — a status page assembled
 * from a copy of the group list, a pid that is the test's own, a partition that
 * "applied" because the filter and the transport belonged to the same object. Here
 * the answer has to cross a socket, and the process that produces it is the process
 * the operator would be looking at.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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

const NODE_COUNT = 3;
const SHARD_ID = 1;
const GROUP_ID = String(SHARD_ID);

interface Addresses {
  controlPort: number;
  peerPort: number;
  pid: number;
  nodeId: number;
}

interface ClosedTimestampReport {
  closedTs: number;
  closedIndex: number;
  observedAt: number;
  marginMs: number;
}

interface GroupSummary {
  groupId: string;
  replicas: string[];
  leaderId: string | null;
  term: number;
  commitIndex: number;
  /** Absent when this node can prove nothing; see AC-C12b in the cluster package. */
  closedTimestamp?: ClosedTimestampReport;
}

interface GroupDetail {
  groupId: string;
  leaderId: string | null;
  term: number;
  commitIndex: number;
  appliedIndex: number;
  replicas: Array<{
    replicaId: string;
    matchIndex: number | null;
    nextIndex: number | null;
    appliedIndex: number | null;
    state: string;
  }>;
}

interface LeaderInfo {
  leaderId: string | null;
  leaderPort: number | null;
  term: number;
  partitioned: boolean | null;
}

interface StatusPage {
  faces: unknown[];
  groups: GroupSummary[];
  federation: unknown;
  queue: { depth: number; inFlight: number; rejected: number };
  positions: Record<string, number>;
}

const nodes: ChildNode[] = [];
const addresses: Addresses[] = [];
const dirs: string[] = [];
let certs: ReturnType<typeof makeCertificates>;

/** One HTTP exchange against one process's control plane. */
function call(index: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return controlCall(addresses[index]!.controlPort, method, path, body);
}

async function groupsOf(index: number): Promise<GroupSummary[]> {
  const answer = await call(index, 'GET', '/control/cluster/groups');
  expect(answer.status).toBe(200);
  return answer.body as GroupSummary[];
}

async function groupDetailOf(index: number): Promise<GroupDetail> {
  const answer = await call(index, 'GET', `/control/cluster/groups/${GROUP_ID}`);
  expect(answer.status).toBe(200);
  return answer.body as GroupDetail;
}

async function leaderOf(index: number): Promise<LeaderInfo> {
  const answer = await call(index, 'GET', `/control/cluster/groups/${GROUP_ID}/leader`);
  expect(answer.status).toBe(200);
  return answer.body as LeaderInfo;
}

/** The index of the process whose own C-13 answer names itself as leader. */
async function findLeaderIndex(timeoutMs = 30_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let seen = '';
  while (Date.now() < deadline) {
    const answers = await Promise.all(nodes.map((_, index) => leaderOf(index)));
    seen = answers.map((answer, at) => `node-${addresses[at]!.nodeId}:${answer.leaderId ?? 'null'}`).join(' ');
    for (const [index, answer] of answers.entries()) {
      if (answer.leaderId === `node-${addresses[index]!.nodeId}` && answer.partitioned !== true) return index;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no node named itself leader within ${timeoutMs} ms (${seen})`);
}

async function until(predicate: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`waited ${timeoutMs} ms for ${what}`);
}

/** Write through the leader, retrying while an election is still settling. */
async function writeEventually(key: string, value: string, timeoutMs = 40_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no leader was found';
  while (Date.now() < deadline) {
    let leader: number;
    try {
      leader = await findLeaderIndex(5_000);
    } catch (error) {
      lastError = String(error);
      continue;
    }
    const answer = await nodes[leader]!.propose(JSON.stringify({ op: 'put', key, value }), 10_000);
    if (answer.ok) return answer.index;
    lastError = answer.error;
  }
  throw new Error(`no write to "${key}" committed within ${timeoutMs} ms: ${lastError}`);
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const specs: ManagerNodeSpec[] = [];
  for (let index = 0; index < NODE_COUNT; index += 1) {
    const dataDir = makeTempDir(`manager-${index + 1}`);
    dirs.push(dataDir);
    specs.push({
      id: index + 1,
      shardId: SHARD_ID,
      host: '127.0.0.1',
      port: ports[index]!,
      dataDir,
      cert: certs.nodes[index]!,
      peers: ports
        .map((port: number, other: number) => ({ id: other + 1, host: '127.0.0.1', port }))
        .filter((peer: { id: number }) => peer.id !== index + 1),
      tickMs: 50,
    });
  }

  for (const spec of specs) nodes.push(spawnManagerNode(spec));
  for (const [index, node] of nodes.entries()) {
    const ready = await node.waitForType('ready', 120_000);
    addresses[index] = ready.data as Addresses;
  }

  await findLeaderIndex(120_000);
}, 240_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
  for (const dir of dirs) removeTempDir(dir);
});

describe('the cluster control plane, over a socket, on three processes', () => {
  it('AC-C37: the status page is the group page, on every node', async () => {
    const leader = await findLeaderIndex();
    const written: number[] = [];
    for (let index = 0; index < 3; index += 1) written.push(await writeEventually(`status-${index}`, `v${index}`));

    // Wait until every process has committed the last write, so the comparison is
    // about agreement rather than about which node was read first.
    const target = Math.max(...written);
    await until(
      async () => {
        const rows = await Promise.all(nodes.map((_, index) => groupsOf(index)));
        return rows.every((row) => (row[0]?.commitIndex ?? 0) >= target);
      },
      30_000,
      `every node to commit past ${target}`,
    );

    for (const [index] of nodes.entries()) {
      const rows = await groupsOf(index);
      const detail = await groupDetailOf(index);
      const positions = await call(index, 'GET', '/control/cluster/positions');
      const status = await call(index, 'GET', '/control/status');

      expect(status.status).toBe(200);
      const page = status.body as StatusPage;

      // One row, described once. Deep equality rather than field-by-field: a
      // status page that agreed on the fields this test happened to name and
      // disagreed on `replicas` would be the same defect wearing a smaller mask.
      //
      // The two instants are the exception, and they are the one field a page cannot
      // hold still: `closedTs` for a leader is `now`, and this comparison reads the
      // same node twice. What replaces the equality is the invariant the pair has to
      // satisfy on both pages — `closedTs = observedAt - marginMs` — so a page that
      // reported a closed instant its own margin does not follow still fails here.
      const withoutInstants = (list: GroupSummary[]): GroupSummary[] =>
        list.map((row) =>
          row.closedTimestamp === undefined
            ? row
            : { ...row, closedTimestamp: { ...row.closedTimestamp, closedTs: 0, observedAt: 0 } },
        );
      expect(withoutInstants(page.groups)).toEqual(withoutInstants(rows));
      for (const row of [page.groups[0]!, rows[0]!]) {
        const stamp = row.closedTimestamp;
        if (stamp === undefined) continue;
        expect(stamp.closedIndex).toBe(row.commitIndex);
        expect(stamp.closedTs).toBe(stamp.observedAt - stamp.marginMs);
      }
      expect(detail.commitIndex).toBe(rows[0]!.commitIndex);
      expect(positions.body[GROUP_ID]).toBe(rows[0]!.commitIndex);
      expect(page.positions[GROUP_ID]).toBe(rows[0]!.commitIndex);
      // Nothing federates here, so the field is `null` — not a report of zeroes.
      expect(page.federation).toBeNull();
    }

    // And all three agree on the position, which is what `positions` promises.
    const each = await Promise.all(nodes.map((_, index) => call(index, 'GET', '/control/cluster/positions')));
    const values = each.map((answer) => (answer.body as Record<string, number>)[GROUP_ID]);
    expect(new Set(values).size).toBe(1);
    expect(values[0]).toBeGreaterThanOrEqual(target);
  }, 90_000);

  it('AC-C38: the leader reports peers it can see; a follower reports null where it cannot', async () => {
    const leader = await findLeaderIndex();
    const detail = await groupDetailOf(leader);

    const self = detail.replicas.find((replica) => replica.replicaId === `node-${addresses[leader]!.nodeId}`);
    expect(self).toBeDefined();
    expect(self!.state).toBe('leader');
    expect(self!.matchIndex).toBeGreaterThan(0);
    expect(self!.nextIndex).toBeNull();

    const peers = detail.replicas.filter((replica) => replica.replicaId !== `node-${addresses[leader]!.nodeId}`);
    expect(peers).toHaveLength(NODE_COUNT - 1);
    for (const peer of peers) {
      expect(peer.state).toBe('peer');
      expect(peer.matchIndex).toBeGreaterThan(0);
      expect(peer.nextIndex).toBeGreaterThan(0);
      // Applying is local; no leader observes another node's applied index.
      expect(peer.appliedIndex).toBeNull();
    }

    const follower = nodes.findIndex((_, index) => index !== leader);
    const followerDetail = await groupDetailOf(follower);
    const own = followerDetail.replicas.find((replica) => replica.replicaId === `node-${addresses[follower]!.nodeId}`);
    expect(own!.state).toBe('follower');
    expect(own!.appliedIndex).toBeGreaterThan(0);
    for (const peer of followerDetail.replicas.filter(
      (replica) => replica.replicaId !== `node-${addresses[follower]!.nodeId}`,
    )) {
      expect(peer.matchIndex).toBeNull();
      expect(peer.nextIndex).toBeNull();
      expect(peer.appliedIndex).toBeNull();
    }
  }, 60_000);

  it('AC-C39: a forced boundary covers what this process applied, and C-14 names its pid', async () => {
    const leader = await findLeaderIndex();
    await writeEventually('checkpoint-1', 'v1');

    // The boundary covers what has been applied, so wait for the apply side rather
    // than measuring apply lag and calling it durability.
    await until(
      async () => {
        const detail = await groupDetailOf(leader);
        return detail.appliedIndex >= detail.commitIndex;
      },
      20_000,
      'the leader to apply what it committed',
    );

    const answer = await call(leader, 'POST', '/control/cluster/checkpoint', { groupId: GROUP_ID });
    expect(answer.status).toBe(200);
    const report = answer.body as { taken: boolean; appliedIndex: number; term: number; bytes: number | null };
    expect(report.appliedIndex).toBeGreaterThan(0);
    expect(report.term).toBeGreaterThan(0);
    // This host supplied no byte counter, so the answer is `null` rather than a
    // guessed size: "cannot measure" is not "zero bytes".
    expect(report.bytes).toBeNull();

    const replicas = await call(leader, 'GET', '/control/cluster/replicas');
    expect(replicas.status).toBe(200);
    const row = (replicas.body as Array<{ groupId: string; pid: number; role: string; appliedIndex: number }>).find(
      (replica) => replica.groupId === GROUP_ID,
    );
    expect(row).toBeDefined();
    expect(row!.pid).toBe(addresses[leader]!.pid);
    expect(row!.pid).not.toBe(process.pid);
    expect(['leader', 'follower']).toContain(row!.role);
    expect(row!.appliedIndex).toBeGreaterThan(0);
  }, 60_000);

  it('AC-C40: a partition through HTTP stops commits, and lifting it restores them', async () => {
    const leader = await findLeaderIndex();
    const injections: Array<{ node: number; partitionId: string }> = [];

    // Every node cuts every other node: a real partition is symmetric, and cutting
    // one side only would stop that side's sends while inbound frames still applied.
    for (const [index, node] of nodes.entries()) {
      const targets = nodes
        .map((_, other) => other)
        .filter((other) => other !== index)
        .map((other) => `node-${addresses[other]!.nodeId}`);
      const answer = await call(index, 'POST', '/control/cluster/partitions', { groupId: GROUP_ID, targets });
      expect(answer.status).toBe(200);
      expect(answer.body.applied).toBe(true);
      expect(answer.body.detail).toBe('cut 2 link(s) on group 1');
      injections.push({ node: index, partitionId: answer.body.partitionId });
    }

    // The leader can no longer commit, and says so from its own ledger.
    await until(
      async () => {
        const answers = await Promise.all(nodes.map((_, index) => leaderOf(index)));
        // Two answers are truthful after a symmetric cut, and both end the false
        // comfort: the leader steps down (no leader to name), or it keeps the role
        // and reports the majority it can no longer hear.
        return answers.some((answer) => answer.partitioned === true || answer.leaderId === null);
      },
      20_000,
      'the isolated cluster to report a partition',
    );

    const frozen = (await groupsOf(leader))[0]!.commitIndex;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await groupsOf(leader))[0]!.commitIndex).toBe(frozen);

    const blocked = await nodes[leader]!.propose(JSON.stringify({ op: 'put', key: 'cut-off', value: 'v' }), 8_000);
    expect(blocked.ok).toBe(false);

    // Lift the cut everywhere and wait for the cluster to elect and commit again.
    for (const injection of injections) {
      const answer = await call(injection.node, 'DELETE', `/control/cluster/partitions/${injection.partitionId}`);
      expect(answer.status).toBe(200);
      expect(answer.body.removed).toBe(true);
    }

    const recovered = await writeEventually('after-cut', 'v2', 60_000);
    expect(recovered).toBeGreaterThan(frozen);

    await until(
      async () => {
        const rows = await Promise.all(nodes.map((_, index) => groupsOf(index)));
        return rows.every((row) => (row[0]?.commitIndex ?? 0) >= recovered);
      },
      30_000,
      'every node to commit past the post-cut write',
    );
  }, 120_000);

  it('AC-C41: a deployment refuses the capability it does not have, and names the group it does not serve', async () => {
    const index = await findLeaderIndex();

    const federation = await call(index, 'GET', '/control/federation/status');
    expect(federation.status).toBe(501);
    expect(federation.body.code).toBe('E_CAPABILITY_GAP');
    expect(federation.body.detail).toContain('federation.status');

    const unknown = await call(index, 'GET', '/control/cluster/groups/999');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('E_NOT_FOUND');
    expect(unknown.body.detail).toContain('999');

    const health = await call(index, 'GET', '/control/health');
    expect(health.status).toBe(200);
    expect(health.body.pid).toBe(addresses[index]!.pid);
    expect(health.body.modules).toBe(4);
  }, 60_000);
});
