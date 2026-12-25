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
 *   S77  a member pointed at another endpoint — a real 200 that is not a status page — is
 *        reported as a failed node with the refusal's code, and the honest member still serves
 *   S78  a status page read with a group it does not host is "nothing to prove": the member is
 *        named as blocked, and the round is neither failed nor rejected
 *   S80  a page that states an instant this process has not reached is capped at its arrival,
 *        reported as clamped, and refused once the bound passes it — the page issue #11 measured
 *        serving reads from a member that had been dead for 1.6 s
 *   S81  a leader whose clock runs three seconds ahead — a real `RaftGroupManager`, offset applied
 *        to `Date.now` once at startup — publishes an instant in the future, and what the
 *        federation proves is the arrival
 *
 * S77 and S78 are the same pair at the level of a deployment that issue #8 was at the level
 * of a directory: a document that could not be read and a document that says "no" are
 * different answers, and only one of them is a fault.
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
import http from 'node:http';

import {
  ClosedTimestampLedger,
  ClosedTimestampPoller,
  ControlTimestampRefusal,
  FederatedQueryRouter,
  controlTimestampReader,
  type FederatedNode,
  type MemberStatusPort,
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
  await waitForFollowerFact(started);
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

/** One node's whole status document, over the socket its control plane listens on. */
async function statusPage(datacenter: Datacenter, index: number): Promise<unknown> {
  const answer = await controlCall(datacenter.addresses[index]!.controlPort, 'GET', '/control/status');
  expect(answer.status).toBe(200);
  return answer.body;
}

/** The group row of one node, for the assertions this suite makes about the page itself. */
async function groupPage(datacenter: Datacenter, index: number): Promise<GroupPage> {
  const body = (await statusPage(datacenter, index)) as { groups: GroupPage[] };
  const page = body.groups.find((group) => group.groupId === GROUP_ID);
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

/** Wait until a follower's own page carries the closed timestamp the suite reads from it. */
async function waitForFollowerFact(datacenter: Datacenter): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const page = await groupPage(datacenter, await followerOf(datacenter));
      if (page.closedTimestamp !== undefined) return;
    } catch {
      // A control plane still settling after startup answers again on the next poll.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${datacenter.name} published no follower closed timestamp within the deadline`);
}

/**
 * The port a deployment writes: which box answers for a member, over which socket.
 *
 * Everything after the bytes — the group row, the four numbers, the clock the fact is aged
 * against, and what a document that is not a status page means — is the middleware's
 * (`controlTimestampReader`), which is the half that must not differ between deployments.
 *
 * The follower, not the leader: a leader's closed timestamp is `now` by construction, so a
 * follower is the only node whose answer this feature exists to carry.
 */
function portFor(members: ReadonlyMap<string, Datacenter>): MemberStatusPort {
  return {
    status: async (member: string) => {
      const datacenter = members.get(member);
      if (datacenter === undefined) throw new Error(`no datacenter named ${member}`);
      return statusPage(datacenter, await followerOf(datacenter));
    },
  };
}

/** The shipped reader, configured with the group this federation routes for. */
function readerFor(members: ReadonlyMap<string, Datacenter>) {
  return controlTimestampReader(portFor(members), { groupId: GROUP_ID });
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

  it('S77: a member pointed at another endpoint is a failed node, and the honest member still serves', async () => {
    const ledger = new ClosedTimestampLedger();
    const honest = portFor(MEMBERS());
    // The shape a copy-pasted URL has: `/control/health` is a real endpoint on this node, it
    // answers 200, and its body is a real JSON document — with no groups in it.
    const misconfigured: MemberStatusPort = {
      status: async (member: string) => {
        if (member !== 'east') return honest.status(member);
        const answer = await controlCall(east.addresses[0]!.controlPort, 'GET', '/control/health');
        expect(answer.status).toBe(200);
        return answer.body;
      },
    };

    const report = await ledger.refresh(['east', 'west'], controlTimestampReader(misconfigured, { groupId: GROUP_ID }));

    // Read as "nothing to prove" this would have been a member that looks behind for ever,
    // with the read refused and nothing in the report pointing at the URL.
    expect(report.failed.map((entry) => entry.nodeId)).toEqual(['east']);
    expect(report.failed[0]!.code).toBe('E_CONTROL_PAGE_UNRECOGNIZED');
    expect(report.failed[0]!.reason).toContain('groups[]');
    expect(report.observed).toEqual(['west']);
    expect(report.missing).toEqual([]);

    // One misconfigured member narrows the read; it does not refuse it while another member
    // can prove itself, and the misconfigured one is named rather than dropped.
    const verdict = routerOver(ledger).getConsistencyVerdict(query({ maxStaleMs: 5_000 }));
    expect(verdict.satisfied).toBe(true);
    expect(verdict.eligibleNodeIds).toEqual(['west']);
    expect(verdict.blockedNodeIds).toEqual(['east']);
  });

  it('S78: a group the member does not host is “nothing to prove”, and the refusal names it', async () => {
    const ledger = new ClosedTimestampLedger();
    // A real status page, read for a group this cluster does not run. The member answered
    // about itself and has no row for the group: that is a fact about the deployment, not a
    // transport fault, and the router is the one that says so.
    const report = await ledger.refresh(['east'], controlTimestampReader(portFor(MEMBERS()), { groupId: '8' }));

    expect(report.missing).toEqual(['east']);
    expect(report.failed).toEqual([]);
    expect(report.rejected).toEqual([]);
    expect(ledger.snapshot()).toEqual([]);

    const onlyEast = new FederatedQueryRouter();
    onlyEast.setFollowerReadGate(ledger.gate);
    onlyEast.registerNode(federatedNode('east'));
    const verdict = onlyEast.getConsistencyVerdict(query({ maxStaleMs: 5_000 }));

    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_NO_CLOSED_TS');
    expect(verdict.blockedNodeIds).toEqual(['east']);
  });

  it('S80: a member whose clock is ahead is capped at its arrival, and refused like any other', async () => {
    // The document a control plane publishes, from something that is not a control plane: a real
    // HTTP server on a real socket, stating an instant this process has not reached. A VM resumed
    // from a suspend and an NTP step both produce this page without anyone writing one, and the
    // guide's own example is a `fetch` over whatever the deployment put in front of the control
    // plane. Issue #11 measured this page serving `bounded_stale` reads from a member that had
    // been dead for 1.6 s, because nothing compared the stated instant with the instant it arrived.
    const [port] = await getFreePorts(1);
    const statedAhead = Date.now() + 60_000;
    const server = http.createServer((_request, response) => {
      const body = JSON.stringify({
        groups: [
          {
            groupId: GROUP_ID,
            commitIndex: 42,
            closedTimestamp: { closedTs: statedAhead, closedIndex: 42, marginMs: 0 },
          },
        ],
      });
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(port!, '127.0.0.1', () => resolve()));

    const ledger = new ClosedTimestampLedger();
    const router = new FederatedQueryRouter();
    router.setFollowerReadGate(ledger.gate);
    router.registerNode(federatedNode('skewed'));
    try {
      const reader = controlTimestampReader(
        { status: async () => (await controlCall(port!, 'GET', '/control/status')).body },
        { groupId: GROUP_ID },
      );
      const report = await ledger.refresh(['skewed'], reader);

      // The node answered, and its fact is held: a wrong clock is not a broken member.
      expect(report.observed).toEqual(['skewed']);
      expect(report.rejected).toEqual([]);
      expect(report.failed).toEqual([]);
      const cap = report.clamped[0]!;
      expect(cap).toMatchObject({ nodeId: 'skewed', statedClosedTs: statedAhead });
      // What the ledger proves is the arrival — the newest instant this process can defend.
      expect(cap.usedClosedTs).toBe(cap.observedAt);
      expect(cap.usedClosedTs).toBeLessThan(statedAhead);

      // At arrival the fact covers a five-second bound: the cap is not a refusal.
      const atArrival = router.getConsistencyVerdict(query({ maxStaleMs: 5_000 }));
      expect(atArrival.satisfied).toBe(true);
      expect(atArrival.eligibleNodeIds).toEqual(['skewed']);

      // The member goes away, and what is left is the fact and its age. The 500 ms bound is now
      // shorter than that age, and this verdict is the one the record could not get: before the
      // cap, the stated instant was still 58.5 s in the future and proved any bound.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      const later = router.getConsistencyVerdict(query({ maxStaleMs: 500 }));
      expect(later.satisfied).toBe(false);
      expect(later.reason).toBe('E_STALE_BOUND_EXCEEDED');
      expect(later.blockedNodeIds).toEqual(['skewed']);
      // Within the freshness it really has it is still a usable member, which is the difference
      // between capping the claim and refusing the node.
      expect(router.getConsistencyVerdict(query({ maxStaleMs: 60_000 })).satisfied).toBe(true);
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('S81: a leader whose clock runs ahead publishes an instant nobody has reached', async () => {
    // The record's worst case, from the cluster side: not a page someone wrote, but the number a
    // real `RaftGroupManager` produces. A leader's closed timestamp is its own `now` with a margin
    // of 0, so every millisecond of offset is forwarded as freshness — and the offset here is
    // three seconds, applied to `Date.now` once at startup so no duration this process measures
    // changes and the group's timings are untouched.
    const certs = makeCertificates(1);
    const [port] = await getFreePorts(1);
    const dataDir = makeTempDir('skewed-leader');
    const skewMs = 3_000;
    const spec: ManagerNodeSpec = {
      id: 1,
      shardId: SHARD_ID,
      host: '127.0.0.1',
      port: port!,
      dataDir,
      cert: certs.nodes[0]!,
      peers: [],
      tickMs: 50,
      clockSkewMs: skewMs,
    };
    const node = spawnManagerNode(spec);
    try {
      const ready = await node.waitForType('ready', 120_000);
      const controlPort = (ready.data as Addresses).controlPort;

      // The row exists once the group has committed something; a one-voter group elects itself.
      let row: { closedTimestamp?: { closedTs: number; closedIndex: number; marginMs: number } } | undefined;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && row?.closedTimestamp === undefined) {
        const body = (await controlCall(controlPort, 'GET', '/control/status')).body as { groups?: GroupPage[] };
        row = body.groups?.find((group) => group.groupId === GROUP_ID);
        if (row?.closedTimestamp === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const stated = row?.closedTimestamp;
      if (stated === undefined) throw new Error('the skewed leader published no closed timestamp');

      // The page states an instant in the future, and it says so about *this* process's clock.
      expect(stated.marginMs).toBe(0);
      expect(stated.closedTs - Date.now()).toBeGreaterThan(skewMs - 1_500);

      // What the federation proves is the arrival, not the claim: capped, and named.
      const ledger = new ClosedTimestampLedger();
      const page = { groups: [row] };
      const report = await ledger.refresh(
        ['skewed-leader'],
        controlTimestampReader({ status: async () => page }, { groupId: GROUP_ID }),
      );
      expect(report.observed).toEqual(['skewed-leader']);
      expect(report.clamped).toHaveLength(1);
      expect(report.clamped[0]!.statedClosedTs).toBe(stated.closedTs);
      expect(report.clamped[0]!.usedClosedTs).toBe(report.clamped[0]!.observedAt);
      // The held instant is on this side of the clock: no bound it is compared against can be
      // satisfied by an instant this process has not reached.
      expect(ledger.signal('skewed-leader')!.closedTs).toBeLessThanOrEqual(Date.now());
    } finally {
      await node.terminate().catch(() => undefined);
      removeTempDir(dataDir);
    }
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
