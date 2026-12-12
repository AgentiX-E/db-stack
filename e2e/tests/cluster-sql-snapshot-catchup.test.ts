/**
 * E2E — a replica that missed the writes, caught up by the envelope a peer produced.
 *
 * The gap this closes
 * -------------------
 * `RaftGroup` hands raft-core two hooks: `takeSnapshot` asks the replica for bytes and
 * `installSnapshot` hands bytes back to it. Until this suite existed, the hooks were
 * measured with `EngineBackedReplica` (whose `snapshot()` frames a `MemoryStorageEngine`)
 * and with the decision register, and never with the harness's `SqlReplica` — the one
 * replica in the tree that is a real SQL engine on disk. So "a lagging replica is caught
 * up from a snapshot and its own engine answers with the writes it never received" was a
 * claim about the middleware with no case anywhere behind it: a middleware that restored
 * the wrong buffer, restored into the wrong shard, or merged instead of replaced would
 * have failed nothing.
 *
 * What makes the case falsifiable
 * -------------------------------
 * Three conditions are arranged rather than awaited, because each of them is a state a
 * loaded runner would otherwise reach by accident:
 *
 *   1. the leader compacts **past** the dead node's position (`snapshotInterval` is 8,
 *      and the case waits for the retained floor to move beyond the victim's last
 *      applied index before restarting it), so the log cannot be the way back;
 *   2. the revived process restores **nothing at boot** — its own envelope does not
 *      exist — so a later `complete` can only have come from a peer;
 *   3. the state it must end up holding includes a **deletion** the victim never saw:
 *      a key it had is removed while it is down, so an install that merged rows instead
 *      of replacing them leaves the row behind and fails the comparison.
 *
 *   S64  the revived replica answers, through its own SQL port, with every value written
 *        while it was down, and with none of the rows the leader no longer has.
 *   S65  the writes arrived as an envelope: the install happened after boot, its boundary
 *        is an index the victim never reached on its own, and the leader had compacted
 *        past it first.
 *
 * The transport is TLS 1.3 with mutual verification, every node is a separate OS process,
 * and the rows are `better-sqlite3` executing the statement the test wrote against state
 * the apply loop built. Nothing here reads the leader's copy and calls it the follower's.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  type ChildNode,
  type ManagerNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnManagerNode,
  waitUntil,
} from '../harness/support';

const SHARD_ID = 1;
const NODE_COUNT = 3;
const TICK_MS = 100;
/** Four seconds: long enough that the restarted node does not depose a live leader. */
const ELECTION_TICK = 40;
/** Eight entries: the leader compacts several times during the workload below. */
const SNAPSHOT_INTERVAL = 8;
/** The writes the victim is not there for. */
const WRITES_WHILE_DOWN = 30;
const KEY = 'quota:catchup';
const DOOMED = `${KEY}:doomed`;

interface KeyRow {
  key: string;
  value: string;
}

interface ReadAnswer {
  rows: Array<Record<string, unknown>>;
  quorumResult: { required: number; quorumMet: boolean; commitQuorum: number };
  barrierCalls: number;
  commitBefore: number;
  commitAfter: number;
  appliedAfter: number;
}

interface ReadRefusal {
  code: string | null;
  name: string | null;
  reason: string | null;
  message: string;
}

type ReadOutcome = { kind: 'answer'; answer: ReadAnswer } | { kind: 'refusal'; refusal: ReadRefusal };

interface RestoreReport {
  state: string;
  index: number;
  wireInstalls: number;
}

interface LogFloor {
  snapshotIndex: number | null;
  floor: number;
}

const dirs: string[] = [];
const nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;
const specs: ManagerNodeSpec[] = [];

/**
 * Ask one process to serve a read through the SQL port, and return whichever answer it
 * gives. Both answers are matched from this request's position in the message log: an
 * earlier answer would otherwise satisfy a later question.
 */
async function sqlRead(node: ChildNode, sql: string, params?: unknown[], timeoutMs = 30_000): Promise<ReadOutcome> {
  const start = node.messages.length;
  node.send({ cmd: 'proposeRead', sql, params });
  const message = await node.waitFor(
    (candidate) =>
      (candidate.type === 'readAnswer' || candidate.type === 'readRefused') &&
      node.messages.indexOf(candidate) >= start,
    timeoutMs,
    'a read answer',
  );
  return message.type === 'readAnswer'
    ? { kind: 'answer', answer: message.data as ReadAnswer }
    : { kind: 'refusal', refusal: message.data as ReadRefusal };
}

/** Every row the node's engine holds, in an order both sides can agree on. */
async function rowsOf(node: ChildNode): Promise<KeyRow[]> {
  const outcome = await sqlRead(node, 'SELECT key, value FROM kv ORDER BY key');
  expect(outcome.kind, 'the replica refused the statements this suite wrote').toBe('answer');
  if (outcome.kind !== 'answer') return [];
  return outcome.answer.rows as unknown as KeyRow[];
}

async function isLeader(node: ChildNode): Promise<boolean> {
  const answer = await node.request<{ isLeader: boolean }>('leader', {}, 'leader', 10_000);
  return answer.isLeader;
}

async function findLeader(active: ChildNode[], timeoutMs = 90_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of active) {
        if (node.exited) continue;
        if (await isLeader(node)) return node;
      }
      return undefined;
    },
    timeoutMs,
    'a leader to be elected',
    250,
  );
}

/** Write through the leader, retrying while an election is still settling. */
async function writeEventually(key: string, value: string, timeoutMs = 90_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no leader was found';
  while (Date.now() < deadline) {
    let leader: ChildNode;
    try {
      leader = await findLeader(nodes, 10_000);
    } catch (error) {
      lastError = String(error);
      continue;
    }
    const answer = await leader.propose(JSON.stringify({ op: 'put', key, value }), 20_000);
    if (answer.ok) return answer.index;
    lastError = answer.error;
  }
  throw new Error(`no write to "${key}" committed within ${timeoutMs} ms: ${lastError}`);
}

/** Remove a key through the leader, so the state a snapshot must carry has lost a row. */
async function deleteEventually(key: string, timeoutMs = 90_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no leader was found';
  while (Date.now() < deadline) {
    let leader: ChildNode;
    try {
      leader = await findLeader(nodes, 10_000);
    } catch (error) {
      lastError = String(error);
      continue;
    }
    const answer = await leader.propose(JSON.stringify({ op: 'del', key }), 20_000);
    if (answer.ok) return answer.index;
    lastError = answer.error;
  }
  throw new Error(`no delete of "${key}" committed within ${timeoutMs} ms: ${lastError}`);
}

async function appliedOf(node: ChildNode): Promise<number> {
  const answer = await node.request<{ commit: number; applied: number }>('applied', {}, 'applied', 15_000);
  return answer.applied;
}

async function waitApplied(node: ChildNode, index: number, timeoutMs = 60_000): Promise<void> {
  await node.request('untilApplied', { index }, 'applied', timeoutMs);
}

async function floorOf(node: ChildNode): Promise<LogFloor> {
  return node.request<LogFloor>('walFloor', {}, 'walFloor', 20_000);
}

async function restoreOf(node: ChildNode): Promise<RestoreReport> {
  return node.request<RestoreReport>('restore', {}, 'restore', 15_000);
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  for (let index = 0; index < NODE_COUNT; index += 1) {
    const dataDir = makeTempDir(`sql-catchup-${index + 1}`);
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
      tickMs: TICK_MS,
      electionTick: ELECTION_TICK,
      replica: 'sql',
      snapshotInterval: SNAPSHOT_INTERVAL,
    });
  }

  for (const spec of specs) nodes.push(spawnManagerNode(spec));
  for (const node of nodes) await node.waitForType('ready', 180_000);
  await findLeader(nodes, 120_000);
}, 300_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
  for (const dir of dirs) removeTempDir(dir);
});

/** The victim, the position it died at, and the leader's state after the workload. */
let victimIndex = -1;
let deadApplied = 0;
let target = 0;

describe('S63 · before anything is written', () => {
  it('no replica holds a snapshot, so the floor below is the whole log', async () => {
    // The claim the compaction case needs in order to mean anything: a floor of 25 has
    // to be a *change*. Measured here, where nothing has been written and nothing can
    // have compacted — the same ordering AC-C51a uses for restore state, and for the
    // same reason: a harness that reported a snapshot unconditionally would make
    // "the leader compacted past the victim" true for the wrong reason.
    for (const node of nodes) {
      const floor = await floorOf(node);
      expect(floor.snapshotIndex, 'a snapshot exists before a single write').toBeNull();
      expect(floor.floor).toBe(1);
      const restore = await restoreOf(node);
      expect(restore).toEqual({ state: 'none', index: 0, wireInstalls: 0 });
    }
  }, 60_000);
});

describe('S64 · the replica that was not there for thirty writes', () => {
  it('is killed after applying a key the leader later deletes, and answers the rest only from an envelope', async () => {
    const doomedIndex = await writeEventually(DOOMED, 'present-before-the-crash');
    const leader = await findLeader(nodes);
    victimIndex = nodes.findIndex((node) => node !== leader);
    expect(victimIndex, 'the group has no follower to kill').toBeGreaterThanOrEqual(0);
    const victim = nodes[victimIndex]!;
    await waitApplied(victim, doomedIndex);

    // The row is in this process's own engine before the kill, read through the port a
    // host would use. Without this the absence asserted below would prove nothing: a row
    // that was never there is absent for the wrong reason.
    const before = await rowsOf(victim);
    expect(before).toEqual([{ key: DOOMED, value: 'present-before-the-crash' }]);
    deadApplied = await appliedOf(victim);

    victim.kill('SIGKILL');
    await victim.waitForExit(15_000);

    for (let round = 0; round < WRITES_WHILE_DOWN; round += 1) {
      await writeEventually(`${KEY}:w${round}`, `value-${round}`);
    }
    await deleteEventually(DOOMED);
    target = await appliedOf(await findLeader(nodes));
  }, 300_000);

  it('leaves a log the victim cannot rejoin: the leader compacts past its position', async () => {
    const leader = await findLeader(nodes);
    // A state the case arranges rather than hopes for. If the floor stayed at the dead
    // node's position, the leader could catch it up from the log and every assertion
    // after this would pass while proving nothing about the envelope.
    const floor = await waitUntil(
      async () => {
        const current = await floorOf(leader);
        return current.floor > deadApplied ? current : undefined;
      },
      120_000,
      `the leader to compact past index ${deadApplied}`,
      250,
    );
    expect(floor.snapshotIndex, 'the floor moved without a snapshot behind it').not.toBeNull();
    expect(floor.floor).toBe(floor.snapshotIndex! + 1);
    expect(floor.floor).toBeGreaterThan(deadApplied);
  }, 180_000);

  it('comes back with every value it never received, and without the row that was deleted', async () => {
    const revived = spawnManagerNode(specs[victimIndex]!);
    nodes[victimIndex] = revived;
    await revived.waitForType('ready', 180_000);

    // Condition 2: this process restored nothing at boot. Its own envelope does not
    // exist, so the `complete` below cannot be an artefact of rebooting.
    const atBoot = await restoreOf(revived);
    expect(atBoot.state, 'the revived node reports a restore it cannot have performed').toBe('none');
    expect(atBoot.wireInstalls).toBe(0);

    // A leader whose log no longer holds what this node needs has one way to answer.
    const installed = await waitUntil(
      async () => {
        const report = await restoreOf(revived);
        return report.wireInstalls >= 1 ? report : undefined;
      },
      180_000,
      'the revived node to be caught up by a snapshot from a peer',
      100,
    );
    expect(installed.state).toBe('complete');
    // One transfer per snapshot boundary the leader reached while this peer was away,
    // never one per proposal. Before the guard in `sendSnapshot` this number equalled
    // the workload below — thirty transfers of the same four envelopes, delivered in
    // twenty-one milliseconds — because every replication decision that found the peer
    // behind started its own full transfer. A real engine pays a restore per transfer,
    // so the count is the cost.
    expect(installed.wireInstalls).toBeGreaterThanOrEqual(1);
    expect(installed.wireInstalls).toBeLessThanOrEqual(4);

    await waitApplied(revived, target, 120_000);

    // The comparison is against the leader's own engine, not against a list this test
    // built: a replica that restored a stale envelope and then applied the tail would
    // still disagree about the row that was deleted, and only a full comparison says so.
    const leader = await findLeader(nodes);
    const survivorRows = await rowsOf(leader);
    const revivedRows = await rowsOf(revived);
    expect(revivedRows).toEqual(survivorRows);

    // Thirty rows: the delete removes the one the victim had, so the total is the
    // workload itself. A merge would have left thirty-one.
    expect(revivedRows).toHaveLength(WRITES_WHILE_DOWN);
    expect(revivedRows.map((row) => row.key)).not.toContain(DOOMED);
    expect(revivedRows.filter((row) => row.key.startsWith(`${KEY}:w`))).toHaveLength(WRITES_WHILE_DOWN);
  }, 300_000);
});

describe('S65 · the envelope, and not the log', () => {
  it('covers an index the victim never reached on its own', async () => {
    const revived = nodes[victimIndex]!;
    const report = await restoreOf(revived);
    expect(report.wireInstalls).toBeGreaterThanOrEqual(1);
    // The boundary the envelope carried is past everything this node had applied when it
    // died, which is the difference between "restored a snapshot of what it knew" and
    // "was given state it could not have produced".
    expect(report.index).toBeGreaterThan(deadApplied);
    // And it is still a follower: the state arrived over the transport, not from a local
    // log replay that happened to include the writes.
    expect(await isLeader(revived)).toBe(false);
  }, 60_000);

  it('keeps the envelope it was given: a second reboot comes back without a peer', async () => {
    // The snapshot a peer sent is written to this node's own storage before it is
    // applied (raft-core saves, then installs). A second SIGKILL is the test of that
    // order: the process gets no chance to flush, and the boot that follows must
    // restore from disk with no peer involved — `wireInstalls` stays at zero.
    const revived = nodes[victimIndex]!;
    revived.kill('SIGKILL');
    await revived.waitForExit(15_000);

    const again = spawnManagerNode(specs[victimIndex]!);
    nodes[victimIndex] = again;
    await again.waitForType('ready', 180_000);

    const atBoot = await restoreOf(again);
    expect(atBoot.state, 'the installed envelope did not survive the kill').toBe('complete');
    expect(atBoot.wireInstalls, 'a peer restored this node after it booted from its own storage').toBe(0);
    expect(atBoot.index).toBeGreaterThan(deadApplied);

    // The envelope covers index 32, and the delete is 33: a restarted node reapplies the
    // entries above the boundary once a leader tells it the commit index, which is why
    // the comparison waits rather than reading the state the instant `ready` arrives.
    // The claim here is about the envelope surviving, not about skipping the tail.
    await waitApplied(again, target, 120_000);
    const leader = await findLeader(nodes);
    expect(await rowsOf(again)).toEqual(await rowsOf(leader));
  }, 300_000);
});

describe('S66 · the state it was given, read back from this node alone', () => {
  it('serves the caught-up rows, and asks for no proof', async () => {
    const revived = nodes[victimIndex]!;
    const rows = await rowsOf(revived);
    expect(rows.find((row) => row.key === `${KEY}:w${WRITES_WHILE_DOWN - 1}`)).toEqual({
      key: `${KEY}:w${WRITES_WHILE_DOWN - 1}`,
      value: `value-${WRITES_WHILE_DOWN - 1}`,
    });
    // The read cost no proof: this is the node's own engine answering, which is the only
    // reason the comparison above is about state rather than about forwarding.
    const outcome = await sqlRead(revived, 'SELECT value FROM kv WHERE key = ?', [`${KEY}:w0`]);
    expect(outcome.kind).toBe('answer');
    if (outcome.kind !== 'answer') return;
    expect(outcome.answer.barrierCalls).toBe(0);
    expect(outcome.answer.rows).toEqual([{ value: 'value-0' }]);
  }, 120_000);
});
