/**
 * IT-169 — a partitioned target must fire the documented disconnect event.
 *
 * `IMultiLeaderReplication.onTargetDisconnected` promises "Event: fires when a
 * target disconnects". The implementation registered the callback on a private
 * emitter but never emitted `target-disconnected` on any real code path: the
 * worker failure branches only incremented a counter and backed off. This suite
 * drives the real replication with a real in-process transport, partitions the
 * receiver through its real `partition()` method, and observes the public event.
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

interface Fixture {
  replication: MultiLeaderReplication;
  sender: InProcessTransport;
  receiver: InProcessTransport;
  cleanup: () => void;
}

const cleanups: Array<() => void> = [];

function makeFixture(): Fixture {
  const key = `it169-${Math.random().toString(36).slice(2)}`;
  InProcessTransport.resetRegistry(key);

  const sender = new InProcessTransport({ nodeId: 'node-a', registryKey: key });
  const receiver = new InProcessTransport({ nodeId: 'node-b', registryKey: key });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it169-mlr-'));
  const outbox = new OutboxStore({ dataDir: dir, mapSize: 8 * 1024 * 1024 });
  const config: ReplicationConfig = {
    nodeId: 'node-a',
    dc: 'dc-east',
    curveDir: dir,
    acknowledgement: 'none',
    tickMs: 10,
    batchSize: 100,
    targets: [
      {
        nodeId: 'node-b',
        dc: 'dc-west',
        address: 'inproc://it169/node-b',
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

  const cleanup = () => {
    replication.stop();
    outbox.close();
    sender.destroy();
    receiver.destroy();
    InProcessTransport.resetRegistry(key);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return { replication, sender, receiver, cleanup };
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

describe('IT-169 MultiLeaderReplication disconnect event', () => {
  it('fires onTargetDisconnected once when the only target is partitioned', async () => {
    const fix = makeFixture();
    const disconnected: string[] = [];
    fix.replication.onTargetDisconnected((id) => disconnected.push(id));

    await fix.replication.start();
    expect(fix.replication.isPeerReachable('node-b')).toBe(true);
    expect(disconnected).toHaveLength(0);

    fix.receiver.partition();
    expect(fix.replication.isPeerReachable('node-b')).toBe(false);

    // No owed entry exists, so doTick takes the empty-queue path. It still has
    // to observe the link and report the disconnect.
    await waitFor(() => disconnected.length > 0);
    expect(disconnected).toEqual(['node-b']);

    // A later tick must not repeat the event for the same outage.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(disconnected).toEqual(['node-b']);
  });

  it('reports a second disconnect after the link heals and is partitioned again', async () => {
    const fix = makeFixture();
    const disconnected: string[] = [];
    fix.replication.onTargetDisconnected((id) => disconnected.push(id));

    await fix.replication.start();

    fix.receiver.partition();
    await waitFor(() => disconnected.length === 1);
    expect(fix.replication.isPeerReachable('node-b')).toBe(false);

    fix.receiver.heal();
    expect(fix.replication.isPeerReachable('node-b')).toBe(true);
    // Let one idle tick observe the heal and reset the transition flag.
    await new Promise((resolve) => setTimeout(resolve, 60));

    fix.receiver.partition();
    await waitFor(() => disconnected.length === 2);
    expect(disconnected).toEqual(['node-b', 'node-b']);
  });
});
