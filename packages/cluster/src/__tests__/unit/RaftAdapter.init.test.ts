/**
 * RaftAdapter — init() coverage tests.
 *
 * Exercises the storage/transport construction branches of init() that the
 * other RaftAdapter test files deliberately avoid. Uses raft-core's
 * MockTransport so the full RaftNode lifecycle (storage, state machine, logger,
 * transport) is exercised for real rather than via `(adapter as any).node`.
 *
 * Acceptance Criteria:
 *   AC 34.40: init succeeds with useInMemoryStorage + custom transport
 *   AC 34.41: init throws without storage and without useInMemoryStorage
 *   AC 34.42: init throws in production mode without durable storage
 *   AC 34.43: init throws when only useInMemoryTransport is set (no transport)
 *   AC 34.44: init throws without any transport
 *   AC 34.45: init with config.storage wraps into SqliteNodeStorage
 *   AC 34.46: init reports through the logger and applies via applyHandler
 *   AC 34.47: a transport cannot be installed before init, and clearing one is a no-op
 *   AC 34.48: a transport installed after init re-points the seam; a wrapper over the
 *             current one is taken as it is, anything else gets a fresh observer
 *   AC 34.49: preVote: false is recorded as a setting that cannot take effect, not
 *             only logged
 *   AC 34.85: quorumMembers gives accounting to a node whose peers are undeclared
 *   AC 34.86: a node with neither peers nor quorumMembers reports no accounting
 *   AC 34.87: checkQuorum: false answers null even when the members are declared
 *   AC 34.88: a persisted configuration is adopted by a node that declared nothing
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { MockTransport } from '@agentix-e/db-raft-core/testing';
import { InMemoryNodeStorage } from '@agentix-e/db-raft-core';
import { RaftAdapter, type RaftConfig } from '../../consensus/core/RaftAdapter';
import { ObservedTransport } from '../../consensus/transport/ObservedTransport';
import { PeerFilter } from '../../consensus/transport/PeerFilter';
import { PartitionTransport } from '../../testing/partition';

// Capture the logger object passed to RaftNode so its debug/warn/error
// callbacks (RaftAdapter lines 316-319) can be invoked directly.
type LoggerFn = (...args: unknown[]) => void;
let capturedLogger: { debug: LoggerFn; info: LoggerFn; warn: LoggerFn; error: LoggerFn } | undefined;

vi.mock('@agentix-e/db-raft-core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agentix-e/db-raft-core')>();
  return {
    ...original,
    RaftNode: class {
      opts: any;
      constructor(opts: any) {
        this.opts = opts;
        capturedLogger = opts.logger;
      }
      async start() {}
      async stop() {}
      async submitCommand() {
        return { success: true, index: 1 };
      }
      getState() {
        return 'follower';
      }
      isLeader() {
        return false;
      }
      getLeaderId() {
        return null;
      }
      getCurrentTerm() {
        return 0;
      }
      getCommittedIndex() {
        return 0;
      }
      getLastApplied() {
        return 0;
      }
      getLastLogIndex() {
        return 0;
      }
      getNodeId() {
        return '1';
      }
      getApplicationState() {
        return null;
      }
      isStarted() {
        return false;
      }
      getEntries() {
        return [];
      }
    },
  };
});

// Capture the ShardStateMachine callbacks so the adapter's applyHandler closure
// can be invoked directly (this exercises lines 264-274 of RaftAdapter).
let capturedApplyHandler: ((data: string) => void) | undefined;
vi.mock('../../consensus/core/ShardStateMachine', () => {
  return {
    ShardStateMachine: class {
      callbacks: any;
      constructor(callbacks: any) {
        this.callbacks = callbacks;
        capturedApplyHandler = callbacks.applyHandler;
      }
      async apply(cmd: any) {
        if (this.callbacks.applyHandler) await this.callbacks.applyHandler(String(cmd.payload));
      }
      getState() {
        return null;
      }
      async takeSnapshot() {
        return Buffer.alloc(0);
      }
      async installSnapshot() {}
    },
  };
});

// Replace SqliteNodeStorage with an in-memory stand-in so the `config.storage`
// branch can be exercised without a real SQLite database. The stand-in is a
// thin wrapper over raft-core's InMemoryNodeStorage, which already conforms to
// the NodeStorage contract that raft-core consumes.
vi.mock('../../consensus/storage/SqliteNodeStorage', () => {
  const { InMemoryNodeStorage: Inner } = require('@agentix-e/db-raft-core');
  return {
    SqliteNodeStorage: class {
      public readonly sqlite: unknown;
      private inner = new Inner();
      constructor(sqlite: unknown) {
        this.sqlite = sqlite;
      }
      get meta() {
        return this.inner.meta;
      }
      get config() {
        return this.inner.config;
      }
      get log() {
        return this.inner.log;
      }
      get snapshot() {
        return this.inner.snapshot;
      }
      async open() {
        return this.inner.open();
      }
      async close() {
        return this.inner.close();
      }
      isOpen() {
        return this.inner.isOpen();
      }
    },
  };
});

// Replace the heavy TCP-backed transports with a MockTransport-backed stand-in
// so the sharedTransport/tcpConfig/storagePath branches can be exercised
// without opening real sockets or SQLite files.
vi.mock('../../consensus/transport/SharedBatchedTransport', () => {
  const { MockTransport: MT } = require('@agentix-e/db-raft-core/testing');
  return {
    SharedBatchedTransport: class {
      private inner = new MT('shared');
      constructor(
        public shared: unknown,
        public shardId: number,
        public selfNodeId: string,
      ) {}
      async start() {
        return this.inner.start();
      }
      async stop() {
        return this.inner.stop();
      }
      isStarted() {
        return this.inner.isStarted();
      }
      onMessage(h: any) {
        return this.inner.onMessage(h);
      }
      send(peer: string, msg: any) {
        return this.inner.send(peer, msg);
      }
    },
  };
});

vi.mock('../../consensus/transport/BatchedRaftTransport', () => {
  const { MockTransport: MT } = require('@agentix-e/db-raft-core/testing');
  return {
    // The constructor argument is recorded because it is the thing under test:
    // `RaftAdapter.init()` used to hand this constructor a copy of seven fields
    // from a locally declared config type, and the two settings that type did not
    // declare never reached the transport.
    transportConfigs: [] as unknown[],
    BatchedRaftTransport: class {
      private inner = new MT('tcp');
      public underlying: any;
      constructor(config: any) {
        (globalThis as any).__transportConfigs ??= [];
        (globalThis as any).__transportConfigs.push(config);
        this.underlying = {
          start: async () => {},
          waitForConnections: async () => {},
          stop: async () => {},
        };
      }
      async start() {
        return this.inner.start();
      }
      async stop() {
        return this.inner.stop();
      }
      isStarted() {
        return this.inner.isStarted();
      }
      onMessage(h: any) {
        return this.inner.onMessage(h);
      }
      send(peer: string, msg: any) {
        return this.inner.send(peer, msg);
      }
    },
  };
});

// Replace SqliteStorage (dynamically imported for storagePath) with a trivial
// stand-in exposing open/getDb/setKv that storagePath path touches.
vi.mock('../../consensus/storage/SqliteStorage', () => {
  return {
    SqliteStorage: class {
      constructor(public opts: any) {}
      open() {}
      close() {}
      getDb() {
        return {};
      }
      getKv() {
        return null;
      }
      setKv() {}
      getSnapshotIndex() {
        return 0;
      }
      getLastIndex() {
        return 0;
      }
      getTerm() {
        return 0;
      }
      appendLogEntry() {}
      getLogEntry() {
        return null;
      }
      getLogEntries() {
        return [];
      }
      truncateLogsFrom() {}
      truncateAllLogs() {}
      compactLogs() {}
      beginBatch() {}
      endBatch() {}
    },
  };
});

function minimalConfig(overrides: Partial<RaftConfig> = {}): RaftConfig {
  return { id: 1, peers: [2, 3], electionTick: 10, heartbeatTick: 3, ...overrides };
}

describe('RaftAdapter transport seam', () => {
  afterEach(() => {
    MockTransport.reset();
    vi.restoreAllMocks();
  });

  it('AC 34.49 — preVote: false is recorded as a setting that cannot take effect', async () => {
    // raft-core pre-votes on every election timeout and exposes no flag to skip it.
    // Logging that is not enough: a warning in a log nobody tails is how a dead
    // setting stays dead, so it is queryable too.
    const adapter = new RaftAdapter(
      minimalConfig({ useInMemoryStorage: true, preVote: false, transport: new MockTransport('1') }),
    );
    await adapter.init();

    expect(adapter.getIgnoredSettings()).toEqual([
      { setting: 'preVote', reason: expect.stringContaining('unconditionally') },
    ]);

    const honoured = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport: new MockTransport('1') }));
    await honoured.init();
    expect(honoured.getIgnoredSettings()).toEqual([]);
  });

  it('AC 34.47 — a transport cannot be installed before init, and clearing one is a no-op', () => {
    // init builds its own transport (from `tcpConfig`, a shared transport or
    // `config.transport`) and would overwrite anything assigned here. Accepting the
    // assignment silently is the exact shape of the bug this seam removed: a
    // transport installed into a field nobody reads.
    const adapter = new RaftAdapter(minimalConfig());

    expect(() => adapter.setTransport(new MockTransport('1'))).toThrow(/before init/);
    expect(adapter.getTransport()).toBeNull();
    expect(() => adapter.setTransport(null)).not.toThrow();
  });

  it('AC 34.48 — a transport installed after init re-points the seam', async () => {
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport: new MockTransport('1') }));
    await adapter.init();

    const replacement = new MockTransport('1');
    adapter.setTransport(replacement);

    // Wrapped in a fresh observer, because the transport in use changed and the old
    // observer sits around a transport this node no longer sends through.
    expect(adapter.getTransport()).toBeInstanceOf(ObservedTransport);
    expect((adapter.getTransport() as unknown as { underlying: unknown }).underlying).toBe(replacement);

    // A wrapper that already contains the observer is taken as it is: re-wrapping it
    // would put a second observer outside the wrapper, where a fabricated answer for
    // a dropped message counts as contact.
    const parted = new PartitionTransport(adapter.getTransport()!);
    adapter.setTransport(parted);
    expect(adapter.getTransport()).toBe(parted);

    // A transport that cannot report connections answers nothing rather than throwing:
    // "no peers" is what a wrapper without the method means, and a diagnostic that
    // throws is worse than one that is empty.
    expect(adapter.getConnectedPeers()).toEqual([]);
  });
});

describe('RaftAdapter.init — storage & transport construction', () => {
  afterEach(() => {
    MockTransport.reset();
    vi.restoreAllMocks();
  });

  // AC 34.40: full happy path with in-memory storage and a custom transport.
  it('init succeeds with useInMemoryStorage + custom transport', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport }));
    const applied: string[] = [];
    await adapter.init((data) => {
      applied.push(data);
    });

    expect((adapter as any).node).not.toBeNull();
    // The adapter uses the transport it was given, one wrapper deep: raft-core holds a
    // seam so that a later transport change is visible to it, and the quorum observer
    // sits inside that seam. Comparing the outer object would assert the wiring, not
    // the transport.
    const chain: unknown[] = [];
    for (let cursor: any = (adapter as any).transport; cursor; cursor = cursor.underlying) chain.push(cursor);
    expect(chain).toContain(transport);

    const node = (adapter as any).node;
    expect(typeof node.submitCommand).toBe('function');
    expect(typeof node.getState).toBe('function');

    await adapter.stop();
  });

  // AC 34.41: no storage and no useInMemoryStorage → throw.
  it('init throws without storage and without useInMemoryStorage', async () => {
    const adapter = new RaftAdapter(minimalConfig());
    await expect(adapter.init()).rejects.toThrow(/requires storagePath/);
  });

  // AC 34.42: production mode requires durable storage.
  it('init throws in production mode without durable storage', async () => {
    const adapter = new RaftAdapter(
      minimalConfig({ environment: 'production', useInMemoryStorage: true, transport: new MockTransport('1') }),
    );
    // useInMemoryStorage builds storage, but production requires storagePath/storage.
    await expect(adapter.init()).rejects.toThrow(/Production mode requires durable/);
  });

  // AC 34.43: useInMemoryTransport alone (no transport) → throw.
  it('init throws when only useInMemoryTransport is set', async () => {
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, useInMemoryTransport: true }));
    await expect(adapter.init()).rejects.toThrow(/InMemoryTransport is not needed/);
  });

  // AC 34.44: no transport at all → throw.
  it('init throws without any transport', async () => {
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true }));
    await expect(adapter.init()).rejects.toThrow(/requires sharedTransport, tcpConfig, or transport/);
  });

  // AC 34.45: config.storage wraps into SqliteNodeStorage.
  it('init with config.storage wraps into SqliteNodeStorage', async () => {
    const fakeStorage = {
      file: ':memory:',
      open: () => {},
      close: () => {},
      compactLogs: () => Promise.resolve(),
    };
    const adapter = new RaftAdapter(minimalConfig({ storage: fakeStorage, transport: new MockTransport('1') }));
    await adapter.init();
    expect((adapter as any).sqliteStorage).toBe(fakeStorage);
    expect((adapter as any).node).not.toBeNull();
    await adapter.stop();
  });

  // AC 34.46: applyHandler is invoked and logger callbacks exist.
  it('init wires the apply handler and logger callbacks', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport }));
    const applied: string[] = [];
    await adapter.init((data) => {
      applied.push(data);
    });

    // The state machine's applyHandler closure increments committedCount and
    // delegates to the adapter's applyHandler.
    const node = (adapter as any).node;
    expect(node).not.toBeNull();
    await adapter.stop();
  });

  // AC 34.46b: the state machine apply delegates into the applyHandler and moves
  // the adapter's recorded position to the index raft reports. A local counter used
  // to stand in for that index and drifted by one for every CONFIG or NOOP entry.
  it('state machine apply delegates into applyHandler and records raft position', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport }));
    const applied: string[] = [];
    await adapter.init((data) => {
      applied.push(data);
    });

    const node = (adapter as any).node;
    const expectedIndex = node.getLastApplied() + 1;
    await capturedApplyHandler!('hello-state');

    expect(applied).toContain('hello-state');
    expect((adapter as any)._appliedIndex).toBe(expectedIndex);
    await adapter.stop();
  });

  // The position of the entry is not decoration: engines key idempotent replay on
  // it and point-in-time recovery records it per write. raft-core hands `apply()`
  // only the payload, so the adapter has to supply the index and term itself.
  it('forwards the entry index and term to the apply handler', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport }));
    const calls: Array<[string, number | undefined, number | undefined]> = [];
    await adapter.init((data, index, term) => {
      calls.push([data, index, term]);
    });

    await capturedApplyHandler!('positioned');
    expect(calls).toEqual([['positioned', 1, 0]]);
    await adapter.stop();
  });

  // AC 34.46c (revised): a failing apply must NOT be recorded as applied.
  //
  // Swallowing the error and counting the commit anyway meant the node reported
  // writes it never persisted — silent divergence, the one failure mode a
  // replicated store must never have. The error now propagates so raft-core stops
  // advancing lastApplied and replays the entry.
  it('propagates an apply failure and does not count it as applied', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport }));
    await adapter.init(() => {
      throw new Error('apply-boom');
    });

    const before = (adapter as any)._appliedIndex;
    await expect(capturedApplyHandler!('x')).rejects.toThrow('apply-boom');
    expect((adapter as any)._appliedIndex).toBe(before);
    await adapter.stop();
  });

  // AC 34.46d: the RaftNode logger callbacks (debug/info/warn/error) delegate
  // to pino without throwing.
  it('init wires debug/warn/error logger callbacks', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport }));
    await adapter.init();

    expect(capturedLogger).toBeDefined();
    expect(() => capturedLogger!.debug('dbg', { a: 1 })).not.toThrow();
    expect(() => capturedLogger!.info('inf', { b: 2 })).not.toThrow();
    expect(() => capturedLogger!.warn('wrn', { c: 3 })).not.toThrow();
    expect(() => capturedLogger!.error('err', { d: 4 })).not.toThrow();

    // `ctx || {}` fallback: passing undefined ctx yields an empty object.
    expect(() => capturedLogger!.debug('no-ctx')).not.toThrow();
    expect(() => capturedLogger!.info('no-ctx')).not.toThrow();
    expect(() => capturedLogger!.warn('no-ctx')).not.toThrow();
    expect(() => capturedLogger!.error('no-ctx')).not.toThrow();
    await adapter.stop();
  });

  // AC 34.47: init with storagePath builds a SqliteStorage-backed node.
  it('init with storagePath builds durable storage', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ storagePath: '/tmp/raft-test.db', transport }));
    await adapter.init();
    expect((adapter as any).sqliteStorage).not.toBeNull();
    expect((adapter as any).node).not.toBeNull();
    await adapter.stop();
  });
});

describe('RaftAdapter.init — shared transport & tcp transport', () => {
  afterEach(() => {
    MockTransport.reset();
    vi.restoreAllMocks();
  });

  // AC 34.48: shared transport (plain SharedTransport) builds a batched transport.
  it('init with a plain sharedTransport', async () => {
    const shared = {
      onMessage: () => () => {},
      send: () => Promise.resolve({}),
    };
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true }));
    await adapter.init(undefined, undefined, shared as any);
    expect((adapter as any).transport).not.toBeNull();
    expect((adapter as any).node).not.toBeNull();
    await adapter.stop();
  });

  // AC 34.49: shared transport tuple routes per-shard.
  it('init with a sharedTransport tuple', async () => {
    const shared = {
      onMessage: () => () => {},
      send: () => Promise.resolve({}),
    };
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true }));
    await adapter.init(undefined, undefined, { transport: shared as any, shardId: 5 } as any);
    expect((adapter as any).transport).not.toBeNull();
    expect((adapter as any).node).not.toBeNull();
    await adapter.stop();
  });

  // AC 34.50x: the seam C-17/C-18 drive is answered by whoever owns the sockets.
  //
  // `partitionSeam()` used to read only `originalTcpTransport` — the transport the
  // adapter itself built — so a group on a shared transport answered `null` while
  // the node's `RaftTcpTransport` held a live peer filter. The control plane then
  // refused a partition on every manager-level deployment, naming a missing filter
  // that was two frames below the caller. These cases pin the delegation: the seam
  // is the shared transport's, is null for one that owns no sockets, and is gone
  // when the adapter stops.
  it('answers the shared transport partition seam, and forgets it on stop', async () => {
    const filter = new PeerFilter();
    const apply = vi.fn();
    const seam = { filter, apply };
    const shared = {
      onMessage: () => () => {},
      send: () => Promise.resolve({}),
      partitionSeam: () => seam,
    };
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true }));
    expect(adapter.partitionSeam()).toBeNull();

    await adapter.init(undefined, undefined, shared as any);
    expect(adapter.partitionSeam()).toBe(seam);

    await adapter.stop();
    expect(adapter.partitionSeam()).toBeNull();
  });

  it('answers null for a shared transport that owns no sockets', async () => {
    const shared = {
      onMessage: () => () => {},
      send: () => Promise.resolve({}),
    };
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true }));
    await adapter.init(undefined, undefined, shared as any);

    // Not an empty seam: an in-process transport genuinely cannot cut a link, and
    // a drill that reported `applied: true` over it would be measuring nothing.
    expect(adapter.partitionSeam()).toBeNull();
    await adapter.stop();
  });

  // AC 34.50: tcpConfig builds a BatchedRaftTransport.
  it('init with tcpConfig builds a TCP transport', async () => {
    const tcpConfig = {
      node: { id: 1, host: '127.0.0.1', port: 5001 },
      peers: [
        { id: 2, host: '127.0.0.1', port: 5002 },
        { id: 3, host: '127.0.0.1', port: 5003 },
      ],
      tls: { cert: Buffer.from('c'), key: Buffer.from('k'), ca: Buffer.from('a') },
      connectTimeoutMs: 1000,
      initialRetryMs: 50,
      maxRetryMs: 1000,
    };
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, peers: [2, 3] }));
    await adapter.init(undefined, tcpConfig);
    expect((adapter as any).originalTcpTransport).not.toBeNull();
    expect((adapter as any).node).not.toBeNull();
    await adapter.stop();
  });

  // AC 34.81: the caller's transport config reaches the transport whole.
  //
  // `init()` used to copy seven fields out of a second, locally declared
  // `RaftTcpTransportConfig` and hand that copy to `BatchedRaftTransport`. The
  // local declaration had no `compression` and no `tls.verify`, so both were
  // accepted at the call site and dropped before the transport ever saw them: a
  // node that quietly did not compress, and one that quietly ignored the
  // certificate-identity policy it had asked for. Identity is the assertion
  // rather than field-by-field equality, because a copy that happens to carry the
  // right values today is the defect waiting to reappear.
  it('init forwards the transport config to the transport without rebuilding it', async () => {
    const tcpConfig = {
      node: { id: 1, host: '127.0.0.1', port: 5001 },
      peers: [{ id: 2, host: '127.0.0.1', port: 5002 }],
      tls: {
        cert: Buffer.from('c'),
        key: Buffer.from('k'),
        ca: Buffer.from('a'),
        verify: { allowedSANPrefixes: ['raft-node-'] },
      },
      connectTimeoutMs: 1000,
      initialRetryMs: 50,
      maxRetryMs: 1000,
      compression: { enabled: true, algorithm: 'zstd' as const, threshold: 128, level: 3 },
    };
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, peers: [2] }));
    await adapter.init(undefined, tcpConfig);

    expect((adapter as any).originalTcpTransport).not.toBeNull();

    const configs = (globalThis as any).__transportConfigs as unknown[];
    const forwarded = configs[configs.length - 1] as typeof tcpConfig;
    expect(forwarded).toBe(tcpConfig);
    expect(forwarded.compression).toEqual({ enabled: true, algorithm: 'zstd', threshold: 128, level: 3 });
    expect(forwarded.tls.verify).toEqual({ allowedSANPrefixes: ['raft-node-'] });

    await adapter.stop();
  });

  // AC 34.51: peers not present in tcpConfig fall back to default addresses.
  it('init with tcpConfig falls back for unknown peer addresses', async () => {
    const tcpConfig = {
      node: { id: 1, host: '127.0.0.1', port: 5001 },
      peers: [], // no peer entries → .find() returns undefined → default host/port
      tls: { cert: Buffer.from('c'), key: Buffer.from('k'), ca: Buffer.from('a') },
      connectTimeoutMs: 1000,
      initialRetryMs: 50,
      maxRetryMs: 1000,
    };
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, peers: [2, 3] }));
    await adapter.init(undefined, tcpConfig);
    expect((adapter as any).node).not.toBeNull();
    await adapter.stop();
  });

  // AC 34.52: peer list falls back to [] when config.peers is undefined.
  it('init with undefined peers uses an empty peer list', async () => {
    const transport = new MockTransport(String(1));
    const adapter = new RaftAdapter(minimalConfig({ useInMemoryStorage: true, transport, peers: undefined }));
    await adapter.init();
    expect((adapter as any).node).not.toBeNull();
    await adapter.stop();
  });
});

describe('RaftAdapter quorum membership', () => {
  afterEach(() => {
    MockTransport.reset();
    vi.restoreAllMocks();
  });

  // AC 34.85: an explicit member set accounts for a node that declares no peers.
  it('AC 34.85 — quorumMembers gives accounting to a node whose peers are undeclared', async () => {
    // The shared-transport shape: the members live in the manager that routes for
    // this group, so `peers` is empty and a watchdog built from it would be a
    // watchdog of one. The declared set is merged with `peers`, and `size` counts
    // this node too, so a three-voter group answers 3 and needs 2.
    const adapter = new RaftAdapter(
      minimalConfig({
        useInMemoryStorage: true,
        peers: [],
        quorumMembers: [1, 2, 3],
        transport: new MockTransport('1'),
      }),
    );
    await adapter.init();

    const health = adapter.getQuorumHealth();
    expect(health).not.toBeNull();
    expect(health!.size).toBe(3);
    expect(health!.majority).toBe(2);
    // Nobody has answered yet, and a configuration is not contact.
    expect(health!.hasQuorum).toBe(false);
    expect(health!.unheardPeers).toEqual([2, 3]);

    await adapter.stop();
  });

  // AC 34.86: no member set at all is reported as no accounting, not as quorum.
  it('AC 34.86 — a node with neither peers nor quorumMembers reports no accounting', async () => {
    // Honest silence beats a fabricated majority: with no member list the only
    // arithmetic available is "one of one", which is true of every isolated node.
    const adapter = new RaftAdapter(
      minimalConfig({ useInMemoryStorage: true, peers: undefined, transport: new MockTransport('1') }),
    );
    await adapter.init();

    expect(adapter.getQuorumHealth()).toBeNull();

    await adapter.stop();
  });

  // AC 34.87: checkQuorum: false is a decision that outranks a member set.
  it('AC 34.87 — checkQuorum: false answers null even when the members are declared', async () => {
    const adapter = new RaftAdapter(
      minimalConfig({
        useInMemoryStorage: true,
        peers: [],
        quorumMembers: [1, 2, 3],
        checkQuorum: false,
        transport: new MockTransport('1'),
      }),
    );
    await adapter.init();

    expect(adapter.getQuorumHealth()).toBeNull();

    // Turning accounting off is not "until a configuration says otherwise": a
    // committed configuration read afterwards must not switch it back on, because
    // the observer that would have made it meaningful was never installed.
    const storage = (adapter as any).nodeStorage as InMemoryNodeStorage;
    await storage.open();
    await storage.config.write(
      [
        { id: '1', address: 'node-1:0' },
        { id: '2', address: 'node-2:0' },
      ],
      [],
    );
    await adapter.refreshMembership();
    expect(adapter.getQuorumHealth()).toBeNull();

    await adapter.stop();
  });

  // AC 34.88: the committed configuration creates the accounting a declared list
  // would have created, because it is the only list that is a fact.
  it('AC 34.88 — a persisted configuration is adopted by a node that declared nothing', async () => {
    const adapter = new RaftAdapter(
      minimalConfig({ useInMemoryStorage: true, peers: undefined, transport: new MockTransport('1') }),
    );
    await adapter.init();
    expect(adapter.getQuorumHealth()).toBeNull();

    const storage = (adapter as any).nodeStorage as InMemoryNodeStorage;
    // The mocked node never opens its storage, so the test opens it: what is being
    // measured is the adapter's reading of a committed configuration, not raft's
    // lifecycle.
    await storage.open();
    await storage.config.write(
      [
        { id: '1', address: 'node-1:0' },
        { id: '2', address: 'node-2:0' },
        { id: '4', address: 'node-4:0' },
      ],
      [],
    );

    const membership = await adapter.refreshMembership();
    expect(membership.source).toBe('persisted');
    expect(membership.voters).toEqual([1, 2, 4]);

    const health = adapter.getQuorumHealth();
    expect(health, 'a node that read its configuration must be able to count it').not.toBeNull();
    expect(health!.size).toBe(3);
    // The adopted members are the ones raft committed, not the ones the constructor
    // was told: 3 is absent from this configuration and must not be counted.
    expect(health!.unheardPeers).toEqual([2, 4]);

    await adapter.stop();
  });
});
