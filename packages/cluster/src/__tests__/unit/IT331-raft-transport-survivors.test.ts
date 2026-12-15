/**
 * IT-331 — the Raft transport survivors that are facts about its contract.
 *
 * `RaftTcpTransport.ts` carried 76 survivors: a log line, a guard that only
 * shaped a log, and a handful of behaviours no case asked about. This suite asks
 * about the second group: the peer bookkeeping a partition drops, the wait
 * budget, Buffer PEM material, the health check without a pool, heartbeat
 * classification after its queue drains, the dial dedup and its cleanup, the
 * write-failure flush, the per-peer receive queue, the buffer key that joins two
 * chunks, the compression bit on inbound frames, and a CN prefix holding a
 * regular-expression character.
 *
 * The remaining survivors are log strings or guards whose only effect is whether
 * a log line is written; `docs/maturity.md` argues them one by one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const poolInstances: any[] = [];
  const poolCtor = vi.fn((_opts: any) => {
    const inst: any = {
      tryGetConnection: vi.fn(() => null),
      getConnection: vi.fn(async () => ({ write: vi.fn(async () => {}), close: vi.fn() })),
      onIncoming: vi.fn(async () => null),
      addNode: vi.fn(),
      removeNode: vi.fn(),
      dropPeer: vi.fn(),
      setPeerBlocked: vi.fn(),
      stop: vi.fn(async () => {}),
      getCircuitBreakerMetrics: vi.fn(() => []),
      connectedPeers: [],
      onConnectionCreated: null,
    };
    poolInstances.push(inst);
    return inst;
  });

  // The bound address the mocked TLS server reports from `listen()`. A test can
  // set it to `null` or to a string to ask what `start()` does with no address
  // object at all.
  const state = { address: { port: 9001 } as { port: number } | string | null };
  const createServer = vi.fn((_opts: any) => {
    const server: any = {
      on: vi.fn(),
      once: vi.fn((_event: string, cb: () => void) => cb()),
      listen: vi.fn((_port: number, _host: string, cb: () => void) => cb()),
      address: vi.fn(() => state.address),
      close: vi.fn((cb?: () => void) => cb?.()),
    };
    return server;
  });

  return { poolInstances, poolCtor, state, createServer };
});

vi.mock('node:tls', () => ({
  default: { createServer: mocks.createServer },
}));

vi.mock('../../consensus/transport/ConnectionPool', () => ({
  ConnectionPool: mocks.poolCtor,
}));

import { RaftTcpTransport } from '../../consensus/transport/RaftTcpTransport';
import { MessageCodec, type RaftMessage } from '../../consensus/transport/MessageCodec';
import { MessageCompressor } from '../../consensus/helpers/MessageCompressor';

function validConfig(overrides: any = {}): any {
  return {
    node: { id: 1, host: '127.0.0.1', port: 9001 },
    peers: [
      { id: 2, host: '127.0.0.1', port: 9002 },
      { id: 3, host: '127.0.0.1', port: 9003 },
    ],
    tls: {
      cert: '-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----',
      key: '-----BEGIN KEY-----\nMOCK\n-----END KEY-----',
      ca: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----',
    },
    ...overrides,
  };
}

function priv(t: RaftTcpTransport): any {
  return t as any;
}

function freshPool(): any {
  return mocks.poolInstances[mocks.poolInstances.length - 1];
}

function tick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeSocket(subject: string | string[]) {
  const handlers: Record<string, (...args: any[]) => void> = {};
  const socket = {
    authorized: true,
    destroyed: false,
    remoteAddress: '127.0.0.1',
    remotePort: 41200,
    on(event: string, handler: (...args: any[]) => void) {
      handlers[event] = handler;
    },
    destroy() {
      socket.destroyed = true;
    },
    getPeerCertificate() {
      return { subject: { CN: subject } };
    },
  };
  return socket;
}

beforeEach(() => {
  mocks.poolInstances.length = 0;
  mocks.poolCtor.mockClear();
  mocks.createServer.mockClear();
  mocks.state.address = { port: 9001 };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('IT-331 — construction and start material', () => {
  it('keeps the compression level and threshold a caller configured, and defaults them when absent', async () => {
    const configured = new RaftTcpTransport(validConfig({ compression: { enabled: true, threshold: 2048, level: 7 } }));
    expect(priv(configured)._compressor.getThreshold()).toBe(2048);
    expect(priv(configured)._compressor.level).toBe(7);

    const defaults = new RaftTcpTransport(validConfig());
    expect(priv(defaults)._compressor.getThreshold()).toBe(1024);
    expect(priv(defaults)._compressor.level).toBe(3);
  });

  it('accepts PEM material supplied as Buffers, not just as strings', async () => {
    const t = new RaftTcpTransport(
      validConfig({
        tls: {
          cert: Buffer.from('CERT'),
          key: Buffer.from('KEY'),
          ca: Buffer.from('CA'),
        },
      }),
    );
    await t.start();
    const opts = mocks.createServer.mock.calls[0]![0];
    expect(opts.cert).toEqual(Buffer.from('CERT'));
    expect(opts.key).toEqual(Buffer.from('KEY'));
    expect(opts.ca).toEqual(Buffer.from('CA'));
    await t.stop();
  });

  it('leaves the configured port alone when the server reports no bound address', async () => {
    mocks.state.address = null;
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    expect(t.getBoundPort()).toBe(9001);
    await t.stop();

    // A pipe listener reports a path string, which has no `port` to copy: the
    // guard is about the shape of the address, not only about null.
    mocks.state.address = '\\\\.\\pipe\\raft';
    const piped = new RaftTcpTransport(validConfig());
    await piped.start();
    expect(piped.getBoundPort()).toBe(9001);
    await piped.stop();
  });
});

describe('IT-331 — partition reconciliation forgets the cut peer', () => {
  it('drops pending frames, failure counts and the receive buffer, and closes the socket', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const pool = freshPool();
    priv(t)._pendingMessages.set(2, [Buffer.from([1, 2])]);
    priv(t)._flushAttempts.set(2, 2);
    priv(t)._buffers.set('peer:2', Buffer.from([3, 4]));

    t.filter.block(2, 'drill');
    const outcome = t.applyFilter();

    expect(outcome).toEqual({ dropped: [2], rearmed: [] });
    expect(priv(t)._pendingMessages.has(2)).toBe(false);
    expect(priv(t)._flushAttempts.has(2)).toBe(false);
    expect(priv(t)._buffers.has('peer:2')).toBe(false);
    expect(pool.dropPeer).toHaveBeenCalledWith(2);
    await t.stop();
  });

  it('reconciles a cut before start without a pool to close', () => {
    const t = new RaftTcpTransport(validConfig());
    t.filter.block(2, 'drill');
    expect(() => t.applyFilter()).not.toThrow();
    expect(t.getStatus().blockedPeers).toEqual([2]);
  });
});

describe('IT-331 — awaitPeerConnection budget', () => {
  it('makes exactly one attempt when the budget is zero', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const pool = freshPool();
    pool.getConnection.mockImplementation(async () => {
      throw new Error('refused');
    });
    pool.getConnection.mockClear();

    await expect(t.awaitPeerConnection(2, 0)).resolves.toBe(false);
    expect(pool.getConnection).toHaveBeenCalledTimes(1);
    await t.stop();
  });

  it('sleeps the smaller of 100 ms and the remaining budget', async () => {
    vi.useFakeTimers();
    const t = new RaftTcpTransport(validConfig());
    try {
      await t.start();
      const pool = freshPool();
      pool.getConnection.mockImplementation(async () => {
        throw new Error('refused');
      });
      pool.getConnection.mockClear();

      const wait = t.awaitPeerConnection(2, 250);
      await vi.advanceTimersByTimeAsync(100);
      expect(pool.getConnection).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(pool.getConnection).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(49);
      expect(pool.getConnection).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(pool.getConnection).toHaveBeenCalledTimes(4);
      let settled = false;
      void wait.then(() => {
        settled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(true);
      await expect(wait).resolves.toBe(false);
      await t.stop();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe('IT-331 — the health check and the timer it owns', () => {
  it('returns without touching a pool that has gone away', async () => {
    vi.useFakeTimers();
    const t = new RaftTcpTransport(validConfig());
    try {
      await t.start();
      priv(t).pool = null;
      priv(t)._stopped = false;
      await expect(vi.advanceTimersByTimeAsync(500)).resolves.toBeDefined();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    await t.stop();
  });

  it('does not dial a peer whose connection is already live', async () => {
    vi.useFakeTimers();
    const t = new RaftTcpTransport(validConfig());
    try {
      await t.start();
      const pool = freshPool();
      pool.tryGetConnection.mockReturnValue({ connected: true });
      pool.getConnection.mockClear();

      await vi.advanceTimersByTimeAsync(500);
      expect(pool.getConnection).not.toHaveBeenCalled();
      await t.stop();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('stop clears the interval and the scheduled-flush marks', async () => {
    vi.useFakeTimers();
    const t = new RaftTcpTransport(validConfig());
    try {
      await t.start();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      priv(t)._flushScheduled.add(2);

      await t.stop();

      // Drain the two-second forced-close timer `stop()` armed: what is left
      // after it is a timer nobody cancelled, which is the health-check
      // interval still ticking against a stopped transport.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(priv(t)._flushScheduled.size).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe('IT-331 — heartbeat classification survives its queue', () => {
  it('drops msgType 8 and 9 while still buffering a critical message', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const pool = freshPool();
    pool.tryGetConnection.mockReturnValue(null);
    pool.getConnection.mockResolvedValue({ write: vi.fn(async () => {}) });

    const critical: RaftMessage = { msgType: 10, from: '1', to: '2', term: '1' };
    await t.send(1, [
      { msgType: 8, from: '1', to: '2', term: '1' },
      { msgType: 9, from: '1', to: '2', term: '1' },
      critical,
    ]);
    await tick(20);

    const pending = priv(t)._pendingMessages.get(2);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toEqual(MessageCodec.encode(critical));
    await t.stop();
  });

  it('sendToPeer buffers its frame instead of treating it as a heartbeat', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const pool = freshPool();
    pool.tryGetConnection.mockReturnValue(null);
    pool.getConnection.mockResolvedValue({ write: vi.fn(async () => {}) });

    t.sendToPeer(2, Buffer.alloc(16, 1));
    await tick(20);

    expect(priv(t)._pendingMessages.get(2)).toHaveLength(1);
    await t.stop();
  });
});

describe('IT-331 — routing map', () => {
  it('omits the local node from the peer map', () => {
    const t = new RaftTcpTransport(validConfig());
    const map = priv(t)._getPeerMap();
    expect(map.has(1)).toBe(false);
    expect(map.has(2)).toBe(true);
    expect(map.has(3)).toBe(true);
  });
});

describe('IT-331 — the send queue edges', () => {
  it('does not enqueue a write when nothing is pending for the peer', async () => {
    const t = new RaftTcpTransport(validConfig());
    const write = vi.fn(async () => {});
    priv(t)._writeBatch = write;

    priv(t)._flushPending(2);
    priv(t)._pendingMessages.set(3, []);
    priv(t)._flushPending(3);
    await tick(10);

    expect(write).not.toHaveBeenCalled();
    expect(priv(t)._sendChains.size).toBe(0);
  });

  it('adds one scheduled flush per peer even when asked twice', async () => {
    const t = new RaftTcpTransport(validConfig());
    priv(t).pool = {};
    const flush = vi.fn();
    priv(t)._flushPending = flush;

    priv(t)._scheduleFlush(2);
    priv(t)._scheduleFlush(2);
    await tick(10);

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith(2);
    expect(priv(t)._flushScheduled.has(2)).toBe(false);
  });

  it('clears a flush failure budget only when the whole batch reached the socket', async () => {
    const t = new RaftTcpTransport(validConfig());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = Buffer.from('first');
    const second = Buffer.from('second');
    const conn = {
      write: vi.fn((frame: Buffer) => (frame === first ? Promise.reject(new Error('boom')) : Promise.resolve())),
      close: vi.fn(),
    };

    void priv(t)._writeBatch(2, [first, second], conn);
    await tick(20);

    // The batch failed at its first frame; the second frame's success must not
    // erase the failure count, or a peer failing every other frame retries forever.
    expect(priv(t)._flushAttempts.get(2)).toBe(1);
  });

  it('a successful frame early in a failing batch does not reset the failure budget', async () => {
    const t = new RaftTcpTransport(validConfig());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dropped: any[] = [];
    t.on('frames-dropped', (event: any) => dropped.push(event));
    priv(t)._flushAttempts.set(2, 2);
    const first = Buffer.from('first');
    const second = Buffer.from('second');
    const conn = {
      write: vi.fn((frame: Buffer) => (frame === first ? Promise.resolve() : Promise.reject(new Error('boom')))),
      close: vi.fn(),
    };

    void priv(t)._writeBatch(2, [first, second], conn);
    await tick(20);

    // Two earlier attempts plus this one reach MAX_FLUSH_ATTEMPTS: the batch is
    // discarded and reported, not re-buffered for a fourth attempt.
    expect(priv(t)._pendingMessages.has(2)).toBe(false);
    expect(dropped).toEqual([{ peerId: 2, count: 1, reason: 'flush-failed', head: '7365636f6e64' }]);
  });

  it('dedups a dial while one is outstanding and allows the next once it settles', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    const pool = freshPool();
    pool.tryGetConnection.mockReturnValue(null);
    pool.getConnection.mockClear();

    pool.getConnection.mockImplementation(() => new Promise(() => {}));
    const frame = Buffer.from('frame');
    priv(t)._doSendFrame(2, frame, false);
    priv(t)._pendingMessages.delete(2);
    priv(t)._doSendFrame(2, frame, false);
    expect(pool.getConnection).toHaveBeenCalledTimes(1);

    // Now let the dial fail and settle: the mark must be released, or the peer
    // is never dialled again for the rest of the process.
    pool.getConnection.mockReset();
    pool.getConnection.mockRejectedValue(new Error('refused'));
    priv(t)._outstandingReconnects.clear();
    priv(t)._pendingMessages.delete(2);
    priv(t)._doSendFrame(2, frame, false);
    await tick(10);
    priv(t)._pendingMessages.delete(2);
    priv(t)._doSendFrame(2, frame, false);
    expect(pool.getConnection).toHaveBeenCalledTimes(2);
    await t.stop();
  });

  it('re-buffers a frame whose write fails and schedules its flush', async () => {
    const t = new RaftTcpTransport(validConfig());
    await t.start();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pool = freshPool();
    const conn = { write: vi.fn(() => Promise.reject(new Error('write failed'))), close: vi.fn() };
    pool.tryGetConnection.mockReturnValue(conn);
    const schedule = vi.spyOn(priv(t), '_scheduleFlush');

    priv(t)._doSendFrame(2, Buffer.from('frame'), false);

    await vi.waitFor(() => expect(schedule).toHaveBeenCalledWith(2));
    await t.stop();
  });

  it('refuses to dial once the transport is stopped, even with a pool reference left', async () => {
    const t = new RaftTcpTransport(validConfig());
    priv(t)._stopped = true;
    const dial = vi.fn(async () => ({}));
    priv(t).pool = { getConnection: dial };

    await priv(t)._initiateConnection(2);

    expect(dial).not.toHaveBeenCalled();
  });
});

describe('IT-331 — inbound parsing and decompression', () => {
  it('accepts a CN that uses a configured prefix containing a regex character', () => {
    const t = new RaftTcpTransport(
      validConfig({ tls: { ...validConfig().tls, verify: { allowedCNPrefixes: ['raft.'] } } }) as any,
    );
    const accepted = fakeSocket('raft.7');
    priv(t)._handleIncoming(accepted);
    expect(accepted.destroyed).toBe(false);
    expect([...priv(t)._buffers.keys()].some((key: string) => key.startsWith('7:'))).toBe(true);

    // An empty CN list leaves no name to parse; the socket is refused rather
    // than dereferenced.
    const anonymous = fakeSocket([]);
    expect(() => priv(t)._handleIncoming(anonymous)).not.toThrow();
    expect(anonymous.destroyed).toBe(true);
  });

  it('joins a chunk to the partial frame stored under the peer key', async () => {
    const t = new RaftTcpTransport(validConfig());
    const messages: any[] = [];
    t.on('message', (msg: any) => messages.push(msg));
    const encoded = MessageCodec.encode({ msgType: 3, from: '2', to: '1', term: '1', index: '9' });
    priv(t)._buffers.set('peer:2', encoded.subarray(0, 7));

    await priv(t)._processData(2, encoded.subarray(7));

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ from: '2', index: '9' });
  });

  it('refuses a compressed frame when compression is disabled', async () => {
    const t = new RaftTcpTransport(validConfig({ compression: { enabled: false, threshold: 1024, level: 3 } }) as any);
    const messages: any[] = [];
    const errors: any[] = [];
    t.on('message', (msg: any) => messages.push(msg));
    t.on('decode-error', (event: any) => errors.push(event));

    const payload = MessageCodec.encode({ msgType: 3, from: '2', to: '1', term: '1', index: '5' }).subarray(4);
    const compressed = await new MessageCompressor({ threshold: 1, level: 3 }).compress(payload);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(compressed.length, 0);

    await priv(t)._processData(2, Buffer.concat([header, compressed]));

    expect(messages).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ peerId: 2 });
  });

  it('keeps the receive queue registered while a second chunk is still waiting', async () => {
    const t = new RaftTcpTransport(validConfig());
    let releaseFirst: () => void = () => {};
    let releaseSecond: () => void = () => {};
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    priv(t)._drainFrames = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);

    const p1 = priv(t)._processData(2, Buffer.from('a'));
    const p2 = priv(t)._processData(2, Buffer.from('b'));
    releaseFirst();
    await p1;
    await tick(5);
    expect(priv(t)._processChains.has(2)).toBe(true);

    releaseSecond();
    await p2;
    await tick(5);
    expect(priv(t)._processChains.has(2)).toBe(false);
  });
});
