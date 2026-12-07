/**
 * The federation control port: C-23 … C-26 answered from a live FederationManager.
 *
 * `@agentix-e/db-node/control` declares what each endpoint promises; this module
 * is the only place those promises meet a real anti-entropy run. It holds no
 * state of its own — every answer is read from the manager at the moment of the
 * request, because a cached Merkle root is a claim about a dataset that may have
 * changed since.
 *
 * The four decisions worth stating are all about what a federation cannot say:
 *
 *   1. **There is no shared log, so there is no `lsn` both sides agree on.** The
 *      old contract reported `positions: groupId -> lsn` and `leaders`, which a
 *      federation has no way to produce: each data centre has its own log, and a
 *      root plus a backlog is what two peers actually exchange. This port reports
 *      those, and reports them per peer.
 *   2. **`agrees` is a hint.** The peer's root and this node's root were observed
 *      at different moments. A peer one write behind reports `false` until the
 *      next sweep — the authority is C-26, which reads both sides in one audit.
 *   3. **`null` means the subsystem is not running.** `status`, `positions`,
 *      `sweep` and `verifyConvergence` return `null` when no anti-entropy
 *      protocol exists, and the endpoint answers `503 E_NOT_READY`. An empty
 *      report would claim "no peers, nothing owed", which is the answer an
 *      operator would stop investigating.
 *   4. **A sweep reports the counters' delta across the round.** Not the counters
 *      themselves: those are cumulative since start, and a page that showed them
 *      would look like progress on every refresh.
 *
 * @module @agentix-e/db-federation
 */

import type {
  ConvergenceReport,
  FederationCounters,
  FederationOutbox,
  FederationPeerPosition,
  FederationPeerView,
  FederationPort,
  FederationReport,
  FederationSweepReport,
} from '@agentix-e/db-node/control';
import type { IOutboxStore } from '../../interfaces/outbox/IOutboxStore';
import type { AntiEntropyProtocol, AntiEntropyProtocolStatus } from '../../core/AntiEntropyProtocol';
import type { HeartbeatProtocolStatus } from '../../core/HeartbeatProtocol';
import type { FederationHealth } from '../../monitoring/HealthMonitor';
import { ConvergenceAudit } from '../../replication/ConvergenceAudit';

/**
 * The manager surface this port reads.
 *
 * Structural rather than nominal: a host may pass a `FederationManager`, a
 * subclass, or its own object with the same getters. Nothing here needs a
 * lifecycle, so nothing here asks a host to adopt one.
 */
export interface FederationControlManager {
  /** Protocol counters, or `null` per protocol before `start()`. */
  getProtocolStatus(): {
    antiEntropy: AntiEntropyProtocolStatus | null;
    heartbeat: HeartbeatProtocolStatus | null;
    lsn: number;
  };
  /** The live protocol. Throws before `start()`, which this port turns into `null`. */
  getAntiEntropyProtocol(): AntiEntropyProtocol;
  getHealth(): Promise<FederationHealth>;
  /** Entries in the local federated store, when the manager can count them. */
  getLocalStoreSize?(): number;
  getLastInboundError?(): string | null;
}

export interface FederationControlOptions {
  readonly manager: FederationControlManager;
  /**
   * The outbox that carries cross-datacentre writes.
   *
   * Optional because a host may deliver through something else; absent, the
   * report says `outbox: null` instead of claiming a queue of zero.
   */
  readonly outbox?: IOutboxStore;
  /** Clock for the ages in the report. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Shard every read uses. Defaults to the protocol's own (`default`). */
  readonly shardId?: string;
}

/**
 * Answer the federation endpoints from a live manager.
 *
 * Every member is supplied, and every one of them answers `null` when the node is
 * not running the subsystem — so a host that wires this port gets a named
 * `503 E_NOT_READY`, not a `200` with a hollow document.
 */
export function federationControlPort(options: FederationControlOptions): FederationPort {
  const { manager, outbox } = options;
  const now = options.now ?? (() => Date.now());

  const protocol = (): AntiEntropyProtocol | null => {
    try {
      return manager.getAntiEntropyProtocol();
    } catch {
      return null;
    }
  };

  const countersOf = (status: AntiEntropyProtocolStatus): FederationCounters => ({
    sweeps: status.sweeps,
    requestsSent: status.requestsSent,
    repliesSent: status.repliesSent,
    repliesReceived: status.repliesReceived,
    pushesSent: status.pushesSent,
    pushesReceived: status.pushesReceived,
    fetchesSent: status.fetchesSent,
    fetchesAnswered: status.fetchesAnswered,
    fetchEntriesSent: status.fetchEntriesSent,
    fetchEntriesReceived: status.fetchEntriesReceived,
    entriesApplied: status.entriesApplied,
    entriesSkipped: status.entriesSkipped,
    conflicts: status.conflicts,
    pushEntriesSent: status.pushEntriesSent,
    timeouts: status.timeouts,
    malformed: status.malformed,
    unsolicited: status.unsolicited,
  });

  const outboxOf = async (): Promise<FederationOutbox | null> => {
    if (!outbox) return null;
    const stats = await outbox.getStats();
    return {
      pending: stats.pendingCount,
      delivered: stats.deliveredCount,
      dead: outbox.getDeadLetterEntries().length,
      oldestPendingAgeMs:
        stats.oldestPendingTimestamp === null ? null : Math.max(0, now() - stats.oldestPendingTimestamp),
    };
  };

  const positionsOf = (
    status: AntiEntropyProtocolStatus,
    backlog: Record<string, { count: number; oldestCreatedAt: number | null }>,
  ): FederationPeerPosition[] => {
    const at = now();
    return [...new Set([...Object.keys(status.peers), ...Object.keys(backlog)])].sort().map((peerId) => {
      const claim = status.peers[peerId];
      const owed = backlog[peerId];
      return {
        peerId,
        root: claim?.root ?? null,
        entries: claim?.total ?? null,
        heardAt: claim?.at ?? null,
        backlog: owed?.count ?? 0,
        oldestBacklogAgeMs:
          owed?.oldestCreatedAt === null || owed?.oldestCreatedAt === undefined
            ? null
            : Math.max(0, at - owed.oldestCreatedAt),
      };
    });
  };

  return {
    status: async (): Promise<FederationReport | null> => {
      const protocolStatus = manager.getProtocolStatus();
      const status = protocolStatus.antiEntropy;
      if (!status) return null;
      const health = await manager.getHealth();
      const outboxReport = await outboxOf();
      const backlog = outbox?.getPendingStats() ?? {};
      const positions = positionsOf(status, backlog);
      const beat = protocolStatus.heartbeat;
      const at = now();

      const peers: FederationPeerView[] = positions.map((position) => {
        const beatPeer = beat?.peers[position.peerId];
        return {
          ...position,
          agrees: position.root === null || status.selfRoot === null ? null : position.root === status.selfRoot,
          heartbeatSeq: beatPeer?.seq ?? null,
          heartbeatAppliedCount: beatPeer?.appliedCount ?? null,
          heartbeatAgeMs: beatPeer === undefined ? null : Math.max(0, at - beatPeer.at),
        };
      });

      return {
        nodeId: health.nodeId,
        dc: health.dc,
        lsn: protocolStatus.lsn,
        selfRoot: status.selfRoot,
        selfEntries: manager.getLocalStoreSize?.() ?? null,
        counters: countersOf(status),
        peers,
        outbox: outboxReport,
        lastError: status.lastError ?? manager.getLastInboundError?.() ?? null,
      };
    },

    positions: async (): Promise<readonly FederationPeerPosition[] | null> => {
      const status = manager.getProtocolStatus().antiEntropy;
      if (!status) return null;
      return positionsOf(status, outbox?.getPendingStats() ?? {});
    },

    sweep: async (): Promise<FederationSweepReport | null> => {
      const live = protocol();
      if (!live) return null;
      const before = manager.getProtocolStatus().antiEntropy;
      if (!before) return null;

      if (live.isSweeping()) {
        // Declined, and said so: the counters in a receipt would otherwise be
        // attributed to a round this request did not run.
        return {
          swept: false,
          peersAsked: 0,
          answered: 0,
          bucketsPushed: 0,
          entriesPushed: 0,
          selfRoot: before.selfRoot,
          elapsedMs: 0,
        };
      }

      const startedAt = now();
      await live.sweep();
      const after = manager.getProtocolStatus().antiEntropy ?? before;

      return {
        swept: true,
        peersAsked: after.requestsSent - before.requestsSent,
        answered: after.repliesReceived - before.repliesReceived,
        bucketsPushed: after.pushesSent - before.pushesSent,
        entriesPushed: after.pushEntriesSent - before.pushEntriesSent,
        selfRoot: after.selfRoot,
        elapsedMs: now() - startedAt,
      };
    },

    verifyConvergence: async (left: string, right: string): Promise<ConvergenceReport | null> => {
      const live = protocol();
      if (!live) return null;
      const shardId = options.shardId;
      const audit = new ConvergenceAudit();
      return audit.run(live.remoteView(left, shardId), live.remoteView(right, shardId));
    },
  };
}
