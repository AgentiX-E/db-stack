/**
 * C-02, assembled from the objects the node already owns.
 *
 * A status page is the one endpoint whose value is entirely in its *agreement* with
 * the others: an operator reads C-02 to decide whether to read C-07, and two pages
 * that describe one face differently make the pair useless. The way to make the
 * agreement structural rather than a promise is to derive both from one function, so
 * this module builds the face rows with {@link frameFaceSummary} — the same function
 * C-06 lists with — and sums the queue from the same `stats()` read.
 *
 * Three decisions:
 *
 *   1. **One read of a face per answer.** `stats()` is called once per face and the
 *      snapshot feeds both the summary row and the queue row. A second call could
 *      straddle a request and report a face whose counters belong to two instants.
 *   2. **The queue is the sum over this node's faces.** `depth` and `inFlight` are
 *      gauges and `rejected` a counter, and adding them answers "how much work is
 *      queued on this node", which is the question the field exists for. A node with
 *      one face reports exactly what C-07 reports for it; that identity is asserted
 *      by a test rather than left to the reader.
 *   3. **A group's committed position is the position C-11 already reports.** The
 *      `positions` map is projected from the same `GroupSummary` objects, so a
 *      status page cannot show a commit index that the group endpoint contradicts.
 *
 * Nothing is invented for what the host does not own: no group callback means no
 * groups and no positions, and no federation callback means `null` — the field's
 * documented "this node does not federate", which is different from a federation
 * report of zeroes.
 *
 * @module @agentix-e/db-cluster
 */

import type { FederationReport, GroupSummary, NodeStatus, StatusPort } from '@agentix-e/db-node/control';

import type { FrameFace } from '../../edge/face.js';
import { frameFaceSummary } from './FacesControlPort.js';

/** One face this node owns, under the name operators use for it. */
export interface StatusFaceSource {
  readonly faceId: string;
  readonly face: FrameFace;
}

/** What a host may supply. Every member is optional; an empty node is a valid one. */
export interface StatusControlOptions {
  /** Every in-process face. Summed for the queue row and listed in the face rows. */
  readonly faces?: readonly StatusFaceSource[];
  /**
   * The group summaries this node reports.
   *
   * The same callback C-11 is assembled from, not a second query against the groups:
   * a status page that asked the cluster on its own would be free to disagree with
   * the cluster page, and the operator would have no way to tell which was late.
   */
  readonly groups?: () => readonly GroupSummary[] | Promise<readonly GroupSummary[]>;
  /** The federation report, or `null` when this node does not federate. */
  readonly federation?: () => FederationReport | null | Promise<FederationReport | null>;
}

/** Assemble C-02 from the callbacks a host can really answer. */
export function statusControlPort(options: StatusControlOptions): StatusPort {
  const faces = options.faces ?? [];
  return {
    read: async (): Promise<NodeStatus> => {
      const summaries = [];
      let depth = 0;
      let inFlight = 0;
      let rejected = 0;

      for (const source of faces) {
        const stats = source.face.stats();
        summaries.push(frameFaceSummary(source.faceId, stats));
        depth += stats.queueDepth;
        inFlight += stats.inFlight;
        rejected += stats.rejected;
      }

      const groups = options.groups === undefined ? [] : await options.groups();
      const positions: Record<string, number> = {};
      for (const group of groups) positions[group.groupId] = group.commitIndex;

      return {
        faces: summaries,
        groups,
        federation: options.federation === undefined ? null : await options.federation(),
        queue: { depth, inFlight, rejected },
        positions,
      };
    },
  };
}
