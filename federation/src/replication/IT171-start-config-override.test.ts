/**
 * IT-171 — start(config?) must override the config for the whole replication,
 * not only for worker construction.
 *
 * `IMultiLeaderReplication.start(config?: ReplicationConfig)` and the published
 * `api-reference.md` describe the parameter as an optional override. The old
 * implementation read it only when creating workers; every other path — the
 * status the supervisor reads, the targets replicate() writes to, the node id
 * stamped on frames and the retry/pending views — kept using the constructor
 * config. A caller that overrode the target set therefore drained one set while
 * writing to another, and a supervisor saw the old identity and old targets.
 *
 * This suite drives a real in-process transport and a real LMDB outbox: two
 * receivers are registered, the constructor names one and start(config) names
 * the other, and the test observes which one actually receives the frame and
 * what getStatus() reports. No mocks and no weakened assertions.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MultiLeaderReplication } from './MultiLeaderReplication';
import { InProcessTransport } from '../transport/InProcessTransport';
import { OutboxStore } from '../storage/OutboxStore';
import { HLC } from '../hlc/HLC';
import type { ReplicationConfig, ReplicationTarget } from '../interfaces/replication/IMultiLeaderReplication';

interface Fixture {
  replication: MultiLeaderReplication;
  constructorReceiver: InProcessTransport;
  overrideReceiver: InProcessTransport;
  constructorTarget: ReplicationTarget;
  overrideTarget: ReplicationTarget;
  cleanup: () => void;
}

const cleanups: Array<() => void> = [];

function target(nodeId: string): ReplicationTarget {
  return {
    nodeId,
    dc: 'dc-west',
    address: `inproc://it171/${nodeId}`,
    topology: 'cross-dc',
    maxBackoffSeconds: 1,
  };
}

function makeFixture(): Fixture {
  const key = `it171-${Math.random().toString(36).slice(2)}`;
  InProcessTransport.resetRegistry(key);

  const sender = new InProcessTransport({ nodeId: 'node-a', registryKey: key });
  const constructorReceiver = new InProcessTransport({ nodeId: 'node-old', registryKey: key });
  const overrideReceiver = new InProcessTransport({ nodeId: 'node-new', registryKey: key });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it171-mlr-'));
  const outbox = new OutboxStore({ dataDir: dir, mapSize: 8 * 1024 * 1024 });

  const constructorTarget = target('node-old');
  const overrideTarget = target('node-new');
  const config: ReplicationConfig = {
    nodeId: 'node-a',
    dc: 'dc-east',
    curveDir: dir,
    acknowledgement: 'none',
    tickMs: 10,
    batchSize: 100,
    targets: [constructorTarget],
  };

  const replication = new MultiLeaderReplication({
    transport: sender,
    outbox,
    config,
    hlc: new HLC('node-a'),
  });

  const cleanup = () => {
    replication.stop();
    outbox.close();
    sender.destroy();
    constructorReceiver.destroy();
    overrideReceiver.destroy();
    InProcessTransport.resetRegistry(key);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);

  return { replication, constructorReceiver, overrideReceiver, constructorTarget, overrideTarget, cleanup };
}

function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (condition()) return resolve();
      if (Date.now() >= deadline) return reject(new Error('condition not met within timeout'));
      setTimeout(poll, 10);
    };
    poll();
  });
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      /* already torn down */
    }
  }
});

describe('IT-171 MultiLeaderReplication start(config?) override', () => {
  it('reports the overridden nodeId, dc and target set in getStatus()', async () => {
    const fix = makeFixture();
    const override: ReplicationConfig = {
      nodeId: 'node-x',
      dc: 'dc-west-override',
      curveDir: 'unused',
      acknowledgement: 'none',
      tickMs: 10,
      batchSize: 100,
      targets: [fix.overrideTarget],
    };

    await fix.replication.start(override);
    const status = await fix.replication.getStatus();

    expect(status.nodeId).toBe('node-x');
    expect(status.dc).toBe('dc-west-override');
    expect(status.targets.map((t) => t.targetNodeId)).toEqual(['node-new']);
  });

  it('replicates to the overridden target, not the constructor target', async () => {
    const fix = makeFixture();
    const constructorFrames: unknown[] = [];
    const overrideFrames: unknown[] = [];
    fix.constructorReceiver.onMessage((m) => constructorFrames.push(m));
    fix.overrideReceiver.onMessage((m) => overrideFrames.push(m));

    const override: ReplicationConfig = {
      nodeId: 'node-a',
      dc: 'dc-west-override',
      curveDir: 'unused',
      acknowledgement: 'none',
      tickMs: 10,
      batchSize: 100,
      targets: [fix.overrideTarget],
    };

    await fix.replication.start(override);
    await fix.replication.replicate(1, 'payload', 'exec');

    // The overridden receiver must really receive the frame; the constructor
    // receiver must receive nothing, because replicate() wrote only for the
    // target named at start().
    await waitFor(() => overrideFrames.length > 0);
    expect(overrideFrames.length).toBeGreaterThan(0);
    expect(constructorFrames).toHaveLength(0);
  });

  it('scopes the pending-count view to the overridden targets', async () => {
    const fix = makeFixture();
    const override: ReplicationConfig = {
      nodeId: 'node-a',
      dc: 'dc-west-override',
      curveDir: 'unused',
      acknowledgement: 'none',
      tickMs: 10,
      batchSize: 100,
      targets: [fix.overrideTarget],
    };

    await fix.replication.start(override);
    const counts = await fix.replication.getPendingCounts();

    expect(Object.keys(counts)).toContain('node-new');
    expect(Object.keys(counts)).not.toContain('node-old');
  });
});
