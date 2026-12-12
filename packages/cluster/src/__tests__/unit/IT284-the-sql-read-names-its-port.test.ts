/**
 * IT-284 — the SQL read path names the port it needs.
 *
 * `RaftGroup.read()` ended in `(this.replica as any).query(sql, params)`. Three
 * consequences followed from that one cast:
 *
 *   1. a replica without `query` produced `TypeError: this.replica.query is not a
 *      function` — an error with no shard, no reason, and no suggestion, which is the
 *      same "less information than the function has" defect this series keeps finding;
 *   2. `IShardReplica` never declared `query`, so a host reading the type was told the
 *      SQL path needed nothing it could not see;
 *   3. `proposeRead()` asked the group for a proof before it asked whether the group
 *      could read at all, so a deployment that had installed an engine handler paid a
 *      barrier and an apply wait to arrive at a `TypeError`.
 *
 * The fix is one resolver and one error: `resolveReadPath()` decides engine / SQL /
 * absent for every read entry point, and `ReadPathUnavailableError` states which of the
 * three absences applies. These cases pin the resolver, each entry point, and — the
 * point of IT-284 — the *order* in `proposeRead()`: a group that cannot read is refused
 * before it is asked to prove anything.
 */

import { describe, expect, it, vi } from 'vitest';

import { RaftGroup } from '../../consensus/core/RaftGroup';
import { RaftGroupManager } from '../../consensus/core/RaftGroupManager';
import {
  ReadPathUnavailableError,
  isSqlReadable,
  resolveReadPath,
  type ReadPathAbsence,
} from '../../consensus/core/ReadPath';
import type { IShardReplica } from '../../interfaces/IShardReplica';

const CONFIG = {
  id: 1,
  peers: [1, 2, 3],
  electionTick: 10,
  heartbeatTick: 2,
  tickIntervalMs: 100,
  snapshotInterval: 100,
  maxLogEntries: 0,
} as never;

const OUTBOX = { append: vi.fn().mockResolvedValue(undefined) } as never;

/** The methods `RaftGroupManager` reaches on a group, and nothing else. */
interface FakeGroup {
  shardId: number;
  flexQuorum: { readQuorum: number; writeQuorum: number; commitQuorum: number };
  readPath(): unknown;
  setReadHandler(handler: unknown): void;
  isLeader(): Promise<boolean>;
  getRaftAdapter(): { readBarrier(): Promise<unknown> };
  read(sql: string, params?: unknown[]): Promise<unknown[]>;
  waitForApplied(index: number): Promise<void>;
  isReadQuorumReached(commit: number, write: number): unknown;
}

interface FakeGroupParts {
  leader: boolean;
  readQuorum?: number;
  proof?: { proven: boolean; index?: number; reason?: string };
  rows?: unknown[];
  /** What this group says about its read path. Absent is `no-sql-port` by default. */
  path?: { kind: 'engine' } | { kind: 'none'; reason: ReadPathAbsence };
}

interface FakeGroupRecord {
  group: FakeGroup;
  barrierCalls: () => number;
  appliedWaits: number[];
  readCalls: { sql: string; params?: unknown[] }[];
}

function fakeGroup(parts: FakeGroupParts): FakeGroupRecord {
  const appliedWaits: number[] = [];
  const readCalls: { sql: string; params?: unknown[] }[] = [];
  let barrierCalls = 0;
  const group: FakeGroup = {
    shardId: 1,
    flexQuorum: { readQuorum: parts.readQuorum ?? 1, writeQuorum: 2, commitQuorum: 2 },
    readPath: () => parts.path ?? { kind: 'none', reason: 'no-sql-port' },
    setReadHandler: () => undefined,
    isLeader: async () => parts.leader,
    getRaftAdapter: () => ({
      readBarrier: async () => {
        barrierCalls += 1;
        return parts.proof ?? { proven: false, reason: 'no-lease' };
      },
    }),
    read: async (sql, params) => {
      readCalls.push({ sql, params });
      return parts.rows ?? [{ held: 1 }];
    },
    waitForApplied: async (index) => {
      appliedWaits.push(index);
    },
    isReadQuorumReached: () => ({ required: 2, quorumMet: true, commitQuorum: 2 }),
  };
  return { group, barrierCalls: () => barrierCalls, appliedWaits, readCalls };
}

/** A replica that answers SQL, and records what it was asked. */
function sqlReplica(rows: unknown[] = [{ held: 7 }]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const replica = {
    apply: vi.fn().mockResolvedValue(undefined),
    lastAppliedIndex: () => 0,
    getAppliedIndex: async () => 0,
    shardId: () => 72,
    snapshot: vi.fn().mockResolvedValue(Buffer.from('state')),
    restore: vi.fn().mockResolvedValue(undefined),
    dataSize: async () => 0,
    sqlQuery: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return rows;
    },
  };
  return { replica, calls };
}

/** The same replica without the port the cast used to assume. */
function opaqueReplica(): IShardReplica {
  return {
    apply: vi.fn().mockResolvedValue(undefined),
    lastAppliedIndex: () => 0,
    getAppliedIndex: async () => 0,
    shardId: () => 72,
    snapshot: vi.fn().mockResolvedValue(Buffer.from('state')),
    restore: vi.fn().mockResolvedValue(undefined),
    dataSize: async () => 0,
  } as IShardReplica;
}

function managerWith(group: unknown): RaftGroupManager {
  const manager = new RaftGroupManager(OUTBOX);
  (manager as unknown as { groups: Map<number, unknown> }).groups.set(1, group);
  return manager;
}

async function catchError(promise: Promise<unknown>): Promise<ReadPathUnavailableError> {
  const failure = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ReadPathUnavailableError);
  return failure as ReadPathUnavailableError;
}

describe('IT-284 · resolveReadPath names one of three arrangements', () => {
  it('IT-284.1 prefers the engine handler over a SQL port that is also present', () => {
    // An installed handler is an operator decision: the engine speaks its own wire
    // format, and reaching past the handler into `query` would bypass it. Order
    // matters here, so the case states it.
    const { replica } = sqlReplica();
    expect(resolveReadPath(replica, true)).toEqual({ kind: 'engine' });
  });

  it('IT-284.2 answers with the port when no handler is installed', () => {
    const { replica } = sqlReplica();
    const path = resolveReadPath(replica, false);
    expect(path.kind).toBe('sql');
    expect(path.kind === 'sql' && typeof path.port.sqlQuery).toBe('function');
  });

  it('IT-284.3 names no-sql-port when the replica carries no sqlQuery()', () => {
    expect(resolveReadPath(opaqueReplica(), false)).toEqual({ kind: 'none', reason: 'no-sql-port' });
  });

  it('IT-284.4 refuses to read a non-function port as a port', () => {
    // A replica that happens to expose `sqlQuery` as data is not a SQL reader. Treating
    // any truthy property as the port would move the failure from a named absence to
    // `sqlQuery is not a function` — the defect this iteration removes.
    const replica = { ...opaqueReplica(), sqlQuery: 'SELECT 1' } as unknown;
    expect(isSqlReadable(replica)).toBe(false);
    expect(resolveReadPath(replica, false)).toEqual({ kind: 'none', reason: 'no-sql-port' });
  });

  it('IT-284.5 treats null and primitives as no replica at all', () => {
    for (const candidate of [null, undefined, 0, 'replica']) {
      expect(isSqlReadable(candidate)).toBe(false);
    }
  });
});

describe('IT-284 · the two dialects a replica can carry are told apart by name', () => {
  it('IT-284.22 does not mistake the engine’s opaque query(Buffer) for a SQL port', async () => {
    // `EngineBackedReplica.query()` takes the engine's own wire bytes. The first version
    // of `isSqlReadable()` checked `typeof replica.query === 'function'` and therefore
    // declared an engine-backed shard SQL-capable — the multi-process suite (S57) caught
    // it by reporting kind `sql` for a shard that had no SQL port. This case states the
    // rule in the unit suite, where it is cheapest to keep.
    const engineReplica = {
      ...opaqueReplica(),
      query: async (_request: Buffer) => Buffer.from('opaque'),
    } as unknown;
    expect(isSqlReadable(engineReplica)).toBe(false);
    expect(resolveReadPath(engineReplica, false)).toEqual({ kind: 'none', reason: 'no-sql-port' });
  });

  it('IT-284.23 refuses the SQL read instead of handing the statement to the engine', async () => {
    let engineCalls = 0;
    const engineReplica = {
      ...opaqueReplica(),
      query: async () => {
        engineCalls += 1;
        return Buffer.from('opaque');
      },
    } as unknown;
    const group = new RaftGroup(72, CONFIG, engineReplica as never, OUTBOX);
    const failure = await catchError(group.read('SELECT 1'));
    expect(failure.reason).toBe('no-sql-port');
    expect(engineCalls).toBe(0);
  });
});

describe('IT-284 · RaftGroup.read answers through the port it resolved', () => {
  it('IT-284.6 passes the statement and the parameters to the port unchanged', async () => {
    const { replica, calls } = sqlReplica([{ held: 11 }]);
    const group = new RaftGroup(72, CONFIG, replica as never, OUTBOX);
    await expect(group.read('SELECT held FROM quota WHERE key = ?', ['k'])).resolves.toEqual([{ held: 11 }]);
    expect(calls).toEqual([{ sql: 'SELECT held FROM quota WHERE key = ?', params: ['k'] }]);
  });

  it('IT-284.7 forwards an absent parameter list as absent, not as an empty one', async () => {
    const { replica, calls } = sqlReplica();
    const group = new RaftGroup(72, CONFIG, replica as never, OUTBOX);
    await group.read('SELECT 1');
    expect(calls[0]).toEqual({ sql: 'SELECT 1', params: undefined });
  });

  it('IT-284.8 refuses with no-sql-port instead of throwing from the cast', async () => {
    const group = new RaftGroup(72, CONFIG, opaqueReplica(), OUTBOX);
    const failure = await catchError(group.read('SELECT 1'));
    expect(failure.reason).toBe('no-sql-port');
    expect(failure.shardId).toBe(72);
    // The sentence is a contract: it names the shard, the port the replica lacks, and
    // both remedies. Asserted verbatim — a message that loses half of itself is still a
    // message a caller reads, and the mutation gate reports the difference as a survivor
    // unless something states the whole thing.
    expect(failure.message).toBe(
      'Shard 72 has no SQL read port: its replica does not implement sqlQuery(). ' +
        'Install an engine read handler and use readBytes() instead, or register a replica that speaks SQL',
    );
  });

  it('IT-284.9 keeps the engine-handler refusal, and never touches the replica', async () => {
    const { replica, calls } = sqlReplica();
    const group = new RaftGroup(72, CONFIG, replica as never, OUTBOX);
    group.setReadHandler(async () => Buffer.from('engine'));
    const failure = await catchError(group.read('SELECT 1'));
    expect(failure.reason).toBe('engine-handler-installed');
    expect(failure.message).toBe(
      'Shard 72 has an engine read handler installed; use readBytes() instead of the SQL read path',
    );
    expect(calls).toHaveLength(0);
  });

  it('IT-284.10 carries a code and a name a caller in another package can act on', async () => {
    const group = new RaftGroup(72, CONFIG, opaqueReplica(), OUTBOX);
    const failure = await catchError(group.read('SELECT 1'));
    expect(failure.name).toBe('ReadPathUnavailableError');
    expect(failure.code).toBe('E_READ_PATH_UNAVAILABLE');
  });
});

describe('IT-284 · RaftGroup.readBytes states the absence it means', () => {
  it('IT-284.11 names no-read-handler when no handler is installed', async () => {
    const group = new RaftGroup(72, CONFIG, opaqueReplica(), OUTBOX);
    const failure = await catchError(group.readBytes(Buffer.from('req')));
    expect(failure.reason).toBe('no-read-handler');
    expect(failure.message).toBe(
      'Shard 72 has no read handler installed; install one with setReadHandler(), or read SQL through read()',
    );
  });

  it('IT-284.12 evaluates the handler when one is installed', async () => {
    const group = new RaftGroup(72, CONFIG, opaqueReplica(), OUTBOX);
    group.setReadHandler(async (request) => Buffer.concat([request, Buffer.from('!')]));
    await expect(group.readBytes(Buffer.from('req'))).resolves.toEqual(Buffer.from('req!'));
  });
});

describe('IT-284 · RaftGroupManager.read delegates the verdict to the group', () => {
  it('IT-284.13 reads through a group whose replica offers the port', async () => {
    const { replica, calls } = sqlReplica([{ held: 3 }]);
    const group = new RaftGroup(1, CONFIG, replica as never, OUTBOX);
    const manager = managerWith(group);
    await expect(manager.read(1, 'SELECT held FROM quota')).resolves.toEqual([{ held: 3 }]);
    expect(calls).toHaveLength(1);
  });

  it('IT-284.14 reports no-sql-port rather than a TypeError from the group', async () => {
    const manager = managerWith(new RaftGroup(1, CONFIG, opaqueReplica(), OUTBOX));
    const failure = await catchError(manager.read(1, 'SELECT 1'));
    expect(failure.reason).toBe('no-sql-port');
  });

  it('IT-284.15 keeps the unknown-shard message it always had', async () => {
    const manager = new RaftGroupManager(OUTBOX);
    await expect(manager.read(404, 'SELECT 1')).rejects.toThrow('not found');
  });
});

describe('IT-284 · proposeRead refuses before it asks for a proof', () => {
  it('IT-284.16 does not contact the quorum for a group that cannot read', async () => {
    // The defect: the barrier was taken first, so a group with no SQL port and a
    // proven lease paid a barrier and an apply wait to reach a TypeError. The
    // resolver now runs first, and the counters say so.
    const fake = fakeGroup({ leader: true, proof: { proven: true, index: 9 } });
    const manager = managerWith(fake.group);
    const failure = await catchError(manager.proposeRead(1, 'SELECT 1'));
    expect(failure.reason).toBe('no-sql-port');
    expect(fake.barrierCalls()).toBe(0);
    expect(fake.appliedWaits).toEqual([]);
    expect(fake.readCalls).toEqual([]);
  });

  it('IT-284.17 names the installed handler before any role or lease question', async () => {
    const fake = fakeGroup({ leader: true, path: { kind: 'engine' }, proof: { proven: true, index: 9 } });
    const manager = managerWith(fake.group);
    const failure = await catchError(manager.proposeRead(1, 'SELECT 1'));
    expect(failure.reason).toBe('engine-handler-installed');
    expect(fake.barrierCalls()).toBe(0);
    expect(fake.appliedWaits).toEqual([]);
  });

  it('IT-284.18 refuses a follower that cannot read, before the readQuorum branch', async () => {
    // A follower with readQuorum 1 used to serve a stale read from a replica that
    // could not answer SQL at all; the port check is not a leader-only concern.
    const fake = fakeGroup({ leader: false, readQuorum: 1 });
    const manager = managerWith(fake.group);
    const failure = await catchError(manager.proposeRead(1, 'SELECT 1'));
    expect(failure.reason).toBe('no-sql-port');
    expect(fake.readCalls).toEqual([]);
  });

  it('IT-284.19 still serves the proven leader read through the port', async () => {
    const fake = fakeGroup({
      leader: true,
      path: { kind: 'sql' } as never,
      proof: { proven: true, index: 9 },
      rows: [{ held: 5 }],
    });
    const manager = managerWith(fake.group);
    await expect(manager.proposeRead(1, 'SELECT held FROM quota')).resolves.toMatchObject({ rows: [{ held: 5 }] });
    expect(fake.barrierCalls()).toBe(1);
    expect(fake.appliedWaits).toEqual([9]);
  });

  it('IT-284.20 serves the no-lease leader read without asking for an apply wait', async () => {
    const fake = fakeGroup({
      leader: true,
      path: { kind: 'sql' } as never,
      proof: { proven: false, reason: 'no-lease' },
    });
    const manager = managerWith(fake.group);
    await expect(manager.proposeRead(1, 'SELECT 1')).resolves.toMatchObject({ rows: [{ held: 1 }] });
    expect(fake.barrierCalls()).toBe(1);
    expect(fake.appliedWaits).toEqual([]);
  });
});

describe('IT-284 · the error states all three absences', () => {
  it('IT-284.21 spells each reason in the message a caller sees', () => {
    const reasons: ReadPathAbsence[] = ['engine-handler-installed', 'no-sql-port', 'no-read-handler'];
    const stated = reasons.map((reason) => ({ reason, message: new ReadPathUnavailableError(4, reason).message }));
    expect(new Set(stated.map((entry) => entry.message)).size).toBe(3);
    for (const { reason, message } of stated) {
      expect(message).toContain('4');
      expect(message.toLowerCase()).toContain(reason.split('-')[0]!.toLowerCase());
    }
  });
});
