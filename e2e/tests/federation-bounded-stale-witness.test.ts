/**
 * E2E — a bounded-stale read decided from a member's own proof, across two datacenters.
 *
 * IT-287 gave the cluster a fact and IT-288 gave the router the unit, but the two had
 * never met on a wire: `setFollowerReadGate()` takes a synchronous callback, the fact
 * arrives from a socket, and every case before this one handed the router a number the
 * test had typed. This suite is the missing middle. Two real clusters, three processes
 * each over mutual TLS, a control plane on every node, and the router's gate fed by facts
 * read out of those planes over HTTP — the arrangement a deployment has.
 *
 * Acceptance criteria:
 *   S62  a member states a closed timestamp its own page agrees with: on a follower, the
 *        `closedIndex` is the group's commit index and `closedTs` is at least two heartbeats
 *        older than the moment it was learned, so what the federation routes on is what the
 *        cluster proves
 *   S62b a `bounded_stale` read is served from those facts, and the verdict names the
 *        instant it required and both members as eligible
 *   S63  one datacenter is stopped: its fact stops arriving, the one already held ages, and
 *        the same query is refused at a short bound with both instants in the message while
 *        the surviving datacenter is still served
 *   S63b the round that discovers the loss reports it as one node's failure rather than as a
 *        failed round — the surviving datacenter's fact is still accepted
 *
 * Why the follower, not the leader
 * --------------------------------
 * A leader's closed timestamp is `now` by construction, so a leader would make S62 true for
 * a reason that has nothing to do with the tracker: any implementation that returned
 * `Date.now()` would pass. A follower can only answer from what the leader sent it, which is
 * the number this feature exists to carry.
 *
 * The two datacenters are started once and the stopping case runs last, because a stopped
 * cluster cannot be restarted into the same evidence: the suite would be measuring a second
 * election rather than the age of a fact.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  ClosedTimestampLedger,
  ClosedTimestampPoller,
  FederatedQueryRouter,
  type FederatedNode,
} from '@agentix-e/db-federation';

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
/** Two heartbeats, as `ClosedTimestamp.ts` defines the margin: `tickMs` is 50 below. */
const MARGIN_MS = 100;

interface Addresses {
  controlPort: number;
  peerPort: number;
  pid: number;
  nodeId: number;
}

interface GroupPage {
  groupId: string;
  leaderId: string | null;
  commitIndex: number;
  closedTimestamp?: { closedTs: number; closedIndex: number; observedAt: number; marginMs: number };
}

interface Datacenter {
  readonly name: string;
  readonly nodes: ChildNode[];
  readonly addresses: Addresses[];
  readonly dirs: string[];
}

const datacenters: Datacenter[] = [];
let east: Datacenter;
let west: Datacenter;

/** One real cluster: its own CA, its own ports, its own directories. */
async function startDatacenter(name: string): Promise<Datacenter> {
  const certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const dirs: string[] = [];
  const nodes: ChildNode[] = [];
  const addresses: Addresses[] = [];

  const specs: ManagerNodeSpec[] = [];
  for (let index = 0; index < NODE_COUNT; index += 1) {
    const dataDir = makeTempDir(`${name}-${index + 1}`);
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
  for (const node of nodes) {
    const ready = await node.waitForType('ready', 120_000);
    addresses.push(ready.data as Addresses);
  }

  const started: Datacenter = { name, nodes, addresses, dirs };
  datacenters.push(started);
  await leaderOf(started);
  return started;
}

beforeAll(async () => {
  east = await startDatacenter('east');
  west = await startDatacenter('west');
}, 240_000);

afterAll(async () => {
  for (const datacenter of datacenters) {
    await Promise.all(datacenter.nodes.map((node) => node.terminate().catch(() => undefined)));
    for (const dir of datacenter.dirs) removeTempDir(dir);
  }
});

/** The group page of one node, over the socket its control plane listens on. */
async function groupPage(datacenter: Datacenter, index: number): Promise<GroupPage> {
  const answer = await controlCall(datacenter.addresses[index]!.controlPort, 'GET', '/control/status');
  expect(answer.status).toBe(200);
  const page = (answer.body as { groups: GroupPage[] }).groups.find((group) => group.groupId === GROUP_ID);
  if (!page) throw new Error(`${datacenter.name} node ${index + 1} does not report group ${GROUP_ID}`);
  return page;
}

/** Index of the node that calls itself leader, discovered rather than assumed. */
async function leaderOf(datacenter: Datacenter): Promise<number> {
  const deadline = Date.now() + 120_000;
  let seen = '';
  while (Date.now() < deadline) {
    const pages = await Promise.all(datacenter.addresses.map((_, index) => groupPage(datacenter, index)));
    seen = pages.map((page, at) => `${datacenter.addresses[at]!.nodeId}:${page.leaderId ?? 'null'}`).join(' ');
    for (const [index, page] of pages.entries()) {
      if (page.leaderId === `node-${datacenter.addresses[index]!.nodeId}`) return index;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${datacenter.name} elected no leader within the deadline (${seen})`);
}

/** Index of any node that is not the leader — the role that can only answer from messages. */
async function followerOf(datacenter: Datacenter): Promise<number> {
  return ((await leaderOf(datacenter)) + 1) % NODE_COUNT;
}

/**
 * The reader a deployment writes: one status page per member, parsed for the fact.
 *
 * `observedAt` is this process's clock at the moment the answer arrived, which is the age
 * the router can act on; the remote node's own instant is already inside `closedTs`.
 */
function readerFor(members: ReadonlyMap<string, Datacenter>) {
  return async (member: string) => {
    const datacenter = members.get(member);
    if (datacenter === undefined) throw new Error(`no datacenter named ${member}`);
    const page = await groupPage(datacenter, await followerOf(datacenter));
    const stated = page.closedTimestamp;
    if (stated === undefined) return null;
    return {
      nodeId: member,
      closedTs: stated.closedTs,
      closedIndex: stated.closedIndex,
      observedAt: Date.now(),
      marginMs: stated.marginMs,
    };
  };
}

const MEMBERS = () =>
  new Map([
    ['east', east],
    ['west', west],
  ]);

function query(over: Record<string, unknown> = {}) {
  return {
    id: 'q-stale-witness',
    sql: 'SELECT v FROM t WHERE k = $1',
    intent: 'read' as const,
    consistency: 'bounded_stale' as const,
    targetShards: [],
    timeoutMs: 5_000,
    ...over,
  };
}

function federatedNode(id: string): FederatedNode {
  return {
    id,
    host: '127.0.0.1',
    port: 5432,
    role: 'replica',
    health: 'healthy',
    shardIds: ['shard-0'],
    weight: 1,
    capabilities: ['read'],
    region: id,
  };
}

function routerOver(ledger: ClosedTimestampLedger): FederatedQueryRouter {
  const router = new FederatedQueryRouter();
  router.setFollowerReadGate(ledger.gate);
  router.registerNode(federatedNode('east'));
  router.registerNode(federatedNode('west'));
  return router;
}

describe('a bounded-stale read across two datacenters, from each member’s own proof', () => {
  it('S62: a follower states a closed timestamp its own page agrees with', async () => {
    const page = await groupPage(east, await followerOf(east));
    const stated = page.closedTimestamp;

    expect(stated).toBeDefined();
    // The claim is about the group's own position: a follower that reported an index the
    // same page contradicts would be proving something nobody asked it to prove.
    expect(stated!.closedIndex).toBe(page.commitIndex);
    // And it is a follower's number, not `now`: the margin is subtracted, so the instant it
    // can defend is strictly older than the moment it learned the index.
    expect(stated!.observedAt - stated!.closedTs).toBeGreaterThanOrEqual(MARGIN_MS);
    expect(stated!.closedTs).toBeLessThanOrEqual(Date.now());
  });

  it('S62b: the read is served from those facts, and the verdict states what it required', async () => {
    const ledger = new ClosedTimestampLedger();
    const report = await ledger.refresh(['east', 'west'], readerFor(MEMBERS()));

    expect(report.failed).toEqual([]);
    expect(report.missing).toEqual([]);
    expect([...report.observed].sort()).toEqual(['east', 'west']);

    const verdict = routerOver(ledger).getConsistencyVerdict(query({ maxStaleMs: 5_000 }));

    expect(verdict.satisfied).toBe(true);
    expect([...verdict.eligibleNodeIds].sort()).toEqual(['east', 'west']);
    // Five seconds before the verdict's own clock, from facts that came over a socket.
    expect(verdict.requiredTs).toBeDefined();
    expect(Date.now() - verdict.requiredTs!).toBeGreaterThanOrEqual(5_000);
  });

  it('S64: a host’s cadence fills the ledger from the sockets, and stopping it ends the cadence', async () => {
    const ledger = new ClosedTimestampLedger();
    const rounds: string[][] = [];
    const poller = ClosedTimestampPoller.start({
      ledger,
      nodes: () => [...MEMBERS().keys()],
      reader: readerFor(MEMBERS()),
      intervalMs: 100,
      onRound: (report) => rounds.push([...report.observed]),
    });

    // Nothing in this case calls `refresh`: both facts arrive because a timer asked for them
    // over a real socket to a real follower. That is the difference between this case and
    // S62b, where the suite drove the round itself.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && (ledger.signal('east') === undefined || ledger.signal('west') === undefined)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(ledger.snapshot().map((fact) => fact.nodeId)).toEqual(['east', 'west']);
    expect(rounds.length).toBeGreaterThanOrEqual(1);
    expect(rounds[0]!.length).toBeGreaterThanOrEqual(1);

    const verdict = routerOver(ledger).getConsistencyVerdict(query({ maxStaleMs: 5_000 }));
    expect(verdict.satisfied).toBe(true);
    expect([...verdict.eligibleNodeIds].sort()).toEqual(['east', 'west']);

    // `stop()` is the join point: it resolves after the round in flight, and after it the
    // cadence is inert. Four intervals later, the counter has not moved.
    await poller.stop();
    const settled = poller.rounds;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(poller.rounds).toBe(settled);
    expect(poller.running).toBe(false);

    // A stopped cadence leaves the fact where it is, and a fact is a promise about the past:
    // the same verdict is still available, and it is its age that will eventually refuse it.
    expect(routerOver(ledger).getConsistencyVerdict(query({ maxStaleMs: 5_000 })).satisfied).toBe(true);
  });

  it('S63/S63b: a stopped datacenter’s fact ages out while the survivor keeps serving', async () => {
    const ledger = new ClosedTimestampLedger();
    const router = routerOver(ledger);

    const first = await ledger.refresh(['east', 'west'], readerFor(MEMBERS()));
    expect([...first.observed].sort()).toEqual(['east', 'west']);
    expect(router.getConsistencyVerdict(query({ maxStaleMs: 5_000 })).satisfied).toBe(true);

    // The whole of one datacenter stops: no answer from any of its three nodes.
    for (const node of west.nodes) await node.terminate();

    const second = await ledger.refresh(['east', 'west'], readerFor(MEMBERS()));
    expect(second.failed.map((entry) => entry.nodeId)).toEqual(['west']);
    expect(second.observed).toEqual(['east']);

    // The bound is now shorter than the age of the fact the west is still remembered by.
    const boundMs = 2_000;
    const westFact = ledger.snapshot().find((entry) => entry.nodeId === 'west')!;
    while (Date.now() - westFact.observedAt < boundMs + 500) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // The poller keeps reading the members that are still there. A fact ages because nobody
    // refreshed it — not because time passed — and a suite that refreshed nobody would be
    // measuring an idle ledger rather than a lost datacenter.
    const survivor = await ledger.refresh(['east'], readerFor(MEMBERS()));
    expect(survivor.observed).toEqual(['east']);

    const verdict = router.getConsistencyVerdict(query({ maxStaleMs: boundMs }));

    expect(verdict.satisfied).toBe(true);
    // The east is still served, and the west is named as the reason it is not in the set.
    // A satisfied verdict carries no reason: the query was answered, and the blocked node is
    // a fact about one member rather than about the read.
    expect(verdict.eligibleNodeIds).toEqual(['east']);
    expect(verdict.blockedNodeIds).toEqual(['west']);

    // The west on its own: now the bound is the answer, and the message carries both
    // instants — the one the fact crossed the socket with, and the one this read required.
    const onlyWest = new FederatedQueryRouter();
    onlyWest.setFollowerReadGate(ledger.gate);
    onlyWest.registerNode(federatedNode('west'));
    const refused = onlyWest.getConsistencyVerdict(query({ maxStaleMs: boundMs }));

    expect(refused.satisfied).toBe(false);
    expect(refused.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(refused.detail).toContain(`closedTs=${westFact.closedTs}`);
    expect(refused.detail).toContain(`requiredTs=${refused.requiredTs}`);
  });
});
