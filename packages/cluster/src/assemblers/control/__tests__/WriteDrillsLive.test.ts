/**
 * C-21 / C-22 against a live group: the drills driven through a real commit path.
 *
 * Nothing here is a stub. The seam is `RaftGroup.proposeAt()` on a real
 * `RaftGroupManager` whose log is SQLite and whose apply path is a real
 * `EngineBackedReplica`, so `distinctIndices` is a count of positions Raft actually
 * assigned and `checkpointCompleted` is a count of envelopes this node wrote.
 *
 * Each group of cases starts its own cluster. A burst leaves the apply side far
 * behind the commit side for tens of seconds (measured in this iteration's report
 * as an open defect), and C-22's checkpoints wait for applies by design, so sharing
 * one fixture would let that defect decide whether the persistence drill passes.
 * Isolating them is what makes each case a statement about the drill.
 *
 * Acceptance criteria:
 *   AC-C21a: a burst through the real commit path gets one distinct index per
 *            acknowledgement
 *   AC-C21b: the manager's string overload answers the entry's own position, so
 *            eight concurrent writes report eight positions — the defect the field
 *            was built to expose is fixed rather than documented
 *   AC-C22a: the persistence drill takes real boundaries, each after new applies
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { clusterControlPort } from '../ClusterControlPort.js';
import type { DrillPayload } from '../WriteDrills.js';
import { RaftGroupManager } from '../../../consensus/core/RaftGroupManager.js';
import { NodeTransport } from '../../../consensus/transport/NodeTransport.js';
import { EngineBackedReplica } from '../../../engines/EngineBackedReplica.js';
import { MemoryStorageEngine } from '../../../engines/MemoryStorageEngine.js';
import { generateClusterCerts } from '../../../testing/test-certs.js';
import { createTempDir, cleanupTempDir, getFreePorts } from '../../../testing/test-utils.js';

const SHARD = 1;
const TICK_MS = 50;
const ELECT_TIMEOUT_MS = 30_000;

const outbox = {
  append: async () => undefined,
  appendBatch: async () => undefined,
  write: async () => undefined,
  getLastWrittenIndex: async () => 0,
};

/** One node, one shard, real TLS and a real SQLite log. */
interface LiveNode {
  readonly manager: RaftGroupManager;
  readonly transport: NodeTransport;
  readonly dataDir: string;
}

async function startNode(label: string): Promise<LiveNode> {
  NodeTransport.clearAllShared();
  const certs = generateClusterCerts(1);
  const ports = await getFreePorts(1);
  const dataDir = createTempDir(label);
  const transport = new NodeTransport({
    node: { id: 1, host: '127.0.0.1', port: ports[0]! },
    peers: [],
    tls: certs.nodes[0]!,
  });
  await transport.start();

  const manager = new RaftGroupManager(outbox, TICK_MS);
  manager.setSharedTransport(transport);
  manager.registerShardWithReplica(
    SHARD,
    new EngineBackedReplica({ shardId: SHARD, engine: new MemoryStorageEngine() }),
    [{ nodeId: 'node-1', raftIndex: 1 }],
    1,
    { storagePath: join(dataDir, `shard-${SHARD}.db`), useInMemoryStorage: false },
  );
  await manager.start();

  expect(await manager.waitForRaftLeaders(ELECT_TIMEOUT_MS)).toBe(true);
  return { manager, transport, dataDir };
}

async function stopNode(node: LiveNode): Promise<void> {
  await node.manager.stop().catch(() => undefined);
  await node.transport.stop().catch(() => undefined);
  NodeTransport.clearAllShared();
  cleanupTempDir(node.dataDir);
}

/**
 * The entry one drill write becomes on this engine.
 *
 * The drill answers with an ordinal and the host decides the shape. That division is
 * load-bearing: this engine refuses a payload without an `op`, and raft-core stops
 * the node when an apply throws, so a drill that decided the wire form itself could
 * stop a live node by writing something the engine never learned to read.
 */
function drillEntry(payload: DrillPayload): { command: string; data: string } {
  const key = `drill-${payload.drill}-${payload.ordinal}`;
  return { command: 'put', data: JSON.stringify({ op: 'put', key, value: 'x' }) };
}

describe('C-21 over a live group', () => {
  let live: LiveNode;

  beforeEach(async () => {
    live = await startNode('burst-drill');
  }, 120_000);

  afterEach(async () => {
    await stopNode(live);
  });

  it('AC-C21a: one distinct log position per acknowledgement', async () => {
    const group = live.manager.getGroup(SHARD)!;
    const write = {
      commit: async (payload: DrillPayload) => (await group.proposeAt(drillEntry(payload) as never)).index,
    };
    const port = clusterControlPort({ manager: live.manager, writes: write });

    const report = await port.verifyBurst!({ operations: 8, concurrency: 2 });

    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(8);
    expect(report.maxObservedInFlight).toBe(2);
  }, 60_000);

  it("AC-C21b: the string overload answers the entry's own position", async () => {
    // This overload used to commit and then answer `progress.commit`. Under two
    // writes in flight that is the same number for both, and the drill reported four
    // positions for eight acknowledgements with nothing failing. It now returns the
    // position `proposeAt()` observed for this entry, so the equality below is the
    // regression test for that fix.
    const write = {
      commit: async (payload: DrillPayload) => (await live.manager.propose('1', drillEntry(payload).data)) as number,
    };
    const port = clusterControlPort({ manager: live.manager, writes: write });

    const report = await port.verifyBurst!({ operations: 8, concurrency: 2 });

    expect(report.failed).toBe(0);
    expect(report.distinctIndices).toBe(8);
  }, 60_000);
});

describe('C-22 over a live group', () => {
  let live: LiveNode;

  beforeEach(async () => {
    live = await startNode('persistence-drill');
  }, 120_000);

  afterEach(async () => {
    await stopNode(live);
  });

  it('AC-C22a: counts the boundaries this node wrote, after the applies they cover', async () => {
    const group = live.manager.getGroup(SHARD)!;
    const write = {
      commit: async (payload: DrillPayload) => (await group.proposeAt(drillEntry(payload) as never)).index,
    };
    const port = clusterControlPort({ manager: live.manager, writes: write });

    const report = await port.verifyPersistence!({ commits: 4, checkpoints: 2 });

    expect(report.perCommitCompleted).toBe(4);
    // Both boundaries land after new applies, so both write an envelope. Two
    // checkpoints taken back to back would report one, which is the difference the
    // spread exists to make measurable.
    expect(report.checkpointCompleted).toBe(2);
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0);
  }, 60_000);
});
