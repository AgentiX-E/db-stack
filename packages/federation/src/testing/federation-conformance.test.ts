/**
 * The federation conformance suite is published so that an adapter author can
 * verify a capture engine, outbox store or transport without reading this
 * repository's internals. These cases run the suite itself against the
 * package's reference implementations and prove that a silent adapter fails it.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CDCEngine } from '../replication/CDCEngine';
import { OutboxStore } from '../storage/OutboxStore';
import { InProcessTransport } from '../transport/InProcessTransport';
import type { ICDCEngine } from '../interfaces/replication/ICDCManager';
import type { IOutboxStore } from '../interfaces/outbox/IOutboxStore';
import { runFederationConformance } from './index';

const outboxDirs = new Map<IOutboxStore, string>();
let registryCounter = 0;

runFederationConformance({
  label: 'in-process reference',
  framework: { describe, it },
  capture: {
    create: () => new CDCEngine({ nodeId: 'conformance-node' }),
    produce: (engine, change) => {
      return (engine as CDCEngine).appendChange(change);
    },
    dispose: async () => undefined,
  },
  outbox: {
    create: () => {
      const dir = mkdtempSync(join(tmpdir(), 'federation-conformance-'));
      const store = new OutboxStore({ dataDir: dir, mapSize: 16 * 1024 * 1024 });
      outboxDirs.set(store, dir);
      return store;
    },
    dispose: (store) => {
      const dir = outboxDirs.get(store);
      outboxDirs.delete(store);
      (store as OutboxStore).close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  },
  transport: {
    create: (count) => {
      const key = `federation-conformance-${Date.now()}-${registryCounter++}`;
      const transports = Array.from({ length: count }, (_, index) => {
        const peerId = `peer-${index + 1}`;
        return { peerId, transport: new InProcessTransport({ nodeId: peerId, registryKey: key }) };
      });
      return {
        peers: transports.map((peer) => ({ peerId: peer.peerId, transport: peer.transport })),
        dispose: () => {
          for (const peer of transports) peer.transport.destroy();
          InProcessTransport.resetRegistry(key);
        },
      };
    },
  },
});

describe('federation conformance suite — self-checks', () => {
  it('registers nothing for an adapter with no sections and only the named seams', () => {
    const collected: string[] = [];
    const framework = {
      describe: (_name: string, fn: () => void) => fn(),
      it: (name: string) => {
        collected.push(name);
      },
    };
    runFederationConformance({ label: 'empty', framework });
    expect(collected).toEqual([]);

    runFederationConformance({
      label: 'capture-only',
      framework,
      capture: {
        create: () => new CDCEngine({ nodeId: 'conformance-node' }),
        produce: () => undefined,
      },
    });
    expect(collected).toHaveLength(2);
    expect(collected.some((name) => name.includes('watches and unwatches'))).toBe(true);
    expect(collected.some((name) => name.includes('emits changes'))).toBe(true);
  });

  it('exercises the dead-letter and no-batch shapes of an outbox adapter', async () => {
    const cases: Array<{ name: string; fn: () => void | Promise<void> }> = [];
    const framework = {
      describe: (_name: string, fn: () => void) => fn(),
      it: (name: string, fn: () => void | Promise<void>) => {
        cases.push({ name, fn });
      },
    };
    const dir = mkdtempSync(join(tmpdir(), 'federation-conformance-dead-'));
    const store = new OutboxStore({ dataDir: dir, mapSize: 16 * 1024 * 1024, retryWindowMs: 0 });
    const noBatch = new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'addBatch') return undefined;
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as IOutboxStore;
    try {
      runFederationConformance({
        label: 'shapes',
        framework,
        outbox: {
          create: () => noBatch,
          dispose: () => undefined,
        },
      });
      const deadLetter = cases.find((entry) => entry.name.includes('dead-letter answers'));
      const batch = cases.find((entry) => entry.name.includes('writes a batch'));
      expect(deadLetter).toBeDefined();
      expect(batch).toBeDefined();
      await deadLetter!.fn();
      await batch!.fn();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails a capture adapter that never emits a change', async () => {
    const cases: Array<{ name: string; fn: () => void | Promise<void> }> = [];
    const framework = {
      describe: (_name: string, fn: () => void) => fn(),
      it: (name: string, fn: () => void | Promise<void>) => {
        cases.push({ name, fn });
      },
    };
    const engine = new CDCEngine({ nodeId: 'silent-node' });
    runFederationConformance({
      label: 'silent',
      framework,
      capture: {
        create: () => engine as ICDCEngine,
        produce: () => undefined,
      },
    });
    const emitting = cases.find((entry) => entry.name.includes('emits changes'));
    expect(emitting).toBeDefined();
    await expect(Promise.resolve(emitting!.fn())).rejects.toThrow('timed out waiting for change 0 to be delivered');
  }, 10_000);
});
