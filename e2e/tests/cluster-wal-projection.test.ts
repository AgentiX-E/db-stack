/**
 * E2E — the WAL projection over a real cluster: the acknowledgement, and the
 * position that keeps it.
 *
 * Acceptance criteria covered:
 *   AC-C28  the read-only view answers, on every node, with the entries consensus
 *           acknowledged — at the indexes the writer was told, in order, with the
 *           payload it sent
 *   AC-C29  after a SIGKILL and a restart on the same data directory, every
 *           acknowledged index is still accounted for: either readable from the log,
 *           or covered by the snapshot boundary the view reports
 *   AC-C30  the view refuses to write, in a real process, and the head does not move
 *
 * Why this is a separate suite
 * ----------------------------
 * `RaftLogWalStorage` has unit tests against a stand-in source. Those prove the
 * arithmetic — `length()` is the retained width, not the last index. They cannot
 * prove the binding: whether `adapterLogSource` reads the log the *node* is writing,
 * whether the entries it hands back are the ones a client was promised, or whether
 * the projection still answers after the process that held it was killed. All three
 * are properties of a running cluster, so all three are asserted here against three
 * OS processes talking TLS 1.3 with mutual certificate verification.
 *
 * The invariant under test
 * ------------------------
 * A `propose` that returned an index is a promise: that entry is durable in the
 * log at every replica, and a consumer may read it back by position. Compaction
 * moves the floor, so "readable" is not the whole promise — an index below the floor
 * must be inside the snapshot the same view reports. Anything else is an
 * acknowledgement with nothing behind it, which is the one failure a WAL exists to
 * prevent.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  type ChildNode,
  type ClusterNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnRaftNode,
  waitUntil,
} from '../harness/support';

const NODE_COUNT = 3;
/**
 * Small enough that 24 writes cross the boundary several times: a projection that
 * only ever saw an uncompacted log (floor at 1) would pass the first case and fail
 * the restart one for the wrong reason.
 */
const SNAPSHOT_INTERVAL = 8;
const WRITES = 24;

const dirs: string[] = [];
let nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;
let specs: ClusterNodeSpec[] = [];

/** One entry as the view returned it. `data` is the payload the writer sent. */
interface WalEntry {
  index: number;
  term: number;
  data: string;
}

/** What one node's projection said. */
interface WalReport {
  length: number;
  first: number | null;
  last: number | null;
  snapshot: { lastIncludedIndex: number; lastIncludedTerm: number; groupId: string } | null;
  entries: WalEntry[];
}

interface AppendReport {
  append: { success: boolean; error: string | null };
  before: number | null;
  after: number | null;
}

/** Every acknowledged write, in the order the leader accepted it. */
const acked: Array<{ key: string; index: number }> = [];

async function findLeader(active: ChildNode[], timeoutMs = 45_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of active) {
        if (node.exited) continue;
        try {
          const status = await node.status<{ isLeader: boolean }>();
          if (status.isLeader) return node;
        } catch {
          // still electing
        }
      }
      return undefined;
    },
    timeoutMs,
    'a leader to be elected',
    250,
  );
}

/**
 * Read the projection in the process that owns the log.
 *
 * Read from index 1 on purpose: the adapter clamps a request below the retained
 * floor up to the floor, so "from 1" is "everything you still have" — the exact
 * question a consumer asks after a restart, and the one a view that silently
 * returned a hole would answer wrongly.
 */
async function readWal(node: ChildNode, range?: { from: number; to: number }): Promise<WalReport> {
  return node.request<WalReport>('wal', range === undefined ? {} : { ...range }, 'wal', 20_000);
}

/** The `wal` reply that carries an append attempt. */
async function attemptAppend(node: ChildNode, data: string): Promise<AppendReport> {
  return node.request<AppendReport>('wal:append', { data }, 'wal', 20_000);
}

/** The key an entry carries, or null when the payload is not one of ours. */
function keyOf(entry: WalEntry): string | null {
  try {
    const parsed = JSON.parse(entry.data) as { key?: unknown };
    return typeof parsed.key === 'string' ? parsed.key : null;
  } catch {
    return null;
  }
}

/**
 * The indexes an acknowledgement is still backed by.
 *
 * Split from the assertion so the failure message can say *which* index fell
 * through, not merely that the sets differ — an index inside neither range is the
 * one fact that cannot be recovered from a count.
 */
function unbacked(report: WalReport, promised: readonly number[]): number[] {
  const readable = new Set(report.entries.map((entry) => entry.index));
  const covered = report.snapshot?.lastIncludedIndex ?? 0;
  return promised.filter((index) => !readable.has(index) && index > covered);
}

async function startCluster(): Promise<void> {
  nodes = specs.map((spec) => spawnRaftNode(spec));
  await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));
}

async function write(leader: ChildNode, key: string): Promise<void> {
  const answer = await leader.propose(JSON.stringify({ key, value: key }));
  if (!answer.ok) throw new Error(`proposal ${key} was refused: ${answer.error}`);
  acked.push({ key, index: answer.index });
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const baseDir = makeTempDir('wal-projection');
  dirs.push(baseDir);

  specs = Array.from({ length: NODE_COUNT }, (_, i) => ({
    id: i + 1,
    host: '127.0.0.1',
    port: ports[i]!,
    dataDir: join(baseDir, `node-${i + 1}`),
    cert: certs.nodes[i]!,
    peers: [],
    electionTick: 10,
    heartbeatTick: 3,
    snapshotInterval: SNAPSHOT_INTERVAL,
  }));
  for (const spec of specs) {
    spec.peers = specs
      .filter((peer) => peer.id !== spec.id)
      .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
  }

  await startCluster();
}, 120_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate()));
  for (const dir of dirs) removeTempDir(dir);
});

describe('WAL projection on a real cluster (mTLS, separate processes)', () => {
  it('AC-C28: every node answers with the entries it acknowledged, at the promised indexes', async () => {
    const leader = await findLeader(nodes);
    for (let i = 0; i < WRITES; i += 1) await write(leader, `wal-${i}`);

    const promised = acked.map((entry) => entry.index);
    const expectedLast = Math.max(...promised);

    // Followers receive asynchronously; the durable fact is their log reaching the
    // last acknowledged index, so wait for that rather than racing replication.
    const reports = await Promise.all(
      nodes.map(async (node) => {
        const report = await waitUntil(
          async () => {
            const current = await readWal(node);
            return current.last !== null && current.last >= expectedLast ? current : undefined;
          },
          60_000,
          `${node.label} to retain the last acknowledged index ${expectedLast}`,
          250,
        );
        return { node, report };
      }),
    );

    for (const { node, report } of reports) {
      // The view returned the log in order, with no gap: a consumer streaming it
      // would not have to renumber anything.
      const indexes = report.entries.map((entry) => entry.index);
      for (let i = 1; i < indexes.length; i += 1) {
        expect(indexes[i], `${node.label}: entries out of order at position ${i}`).toBe(indexes[i - 1]! + 1);
      }

      // `length()` counts what is retained. On a compacted log that is the width of
      // the window, not the position of its end — the distinction that makes the
      // number usable for sizing a batch.
      expect(report.length, `${node.label}: length disagrees with the served window`).toBe(
        report.last! - report.first! + 1,
      );

      // The promise: each acknowledged index is either in the window or inside the
      // snapshot the same view reports. Nothing acknowledged may be neither.
      expect(unbacked(report, promised), `${node.label}: acknowledged indexes with nothing behind them`).toEqual([]);

      // And the payloads survived: the entry at the promised index carries the key
      // the writer sent, read back by position rather than by scanning for it.
      const byIndex = new Map(report.entries.map((entry) => [entry.index, entry]));
      for (const { key, index } of acked) {
        const entry = byIndex.get(index);
        if (entry === undefined) continue; // compacted away; covered above
        expect(keyOf(entry), `${node.label}: entry ${index} is not the write ${key}`).toBe(key);
      }
    }

    // At least one node must have compacted, or the suite is silently testing an
    // uncompacted log and the restart case below would prove nothing about snapshots.
    const compacted = reports.filter(({ report }) => report.snapshot !== null && report.first! > 1);
    expect(
      compacted.length,
      `no node compacted the log (interval ${SNAPSHOT_INTERVAL}, ${WRITES} writes)`,
    ).toBeGreaterThan(0);

    for (const { node, report } of compacted) {
      // The floor begins right after the boundary the view itself reports. A view
      // whose two answers disagreed would send a stream into a range it cannot serve.
      expect(report.first, `${node.label}: retained floor does not follow the snapshot boundary`).toBe(
        report.snapshot!.lastIncludedIndex + 1,
      );
      expect(report.snapshot!.groupId).toBe('shard-1');
    }
  }, 180_000);

  it('AC-C29: after SIGKILL the restarted node still answers for every acknowledged index', async () => {
    const leader = await findLeader(nodes);
    const victim = nodes.find((node) => node !== leader)!;
    const spec = specs.find((candidate) => `node-${candidate.id}@${candidate.port}` === victim.label)!;

    const before = await readWal(victim);
    const promised = acked.map((entry) => entry.index);
    const expectedLast = Math.max(...promised);
    expect(before.last, 'the node being killed must already hold every acknowledged index').toBeGreaterThanOrEqual(
      expectedLast,
    );

    // A genuine crash: no stop command, no flush, no chance to persist anything the
    // process was still holding.
    victim.kill('SIGKILL');
    await victim.waitForExit(15_000);
    expect(victim.exited).toBe(true);

    const revived = spawnRaftNode(spec);
    nodes = nodes.filter((node) => node !== victim).concat(revived);
    await revived.waitForType('ready', 60_000);

    // The log is read from disk by a process that never saw the previous one. This
    // is the case the binding exists for: an in-process stand-in would have kept its
    // entries in memory and answered regardless of whether anything was persisted.
    const after = await waitUntil(
      async () => {
        const current = await readWal(revived);
        return current.last !== null && current.last >= expectedLast ? current : undefined;
      },
      60_000,
      `${revived.label} to answer with its log after the restart`,
      250,
    );

    expect(after.length).toBe(after.last! - after.first! + 1);
    expect(unbacked(after, promised), 'acknowledged indexes the crash left unsupported').toEqual([]);

    // Every acknowledged write must still be accountable, and the ones above the
    // snapshot boundary must still be readable entry for entry — a node that came
    // back with only its snapshot would report a last index it cannot serve.
    const byIndex = new Map(after.entries.map((entry) => [entry.index, entry]));
    const readableWrites = acked.filter(({ index }) => byIndex.has(index));
    expect(readableWrites.length, 'the restarted log serves none of the acknowledged writes').toBeGreaterThan(0);
    for (const { key, index } of readableWrites) {
      expect(keyOf(byIndex.get(index)!), `entry ${index} came back as a different write`).toBe(key);
    }

    // The boundary only ever moves forward across a restart; a snapshot that went
    // backwards would mean the node truncated its log against a snapshot it no
    // longer has.
    expect(after.snapshot?.lastIncludedIndex ?? 0).toBeGreaterThanOrEqual(before.snapshot?.lastIncludedIndex ?? 0);

    // The restarted node is still a working cluster member: the write path did not
    // merely survive, the group did.
    const currentLeader = await findLeader(nodes);
    await write(currentLeader, 'after-restart');
    const settled = await waitUntil(
      async () => {
        const report = await readWal(revived);
        return report.entries.some((entry) => keyOf(entry) === 'after-restart') ? report : undefined;
      },
      45_000,
      'the restarted node to replicate the first post-restart write',
      250,
    );
    expect(unbacked(settled, [acked[acked.length - 1]!.index])).toEqual([]);
  }, 240_000);

  it('AC-C30: the view refuses to write, and the committed head does not move', async () => {
    const leader = await findLeader(nodes);
    const before = await readWal(leader);

    const answer = await attemptAppend(leader, JSON.stringify({ key: 'intruder', value: '1' }));

    expect(answer.append.success).toBe(false);
    // The wording is part of the contract: a refusal that named nothing would send
    // an operator looking for a permissions problem the view does not have.
    expect(answer.append.error).toMatch(/read-only/i);
    expect(answer.before).toBe(before.last);
    // A refusal that still appended would be the failure the wording cannot save.
    expect(answer.after).toBe(before.last);

    // And the group's own log is unchanged: the next write still lands at the index
    // consensus assigns it, immediately after the head the view reported.
    await write(leader, 'after-intrusion');
    const next = acked[acked.length - 1]!;
    expect(next.index).toBe(before.last! + 1);
  }, 90_000);
});
