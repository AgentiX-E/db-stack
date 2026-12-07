/**
 * C-02, assembled so that it cannot contradict the pages it is read beside.
 *
 * The status page is not tested for its own fields alone. Each case here pins one
 * agreement: the face row is the row C-06 lists, the queue row is the sum of the
 * counters C-07 reports for those faces, and a group's committed position is the
 * position C-11 reports for it. A status page that assembled its own view would be
 * free to disagree with all three, and an operator reading both would have no way to
 * tell which one was late.
 *
 * The other half is absence: a node with no groups, no federation and no faces is a
 * valid node, and the answer says so with `[]`, `null` and zeroes rather than
 * inventing a group to have something to report.
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { GroupSummary } from '@agentix-e/db-node/control';

import { FrameFace } from '../../../edge/face.js';
import { encodeFrame } from '../../../edge/framing.js';
import { startWireServer, type WireServer } from '../../../edge/__tests__/wire-server.js';
import { frameFacePort } from '../FacesControlPort.js';
import { statusControlPort } from '../StatusControlPort.js';

const running: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.();
  }
});

async function upstream(): Promise<WireServer> {
  const server = await startWireServer(async (message, socket) => {
    socket.write(encodeFrame({ id: message['id'], ok: true, data: { accepted: true } }));
  });
  running.push(() => server.close());
  return server;
}

async function faceInFrontOf(upstreamPort: number): Promise<FrameFace> {
  const face = new FrameFace({
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { host: '127.0.0.1', port: upstreamPort },
    requestTimeoutMs: 2_000,
  });
  await face.listen();
  running.push(() => face.close(100));
  return face;
}

function groupOf(groupId: string, commitIndex: number): GroupSummary {
  return { groupId, replicas: ['a', 'b', 'c'], leaderId: 'a', term: 3, commitIndex };
}

describe('statusControlPort', () => {
  it('answers for a node that owns nothing, without inventing what to report', async () => {
    const status = await statusControlPort({}).read!();

    // Empty, not fabricated: `federation: null` is the documented "this node does not
    // federate", and a report of zeroes would claim a federation that keeps counters.
    expect(status).toEqual({
      faces: [],
      groups: [],
      federation: null,
      queue: { depth: 0, inFlight: 0, rejected: 0 },
      positions: {},
    });
  });

  it('reports a face exactly as C-06 lists it, and its counters as C-07 counts them', async () => {
    const face = await faceInFrontOf((await upstream()).port);
    const fromStatus = await statusControlPort({ faces: [{ faceId: 'edge-a', face }] }).read!();
    const faces = frameFacePort({ faceId: 'edge-a', face });
    const fromFaces = await faces.list!();
    const detail = await faces.describe!('edge-a');
    const stats = face.stats();

    // Structural, not merely equal by luck: both rows come from `frameFaceSummary`.
    // A status page that built its own row would be free to report a different
    // `currentPort`, and `currentPort` is what changes when a reload lands.
    expect(fromStatus.faces).toEqual(fromFaces);
    expect(fromStatus.faces[0]!.port).toBe(stats.port);
    expect(fromStatus.faces[0]!.pid).toBe(stats.pid);
    expect(fromStatus.queue.depth).toBe(detail!.queueDepth);
    expect(fromStatus.queue.inFlight).toBe(stats.inFlight);
    expect(fromStatus.queue.rejected).toBe(stats.rejected);
  });

  it('sums the queue over this node’s faces, and keeps the order it was given', async () => {
    const port = (await upstream()).port;
    const first = await faceInFrontOf(port);
    const second = await faceInFrontOf(port);
    const status = await statusControlPort({
      faces: [
        { faceId: 'edge-a', face: first },
        { faceId: 'edge-b', face: second },
      ],
    }).read!();

    expect(status.faces.map((face) => face.faceId)).toEqual(['edge-a', 'edge-b']);
    // The gauges are added because the question the field answers is "how much work
    // is queued on this node". With both faces idle the answer is zero, and the sum
    // is pinned against the two faces individually rather than against a constant.
    expect(status.queue.depth).toBe(first.stats().queueDepth + second.stats().queueDepth);
    expect(status.queue.inFlight).toBe(first.stats().inFlight + second.stats().inFlight);
    expect(status.queue.rejected).toBe(first.stats().rejected + second.stats().rejected);
  });

  it('adds every queue counter, and two faces that differ prove it is an addition', async () => {
    // The case above sums two *idle* faces, which is the one arrangement in which
    // `+=` and `-=` produce the same number: both are zero. A mutant made that
    // concrete — three `AssignmentOperator` mutants survived the whole file. The
    // contract this port depends on is `stats()` and nothing else, so the two faces
    // here are the smallest objects that satisfy it: a real `FrameFace` cannot be
    // driven to a chosen queue depth and rejection count on demand.
    const busy = (queueDepth: number, inFlight: number, rejected: number): FrameFace =>
      ({
        stats: () => ({
          pid: 4_242,
          port: 7_001,
          served: 0,
          rejected,
          upstreamErrors: 0,
          redirects: 0,
          maxObservedInFlight: inFlight,
          inFlight,
          queueDepth,
          draining: false,
          upstreamPort: 7_002,
          cachedStateEntries: 0,
        }),
      }) as unknown as FrameFace;

    const status = await statusControlPort({
      faces: [
        { faceId: 'edge-a', face: busy(3, 2, 1) },
        { faceId: 'edge-b', face: busy(5, 4, 2) },
      ],
    }).read!();

    // Every component is named: a sum that dropped one of them would still be a
    // plausible number, which is why each is asserted rather than the total.
    expect(status.queue).toEqual({ depth: 8, inFlight: 6, rejected: 3 });
  });

  it('reads a face once per answer, so its row and its queue entry describe one instant', async () => {
    const face = await faceInFrontOf((await upstream()).port);
    const original = face.stats.bind(face);
    let reads = 0;
    face.stats = () => {
      reads += 1;
      return original();
    };

    await statusControlPort({ faces: [{ faceId: 'edge-a', face }] }).read!();

    // Two reads could straddle a request and produce a row whose counters belong to
    // one instant and a queue that belongs to the next — a disagreement inside a
    // single answer, which is the failure a status page exists to avoid.
    expect(reads).toBe(1);
  });

  it('projects a group’s committed position from the summary the cluster page serves', async () => {
    const groups = [groupOf('shard-1', 42), groupOf('shard-2', 0)];
    let calls = 0;
    const status = await statusControlPort({
      groups: () => {
        calls += 1;
        return groups;
      },
    }).read!();

    // Index 0 is a real position — the empty log — so it is reported rather than
    // omitted: a map without `shard-2` would say "no group", and there is one.
    expect(status.positions).toEqual({ 'shard-1': 42, 'shard-2': 0 });
    expect(status.groups).toBe(groups);
    expect(calls).toBe(1);
  });

  it('awaits the callbacks on every answer, so a status is never a stale copy', async () => {
    let commit = 1;
    const port = statusControlPort({
      groups: async () => [groupOf('shard-1', commit)],
      federation: async () => null,
    });

    expect((await port.read!()).positions['shard-1']).toBe(1);
    commit = 9;
    // Re-read, not remembered: a cached status is a historical claim dressed as a
    // current one, and the operator cannot tell the difference from the page.
    expect((await port.read!()).positions['shard-1']).toBe(9);
  });

  it('carries a federation report through unchanged when the host has one', async () => {
    const report = {
      nodeId: 'node-a',
      dc: 'dc-1',
      lsn: 17,
      selfRoot: null,
      selfEntries: null,
      counters: {
        sweeps: 1,
        requestsSent: 2,
        repliesSent: 3,
        repliesReceived: 4,
        pushesSent: 5,
        pushesReceived: 6,
        fetchesSent: 7,
        fetchesAnswered: 8,
        fetchEntriesSent: 9,
        fetchEntriesReceived: 10,
        entriesApplied: 11,
        entriesSkipped: 12,
        conflicts: 13,
        pushEntriesSent: 14,
        timeouts: 15,
        malformed: 16,
        unsolicited: 17,
      },
      peers: [],
      outbox: null,
      lastError: null,
    };

    const status = await statusControlPort({ federation: () => report }).read!();
    expect(status.federation).toBe(report);
  });
});
