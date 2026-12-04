/**
 * IT-174 — getStatus() must expose real link reachability, not worker liveness.
 *
 * targets[].connected was worker.running: a worker whose link was partitioned
 * still reported connected=true, hiding an outage. The legacy boolean is kept
 * for compatibility, and a new optional linkState ('reachable' |
 * 'unreachable') reports the transport's actual peer view. The replication
 * layer remains a single non-emitter for high-lag: only HealthMonitor emits.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MultiLeaderReplication } from './MultiLeaderReplication';
import { InProcessTransport } from '../transport/InProcessTransport';
import { OutboxStore } from '../storage/OutboxStore';
import { HLC } from '../hlc/HLC';
import type { ReplicationConfig } from '../interfaces/replication/IMultiLeaderReplication';

const cleanups: Array<() => void> = [];

function fixture() {
  const key = `it174-${Math.random().toString(36).slice(2)}`;
  InProcessTransport.resetRegistry(key);
  const sender = new InProcessTransport({ nodeId: 'node-a', registryKey: key });
  const receiver = new InProcessTransport({ nodeId: 'node-b', registryKey: key });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it174-link-'));
  const outbox = new OutboxStore({ dataDir: dir, mapSize: 8 * 1024 * 1024 });
  const config: ReplicationConfig = {
    nodeId: 'node-a',
    dc: 'dc-east',
    curveDir: dir,
    acknowledgement: 'none',
    tickMs: 20,
    targets: [
      {
        nodeId: 'node-b',
        dc: 'dc-west',
        address: 'inproc://it174/node-b',
        topology: 'cross-dc',
        maxBackoffSeconds: 1,
      },
    ],
  };
  const replication = new MultiLeaderReplication({
    transport: sender,
    outbox,
    config,
    hlc: new HLC('node-a'),
  });
  cleanups.push(() => {
    replication.stop();
    outbox.close();
    sender.destroy();
    receiver.destroy();
    InProcessTransport.resetRegistry(key);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { replication, receiver };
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

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('IT-174 replication status linkState', () => {
  it('reports reachable with the legacy connected boolean intact', async () => {
    const { replication } = fixture();
    await replication.start();
    const target = (await replication.getStatus()).targets[0]!;
    expect(target.connected).toBe(true);
    expect(target.linkState).toBe('reachable');
  });

  it('reports unreachable while the worker is still running (outage no longer hidden)', async () => {
    const { replication, receiver } = fixture();
    await replication.start();
    receiver.partition();
    // The worker loop reads the link on its next tick; getStatus derives from
    // the live transport view so the very next read already reflects it.
    await settle(80);
    const target = (await replication.getStatus()).targets[0]!;
    expect(target.connected).toBe(true); // legacy: worker.running
    expect(target.linkState).toBe('unreachable'); // authoritative link view
  });

  it('returns to reachable after heal', async () => {
    const { replication, receiver } = fixture();
    await replication.start();
    receiver.partition();
    await settle(60);
    expect((await replication.getStatus()).targets[0]!.linkState).toBe('unreachable');
    receiver.heal();
    expect((await replication.getStatus()).targets[0]!.linkState).toBe('reachable');
  });

  it('never emits high-lag from the replication layer (single owner is HealthMonitor)', async () => {
    const { replication } = fixture();
    let fired = 0;
    replication.onHighLag(() => {
      fired++;
    });
    await replication.start();
    await replication.replicate(0, 'pending change');
    await settle(120);
    expect(fired).toBe(0);
  });
});
