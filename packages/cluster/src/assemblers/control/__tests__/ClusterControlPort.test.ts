/**
 * The cluster control port against a real Raft node.
 *
 * Nothing here is a stub: a `RaftGroupManager` over a real `NodeTransport` with
 * real TLS certificates, real SQLite storage per shard, and real proposals. The
 * assertions are about what the port reports *after* the cluster has done
 * something, because an adapter that reads a live object is only worth having if
 * it reports the live value.
 *
 * Acceptance criteria:
 *   AC-C1  two groups on one node are reported separately, with their own
 *          leader, term and commit index
 *   AC-C2  the local replica's match index is its last log index and its
 *          `nextIndex` is `null` — a leader has nothing to send itself
 *   AC-C3  an unknown or non-canonical group id is absent (`null`), never a
 *          fabricated group
 *   AC-C4  the leader's data port comes from the host's port mapping, and `0`
 *          is reported as `null` because no client can connect to it
 *   AC-C5  a checkpoint after a write reports `taken: true`; a second one with
 *          nothing new applied reports `taken: false`
 *   AC-C6  an aggregate checkpoint reports the lowest boundary of the groups
 *          it covered
 *   AC-C7  `positions()` is the commit index per group, and grows with a write
 *   AC-C8  the host's `members`, `pid`, `restoreState` and `snapshotBytes`
 *          callbacks are used where they are supplied, and only there
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { clusterControlPort } from '../ClusterControlPort.js';
import { RaftGroupManager } from '../../../consensus/core/RaftGroupManager.js';
import { NodeTransport } from '../../../consensus/transport/NodeTransport.js';
import {
  EngineBackedReplica,
  encodeSnapshotEnvelope,
  SNAPSHOT_ENVELOPE_VERSION,
} from '../../../engines/EngineBackedReplica.js';
import { MemoryStorageEngine } from '../../../engines/MemoryStorageEngine.js';
import { generateClusterCerts } from '../../../testing/test-certs.js';
import { createTempDir, cleanupTempDir, getFreePorts } from '../../../testing/test-utils.js';

const SHARDS = [1, 2];
const TICK_MS = 50;
const ELECT_TIMEOUT_MS = 30_000;

const outbox = {
  append: async () => undefined,
  appendBatch: async () => undefined,
  write: async () => undefined,
  getLastWrittenIndex: async () => 0,
};

let manager: RaftGroupManager;
let transport: NodeTransport;
let dataDir = '';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Propose a real write and wait until every group has applied it. */
async function writeAndWait(key: string, value: string): Promise<void> {
  const payload = JSON.stringify({ op: 'put', key, value });
  for (const shardId of SHARDS) {
    await manager.propose(shardId, { data: payload });
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const applied = await Promise.all(
      SHARDS.map(async (shardId) => (await manager.getGroup(shardId)!.getProgress()).applied ?? 0),
    );
    if (applied.every((index) => index > 0)) return;
    await sleep(50);
  }
  throw new Error(`shards did not apply ${key}=${value} in time`);
}

beforeAll(async () => {
  NodeTransport.clearAllShared();
  const certs = generateClusterCerts(1);
  const ports = await getFreePorts(1);
  dataDir = createTempDir('control-port');

  transport = new NodeTransport({
    node: { id: 1, host: '127.0.0.1', port: ports[0]! },
    peers: [],
    tls: certs.nodes[0]!,
  });
  await transport.start();

  manager = new RaftGroupManager(outbox, TICK_MS);
  manager.setSharedTransport(transport);
  for (const shardId of SHARDS) {
    manager.registerShardWithReplica(
      shardId,
      new EngineBackedReplica({ shardId, engine: new MemoryStorageEngine() }),
      [{ nodeId: 'node-1', raftIndex: 1 }],
      1,
      { storagePath: join(dataDir, `shard-${shardId}.db`), useInMemoryStorage: false },
    );
  }
  await manager.start();

  const elected = await manager.waitForRaftLeaders(ELECT_TIMEOUT_MS);
  expect(elected).toBe(true);
}, 120_000);

afterAll(async () => {
  await manager?.stop().catch(() => undefined);
  await transport?.stop().catch(() => undefined);
  NodeTransport.clearAllShared();
  if (dataDir) cleanupTempDir(dataDir);
});

describe('the cluster control port over a live node', () => {
  it('AC-C1: reports each group separately, with its own leader, term and commit index', async () => {
    await writeAndWait('a', '1');
    const port = clusterControlPort({ manager });

    const groups = await port.groups!();
    expect(groups.map((group) => group.groupId).sort()).toEqual(['1', '2']);
    for (const summary of groups) {
      const live = manager.getGroup(Number(summary.groupId))!;
      const progress = await live.getProgress();
      expect(summary.replicas).toEqual(['node-1']);
      expect(summary.leaderId).toBe('node-1');
      expect(summary.term).toBe(await live.getTerm());
      expect(summary.commitIndex).toBe(progress.commit);
      expect(summary.commitIndex).toBeGreaterThan(0);
    }
  });

  it('AC-C1b: reports this process as the pid unless the host names another', async () => {
    const port = clusterControlPort({ manager });
    const replicas = await port.replicas!();

    expect(replicas).toHaveLength(SHARDS.length);
    for (const replica of replicas) {
      expect(replica.pid).toBe(process.pid);
      expect(replica.role).toBe('leader');
      // No restore source was supplied, so the state is `unknown` rather than a
      // claim that no restore is happening.
      expect(replica.restore).toBe('unknown');
    }
  });

  it('AC-C2: the local replica holds everything in its log and has nothing queued for itself', async () => {
    const port = clusterControlPort({ manager });
    const detail = await port.group!('1');

    expect(detail).not.toBeNull();
    const progress = await manager.getGroup(1)!.getProgress();
    expect(detail!.replicas).toHaveLength(1);
    expect(detail!.replicas[0]).toEqual({
      replicaId: 'node-1',
      matchIndex: progress.lastLog,
      nextIndex: null,
      appliedIndex: progress.applied,
      state: 'leader',
    });
    expect(detail!.commitIndex).toBe(progress.commit);
    expect(detail!.appliedIndex).toBe(progress.applied);
  });

  it('AC-C3: a group this node does not own is absent, and only canonical ids name one', async () => {
    const port = clusterControlPort({ manager });

    for (const id of ['3', '0', '01', ' 1', '1e0', '+1', 'one', '', '-1', '9007199254740993']) {
      expect(await port.group!(id)).toBeNull();
      expect(await port.leader!(id)).toBeNull();
    }
  });

  it('AC-C4: the leader port is the host mapping, and the default 0 is reported as absent', async () => {
    const port = clusterControlPort({ manager });

    // No port was configured on this manager: `getLocalPgPort()` is 0, which is
    // not an address a client can dial.
    expect(await port.leader!('1')).toMatchObject({
      leaderId: 'node-1',
      leaderPort: null,
      partitioned: false,
    });

    manager.setPgPorts(6_543, {}, '127.0.0.1', false);
    try {
      expect(await port.leader!('1')).toMatchObject({ leaderPort: 6_543 });
    } finally {
      manager.setPgPorts(0, {}, '127.0.0.1', false);
    }
  });

  it('AC-C5: a checkpoint that wrote an envelope says so, and a no-op says that instead', async () => {
    await writeAndWait('b', '2');
    const port = clusterControlPort({ manager });

    const first = await port.checkpoint!('1');
    expect(first).not.toBeNull();
    expect(first!.taken).toBe(true);
    expect(first!.appliedIndex).toBeGreaterThan(0);
    expect(first!.term).toBeGreaterThan(0);
    // No measurement was supplied, so no size is claimed.
    expect(first!.bytes).toBeNull();

    const second = await port.checkpoint!('1');
    expect(second!.taken).toBe(false);
  });

  it('AC-C6: an aggregate checkpoint reports the lowest boundary it reached', async () => {
    const port = clusterControlPort({ manager });
    // Group 2 gets ahead of group 1, so the two boundaries differ and the
    // aggregate has a right answer rather than a convenient one.
    await manager.propose(2, { data: JSON.stringify({ op: 'put', key: 'ahead', value: '1' }) });
    await sleep(200);

    const report = await port.checkpoint!();
    const boundaries = await Promise.all(
      SHARDS.map(async (shardId) => (await manager.getGroup(shardId)!.getProgress()).applied ?? 0),
    );

    expect(report).not.toBeNull();
    expect(report!.appliedIndex).toBe(Math.min(...boundaries));
    expect(report!.taken).toBe(true);
  });

  it('AC-C7: positions are the commit index per group and move with a write', async () => {
    const port = clusterControlPort({ manager });
    const before = await port.positions!();

    await writeAndWait('c', '3');
    const after = await port.positions!();

    for (const shardId of SHARDS) {
      const progress = await manager.getGroup(shardId)!.getProgress();
      expect(after[String(shardId)]).toBe(progress.commit);
      expect(after[String(shardId)]).toBeGreaterThanOrEqual(before[String(shardId)]!);
    }
    expect(after['2']).toBeGreaterThan(before['2']!);
  });

  it('AC-C8: the host callbacks are used where supplied, and nowhere else', async () => {
    manager.setPgPorts(0, {}, '127.0.0.1', false);
    const port = clusterControlPort({
      manager,
      members: (groupId, indices) => indices.map((index) => `${groupId}/replica-${index}`),
      pid: null,
      restoreState: (groupId) => (groupId === '2' ? 'in-progress' : 'none'),
      snapshotBytes: (groupId) => (groupId === '1' ? 4_096 : null),
    });

    const groups = await port.groups!();
    expect(groups[0]!.replicas).toEqual(['1/replica-1']);
    expect(groups[0]!.leaderId).toBe('1/replica-1');

    const replicas = await port.replicas!();
    expect(replicas).toHaveLength(2);
    expect(replicas[0]).toMatchObject({ groupId: '1', nodeId: '1/replica-1', pid: null, role: 'leader' });
    expect(replicas[0]!.restore).toBe('none');
    expect(replicas[1]!.restore).toBe('in-progress');

    const checkpoint = await port.checkpoint!('1');
    expect(checkpoint!.bytes).toBe(4_096);
    const other = await port.checkpoint!('2');
    expect(other!.bytes).toBeNull();
  });

  it('AC-C9: a node that has not started reports the empty log instead of failing', async () => {
    // A registered-but-not-started manager is a real state: a process that is
    // provisioning storage, or one whose start() threw. The control plane can be
    // asked before that point, and "no positions yet" is the true answer.
    const pending = new RaftGroupManager(outbox, TICK_MS);
    pending.registerShardWithReplica(
      1,
      new EngineBackedReplica({ shardId: 1, engine: new MemoryStorageEngine() }),
      [{ nodeId: 'node-1', raftIndex: 1 }],
      1,
      { storagePath: join(dataDir, 'never-started.db'), useInMemoryStorage: false },
    );
    const port = clusterControlPort({ manager: pending });

    expect(await port.groups!()).toEqual([
      { groupId: '1', replicas: ['node-1'], leaderId: null, term: 0, commitIndex: 0 },
    ]);
    expect(await port.group!('1')).toEqual({
      groupId: '1',
      leaderId: null,
      term: 0,
      commitIndex: 0,
      appliedIndex: 0,
      // A node that never started has been handed nothing, so it has refused
      // nothing. `null` is the true answer here, not "unknown": the adapter that
      // would record a refusal exists and has recorded none.
      applyFailure: null,
      // The node has no raft id until init(), so it cannot name itself in its
      // own replica list; the voter row is reported without a self view.
      replicas: [{ replicaId: 'node-1', matchIndex: null, nextIndex: null, appliedIndex: null, state: 'peer' }],
    });
    expect(await port.leader!('1')).toEqual({ leaderId: null, leaderPort: null, term: 0, partitioned: null });
    expect(await port.replicas!()).toEqual([
      {
        groupId: '1',
        nodeId: 'node-unknown',
        pid: process.pid,
        role: 'follower',
        term: 0,
        appliedIndex: 0,
        restore: 'unknown',
      },
    ]);
    expect(await port.checkpoint!()).toEqual({ taken: false, appliedIndex: 0, term: 0, bytes: null });
    expect(await port.positions!()).toEqual({ '1': 0 });
  });

  it('AC-C10: a node with no groups reports an empty surface, not a missing one', async () => {
    const empty = new RaftGroupManager(outbox, TICK_MS);
    const port = clusterControlPort({ manager: empty });

    expect(await port.groups!()).toEqual([]);
    expect(await port.replicas!()).toEqual([]);
    expect(await port.positions!()).toEqual({});
    // Nothing to checkpoint: `taken: false` and no boundary, which is what a
    // host that has not registered a shard should report.
    expect(await port.checkpoint!()).toEqual({ taken: false, appliedIndex: 0, term: 0, bytes: null });
    // A named group on a node with none is absence, not an empty report.
    expect(await port.checkpoint!('1')).toBeNull();
  });

  it('refuses a checkpoint for a group that does not exist instead of reporting nothing happened', async () => {
    const port = clusterControlPort({ manager });
    expect(await port.checkpoint!('9')).toBeNull();
    expect(await port.checkpoint!('nope')).toBeNull();
  });

  it('AC-C11: runs the linearizability drill on a caller-supplied history', async () => {
    const port = clusterControlPort({ manager });

    const report = await port.verifyLinearizability!({
      history: [
        { type: 'call', clientId: 'c1', operation: 'write', key: 'k', time: 0, value: 'v1' },
        { type: 'return', clientId: 'c1', operation: 'write', key: 'k', time: 1, value: 'v1' },
        { type: 'call', clientId: 'c1', operation: 'read', key: 'k', time: 2 },
        { type: 'return', clientId: 'c1', operation: 'read', key: 'k', time: 3, value: 'v1' },
      ],
    });

    expect(report.linearizable).toBe(true);
    expect(report.fuzzyValid).toBe(true);
    expect(report.detail).toBeNull();
  });

  it('AC-C12: drills the envelope the host hands over, and says which one it used', async () => {
    const held = encodeSnapshotEnvelope({ shardId: 1, index: 4, term: 2, payload: Buffer.from('state', 'utf8') });
    const withBytes = clusterControlPort({ manager, readSnapshot: () => held });
    const without = clusterControlPort({ manager });

    const drilled = await withBytes.verifySnapshot!();
    expect(drilled.version).toBe(SNAPSHOT_ENVELOPE_VERSION);
    expect(drilled.corruptRejected).toBe(true);
    expect(drilled.detail).toContain('the envelope this node holds');

    // A host that cannot hand over bytes still gets the decoder checked, and the
    // report says the envelope was synthesized rather than pretending otherwise.
    const synthesized = await without.verifySnapshot!();
    expect(synthesized.corruptRejected).toBe(true);
    expect(synthesized.detail).toContain('a synthesized envelope');
  });
});
