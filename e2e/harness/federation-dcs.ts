/**
 * A ring of datacenters, booted the way production is.
 *
 * Each DC is a real 3-member Raft group over mutually-authenticated TLS, and one
 * federation gateway process that is member 1 of that group and the DC's
 * federation peer. Nothing is shared between any two DCs except a CA and a
 * socket: the only path a byte can take from one to another is the
 * `TcpSecureTransport` connection the gateway opens.
 *
 * Two datacenters are the default and three are the interesting case: with two,
 * every peer is the only peer and a gateway that fails to reach it has nothing
 * else to do. With three, "the outbox is parked" and "this peer is down" stop
 * being the same statement — the queues are per target, and the suite can tell
 * the difference. Nothing in the boot sequence is written for a particular
 * count: the sides are named by the caller and the peer list is derived.
 *
 * Why the boot sequence lives here
 * --------------------------------
 * Every federation acceptance suite needs it, and a second copy would drift. The
 * part that must not drift is the election asymmetry: the gateway is given a
 * 400 ms election timeout against its followers' 2.5 s, so it wins the first
 * election deterministically. That asymmetry is load-bearing — the inbound apply
 * path proposes into the local group and *waits for leadership*, so a suite whose
 * gateway happened to lose the election would spend its budget waiting and report
 * the timeout as a replication defect.
 */

import { join } from 'node:path';
import type { ChildNode, ClusterNodeSpec, GatewayPeer } from './support';
import {
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnGateway,
  spawnRaftNode,
  waitUntil,
} from './support';
import type { TestClusterCerts } from '@agentix-e/db-cluster/testing';

export type Side = 'east' | 'west' | 'north';

type Certificates = TestClusterCerts['nodes'][number];

/**
 * One gateway's observable state.
 *
 * Declared structurally rather than imported: this suite loads the published
 * build, and a type taken from the source tree would let the test agree with a
 * declaration the artefact does not ship.
 */
export interface GatewayStatus {
  nodeId: string;
  dc: string;
  isLeader: boolean;
  term: number;
  commitIndex: number;
  stateSize: number;
  /** What the local cluster committed. */
  state: Record<string, string>;
  /** How many keys the federation layer holds. */
  localStore: number;
  /** What the federation layer holds, key by key — what anti-entropy compares. */
  localValues: Record<string, string>;
  pending: Record<string, number>;
  connectedPeers: string[];
  transport: { messagesSent: number; messagesReceived: number; peersConnected: number };
  deadLetters: number;
  /** Targets whose queue came back after an outage, once each. */
  recoveredTargets: string[];
  lastSendError: string | null;
  inboundFrames: number;
  lastInboundError: string | null;
  /** The change stream's own accounting — a path the outbox does not share. */
  cdc: {
    captured: number;
    delivered: number;
    requeued: number;
    deliveryFailures: number;
    handlers: number;
    keysDelivered: number;
  };
  /** What the outbox runs with, not what a suite asked for. */
  retention: {
    retryWindowMs: number;
    retryBackoffMaxMs: number;
    dedupMs: number;
    deadLetterTtlMs: number;
    entryTtlMs: number;
  };
  protocols: ControlPlaneStatus;
}

export interface ControlPlaneStatus {
  antiEntropy: {
    sweeps: number;
    requestsSent: number;
    repliesSent: number;
    repliesReceived: number;
    pushesSent: number;
    pushesReceived: number;
    entriesApplied: number;
    entriesSkipped: number;
    timeouts: number;
    malformed: number;
    unsolicited: number;
    /** This node's own root at its last digest. */
    selfRoot: string | null;
    /** The most recent root each peer claimed, heard across the wire. */
    peers: Record<string, { root: string; total: number; depth: number; at: number }>;
    lastError: string | null;
  } | null;
  heartbeat: {
    sent: number;
    received: number;
    /** Frames at or below the last accepted sequence — duplicates and late ones. */
    outOfOrder: number;
    malformed: number;
    /** Silences the detector reported, once each. */
    expired: number;
    selfSeq: number;
    lastSentAt: number | null;
    lastReceivedAt: number | null;
    peers: Record<string, { seq: number; sentAt: number; appliedCount: number; at: number }>;
    lastError: string | null;
  } | null;
  bootstrap: {
    transfers: {
      inbound: Array<{
        transferId: string;
        peerId: string;
        expected: number;
        totalChunks: number | null;
        snapshotLsn: number;
        highWaterMark: number;
        applied: number;
        phase: 'snapshot' | 'handoff' | 'done';
      }>;
      outbound: Array<{ transferId: string; peerId: string; chunksSent: number; snapshotLsn: number | null }>;
    };
    chunksSent: number;
    chunksReceived: number;
    duplicateChunks: number;
    gapRequests: number;
    /** Transfers restarted because the sender's snapshot changed under them. */
    snapshotMoved: number;
    unknownTransfers: number;
    entriesApplied: number;
    handoffApplied: number;
    /** Only a transfer whose handoff completed is reported here. */
    completed: Array<{ transferId: string; peerId: string; chunks: number; handoffApplied: number }>;
    lastError: string | null;
  } | null;
  lsn: number;
}

export interface BootOptions {
  /**
   * The `FederationManager` intervals a scenario needs.
   *
   * Required rather than defaulted, and deliberately: every case in both
   * acceptance suites exists to be deterministic about *when* a sweep, a beat or a
   * chunk happens, so a suite that forgot to set these would be measuring the
   * production defaults and reporting the result as its own.
   */
  controlPlane: Record<string, unknown>;
  /**
   * The outbox's retry windows, when a scenario outlives one on purpose.
   *
   * A window is not a single number: one backoff has to fit inside the retry
   * budget that schedules it, or the budget is spent sleeping past its own
   * deadline. The store refuses the pair when a future edit shortens the budget
   * below the ceiling without moving the ceiling too — which is why the suite
   * states both and asserts what the outbox actually runs with.
   */
  outbox?: { retryWindowMs: number; retryBackoffMaxMs: number };
  /**
   * How often the gateway looks for entries it can revive. Default: the
   * gateway's own.
   */
  dlqScanIntervalMs?: number;
  /** Temp-directory label, so a failure names the suite that produced it. */
  label: string;
  /**
   * The datacenters to build, in boot order. Default: `['east', 'west']`.
   *
   * A federation of one datacenter is refused: every property this harness boots
   * for — replication, anti-entropy, convergence — is a statement about the
   * relationship between two of them.
   */
  sides?: Side[];
  /**
   * Datacenters to build but leave down, so a scenario can add one to a running
   * federation.
   *
   * Built rather than booted: the ports, certificates and peer lists of a
   * late-joining DC are fixed before anything starts, which is what lets the
   * existing members name it in their own peer lists while it is still dark.
   */
  late?: Side[];
}

/** One datacenter: its gateway, its followers, and the specs that build them. */
export class Datacenter {
  gateway!: ChildNode;
  followers: ChildNode[] = [];

  constructor(
    readonly label: Side,
    readonly specs: ClusterNodeSpec[],
    readonly config: Record<string, unknown>,
    readonly listenPort: number,
  ) {}
}

/**
 * The datacenters, and the processes that make them.
 *
 * Named for the general case because the boot sequence is the general case: a
 * method here that reads "both" would be wrong for a ring of three, and a second
 * class for the third DC would be the copy this file exists to prevent.
 */
export class Datacenters {
  private readonly processes: ChildNode[] = [];
  private readonly dirs: string[] = [];
  private readonly bySide = new Map<Side, Datacenter>();

  private constructor(
    readonly certs: TestClusterCerts,
    datacenters: Datacenter[],
  ) {
    for (const dc of datacenters) this.bySide.set(dc.label, dc);
  }

  /** The datacenters, in boot order. */
  get sides(): Side[] {
    return [...this.bySide.keys()];
  }

  /** The first and second datacenter, for suites that were written for two. */
  get east(): Datacenter {
    return this.side('east');
  }

  get west(): Datacenter {
    return this.side('west');
  }

  side(label: Side): Datacenter {
    const dc = this.bySide.get(label);
    if (!dc) {
      throw new Error(`no datacenter named ${label} (built: ${this.sides.join(', ')})`);
    }
    return dc;
  }

  /**
   * Build every DC and start all but the ones the caller deferred.
   *
   * Returns only when each started gateway leads its own group: a case that
   * starts writing before this resolves is racing the election, and the failure
   * it produces is a replication timeout that says nothing about replication.
   */
  static async boot(options: BootOptions): Promise<Datacenters> {
    const sides = options.sides ?? ['east', 'west'];
    if (sides.length < 2) {
      throw new Error(`a federation needs at least two datacenters (asked for ${sides.length})`);
    }
    if (new Set(sides).size !== sides.length) {
      throw new Error(`the datacenter list repeats a name: ${sides.join(', ')}`);
    }
    const late = new Set(options.late ?? []);
    for (const deferred of late) {
      if (!sides.includes(deferred)) {
        throw new Error(`the deferred datacenter ${deferred} is not in the ring (${sides.join(', ')})`);
      }
    }

    // Three members per group share one certificate each, and each gateway has
    // its own: the count follows the ring rather than a number chosen for two.
    const certs = makeCertificates(3 + sides.length);
    const baseDir = makeTempDir(options.label);

    const raftPorts = await getFreePorts(sides.length * 3);
    const fedPorts = await getFreePorts(sides.length);

    const built = sides.map((side, index) => ({
      side,
      index,
      cluster: buildCluster(side, baseDir, raftPorts.slice(index * 3, index * 3 + 3), certs),
    }));

    const datacenters = built.map(({ side, index, cluster }) => {
      const peers = built
        .filter((other) => other.side !== side)
        .map((other) => ({
          nodeId: `dc-${other.side}-gw`,
          dc: other.side,
          host: '127.0.0.1',
          port: fedPorts[other.index]!,
          transportNodeId: 4 + other.index,
        }));

      return new Datacenter(
        side,
        cluster.specs,
        gatewayConfig(
          {
            side,
            transportNodeId: 4 + index,
            cert: certs.nodes[3 + index]!,
            self: cluster.gateway,
            peers,
            controlPlane: options.controlPlane,
            outbox: options.outbox,
            dlqScanIntervalMs: options.dlqScanIntervalMs,
          },
          fedPorts[index]!,
        ),
        fedPorts[index]!,
      );
    });

    const fixture = new Datacenters(certs, datacenters);
    fixture.dirs.push(baseDir);

    for (const dc of datacenters) {
      if (!late.has(dc.label)) await fixture.start(dc.label);
    }
    return fixture;
  }

  /** Spawn one DC's processes and wait for its gateway to lead. */
  async start(side: Side): Promise<void> {
    const dc = this.side(side);
    const gateway = spawnGateway(dc.config, `${dc.label}-gateway`);
    this.processes.push(gateway);
    dc.gateway = gateway;

    dc.followers = dc.specs
      .filter((spec) => spec.id !== 1)
      .map((spec) => {
        const node = spawnRaftNode(spec);
        this.processes.push(node);
        return node;
      });

    // Boot the whole group before waiting for leadership: a 3-member group needs
    // a quorum of two, so waiting for the gateway to win while it is the only
    // live member can never succeed.
    await Promise.all([
      gateway.waitForType('ready', 90_000),
      ...dc.followers.map((follower) => follower.waitForType('ready', 60_000)),
    ]);

    await waitUntil(
      async () => {
        const status = await this.status(side);
        return status.isLeader;
      },
      45_000,
      `${dc.label} gateway to become cluster leader`,
      250,
    );
  }

  /** Take one whole datacenter down — gateway and followers. */
  async stop(side: Side): Promise<void> {
    const dc = this.side(side);
    await dc.gateway.terminate();
    await dc.gateway.waitForExit();
    for (const follower of dc.followers) {
      follower.kill();
      await follower.waitForExit();
    }
  }

  async status(side: Side): Promise<GatewayStatus> {
    return this.side(side).gateway.status<GatewayStatus>();
  }

  /** Poll until one side's committed state holds `key = value`. */
  async waitForValue(side: Side, key: string, value: string, timeoutMs = 60_000): Promise<GatewayStatus> {
    return waitUntil(
      async () => {
        const status = await this.status(side);
        return status.state[key] === value ? status : undefined;
      },
      timeoutMs,
      `${this.side(side).label} to converge on ${key}=${value}`,
      250,
    );
  }

  /**
   * Poll until every side agrees, in both views of the same key.
   *
   * Both views, because they can disagree: `state` is what the local cluster
   * committed and `localValues` is what the federation layer holds. A repair that
   * lands in one and not the other is state a restart forgets, and an assertion
   * on either alone cannot see the difference.
   *
   * Every side, not the two the suite happened to name: with three datacenters a
   * convergence check that stopped at two would pass while the third was still
   * behind, which is precisely the failure a ring exists to expose.
   */
  async waitForConvergence(key: string, value: string, timeoutMs = 60_000): Promise<Map<Side, GatewayStatus>> {
    return waitUntil(
      async () => {
        const statuses = new Map<Side, GatewayStatus>();
        // Sequential rather than `Promise.all`: a ring of three asks three
        // processes at once, and the answer that matters is the one from the
        // member that has *not* converged — which a burst of three requests can
        // make the gateway answer from before the write it is being asked about.
        for (const side of this.sides) statuses.set(side, await this.status(side));
        const agreed = [...statuses.values()].every(
          (status) => status.localValues[key] === value && status.state[key] === value,
        );
        return agreed ? statuses : undefined;
      },
      timeoutMs,
      `${this.sides.join(', ')} to hold ${key}=${value} in the cluster and the federation layer`,
      250,
    );
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.processes.map((p) => p.terminate().catch(() => undefined)));
    for (const dir of this.dirs) removeTempDir(dir);
  }
}

interface GatewayOptions {
  side: Side;
  transportNodeId: number;
  cert: Certificates;
  /** The member the gateway hosts: always member 1 of the group built here. */
  self: ClusterNodeSpec;
  /** Every other datacenter's gateway, as this one must reach it. */
  peers: GatewayPeer[];
  controlPlane: Record<string, unknown>;
  outbox?: { retryWindowMs: number; retryBackoffMaxMs: number };
  dlqScanIntervalMs?: number;
}

function gatewayConfig(opts: GatewayOptions, listenPort: number): Record<string, unknown> {
  const self = opts.self;
  return {
    nodeId: `dc-${opts.side}-gw`,
    dc: opts.side,
    transportNodeId: opts.transportNodeId,
    listen: { host: '127.0.0.1', port: listenPort },
    peers: opts.peers,
    dataDir: self.dataDir,
    outboxDir: join(self.dataDir, 'outbox'),
    stateFile: join(self.dataDir, 'gateway-state.json'),
    federationCert: opts.cert,
    // Forwarded only when the scenario named them, so a suite that says nothing
    // measures the gateway's defaults rather than a value this fixture invented.
    ...(opts.outbox ? { outbox: opts.outbox } : {}),
    ...(opts.dlqScanIntervalMs === undefined ? {} : { dlqScanIntervalMs: opts.dlqScanIntervalMs }),
    // The cursor an interrupted bootstrap resumes from, per DC. Owned by the
    // gateway rather than by the suite, for the same reason `outboxDir` is: two
    // gateways sharing one cursor file would read-modify-write each other's
    // entries, and a resumed transfer would start at a chunk the other side
    // wrote.
    controlPlane: {
      bootstrapResumePath: join(self.dataDir, 'bootstrap-cursor.json'),
      ...opts.controlPlane,
    },
    raft: {
      id: 1,
      node: { id: 1, host: self.host, port: self.port },
      peers: self.peers,
      cert: self.cert,
      // raft-core requires electionTimeoutMin >= 3 x heartbeatInterval.
      // tickIntervalMs=50 → heartbeat 100 ms, election 400 ms for the gateway
      // (which therefore wins the first election) against 2.5 s for followers.
      electionTick: 8,
      heartbeatTick: 2,
      tickIntervalMs: 50,
    },
  };
}

function buildCluster(
  prefix: Side,
  baseDir: string,
  ports: number[],
  certs: TestClusterCerts,
): { specs: ClusterNodeSpec[]; gateway: ClusterNodeSpec } {
  const specs: ClusterNodeSpec[] = [1, 2, 3].map((id, index) => ({
    id,
    host: '127.0.0.1',
    port: ports[index]!,
    dataDir: join(baseDir, `${prefix}-node-${id}`),
    cert: certs.nodes[index]!,
    peers: [],
    // Followers wait longer than the gateway, so the gateway (which also owns
    // the federation stack) reliably wins the first election.
    electionTick: index === 0 ? 4 : 50,
    heartbeatTick: index === 0 ? 2 : 10,
  }));
  for (const spec of specs) {
    spec.peers = specs.filter((p) => p.id !== spec.id).map((p) => ({ id: p.id, host: p.host, port: p.port }));
  }
  // Member 1, by construction: the list is built from `[1, 2, 3]`.
  return { specs, gateway: specs[0]! };
}
