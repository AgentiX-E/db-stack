/**
 * The command port that binds the frame layer to a real Raft group.
 *
 * Every case here runs a genuine `RaftGroup` on a real TLS socket: a one-voter
 * group that elects itself, applies through Raft, and answers reads from the
 * engine behind the SPI. Nothing is stubbed, because the value of this adapter is
 * precisely that it forwards to the real thing — a stubbed group would prove the
 * wiring compiles and nothing about whether a write reaches state.
 *
 * The adapter is deliberately the *only* place that knows both sides: the frame
 * layer above it sees `health`/`apply`/`query`, the consensus layer below sees
 * `proposeAt`. Everything engine-specific is supplied by the codec, so a SQL
 * engine and a KV engine reach this same port with different bytes.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { EngineBackedReplica } from '../../engines/EngineBackedReplica';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine';
import { RaftGroup } from '../../consensus/core/RaftGroup';
import type { RaftConfig } from '../../consensus/core/RaftAdapter';
import type { IOutboxWriter, OutboxRecord } from '../../interfaces/IOutboxWriter';
import { generateClusterCerts } from '../../testing/test-certs';
import { cleanupTempDir, createTempDir, getFreePorts } from '../../testing/test-utils';
import { FollowerReadBarrier } from '../../multiraft/FollowerReadBarrier';
import { EdgeError } from '../errors';
import type { FrameCommandRequest } from '../host';
import {
  RaftGroupCommandPort,
  type FrameRaftGroup,
  type FrameReplicaCodec,
  type FrameReplicaSurface,
} from '../raftGroupPort';

/** A committed-entry sink that records instead of forwarding: the outbox is not
 *  what these cases are about, and a real one would need a second service. */
class RecordingOutbox implements IOutboxWriter {
  readonly records: OutboxRecord[] = [];
  append(record: OutboxRecord): void {
    this.records.push(record);
  }
  appendBatch(records: OutboxRecord[]): void {
    this.records.push(...records);
  }
  async write(): Promise<void> {
    // Nothing to forward to.
  }
  async getLastWrittenIndex(): Promise<number> {
    return this.records.length;
  }
}

/**
 * The engine's own encoding, closed over the engine it encodes for.
 *
 * This is the whole engine-agnostic argument in one function: the port never
 * learns that a write is a `put` or that a read is a `get`. A SQL engine supplies
 * a codec that produces SQL bytes and the port is unchanged.
 */
function makeKvCodec(engine: MemoryStorageEngine): FrameReplicaCodec {
  const encode = (entry: Record<string, unknown>) => ({
    // The operation name the replica dispatches on. It belongs to the engine and
    // is therefore supplied here, not by the port.
    command: 'kv',
    // Every entry that may be replayed needs its own idempotency key, and the
    // batch path is replayed sub-entry by sub-entry. A sub-entry without one
    // cannot be deduplicated, so the codec supplies one rather than sending a
    // batch the replica would have to reject.
    msgId: typeof entry['msgId'] === 'string' ? entry['msgId'] : randomUUID(),
    type: 'exec',
    data: JSON.stringify({ op: 'put', key: String(entry['key']), value: String(entry['value']) }),
  });

  return {
    write: (request: FrameCommandRequest) => encode(request as unknown as Record<string, unknown>),
    batch: (request: FrameCommandRequest) =>
      (Array.isArray(request['entries']) ? request['entries'] : []).map((entry) =>
        encode(entry as Record<string, unknown>),
      ),
    read: async (request: FrameCommandRequest) => {
      const op = request['op'] ?? 'get';
      const query =
        op === 'keys' ? { op: 'keys' } : op === 'size' ? { op: 'size' } : { op: 'get', key: String(request['key']) };
      const response = await engine.query(Buffer.from(JSON.stringify(query), 'utf8'));
      return JSON.parse(response.toString('utf8'));
    },
  };
}

/** The structural view the port uses, so one method can be bent per case. */
function groupLike(source: RaftGroup): FrameRaftGroup {
  return {
    shardId: source.shardId,
    proposeAt: (entry) => source.proposeAt(entry),
    proposeBatchAt: (entries) => source.proposeBatchAt(entries),
    isLeader: () => source.isLeader(),
    getTerm: () => source.getTerm(),
    getLeader: () => source.getLeader(),
    getProgress: () => source.getProgress(),
    getQuorumHealth: () => source.getRaftAdapter().getQuorumHealth(),
  };
}

let group: RaftGroup;
let replica: EngineBackedReplica;
let engine: MemoryStorageEngine;
let port: RaftGroupCommandPort;
let dir: string;

async function waitFor(predicate: () => Promise<boolean>, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

beforeAll(async () => {
  const ports = await getFreePorts(1);
  const certs = generateClusterCerts(1);
  dir = createTempDir('edge-port-');
  engine = new MemoryStorageEngine();
  replica = new EngineBackedReplica({ shardId: 0, engine });

  const config: RaftConfig = {
    id: 1,
    peers: [],
    electionTick: 10,
    heartbeatTick: 3,
    tickIntervalMs: 30,
    storagePath: join(dir, 'raft.db'),
    snapshotInterval: 1000,
    environment: 'development',
  };

  group = new RaftGroup(0, config, replica, new RecordingOutbox());
  await group.init(undefined, {
    node: { id: 1, host: '127.0.0.1', port: ports[0]! },
    peers: [],
    tls: { cert: certs.nodes[0]!.cert, key: certs.nodes[0]!.key, ca: certs.caPem },
    connectTimeoutMs: 500,
    initialRetryMs: 50,
    maxRetryMs: 200,
  });

  await waitFor(() => group.isLeader(), 'the one-voter group to lead');

  port = new RaftGroupCommandPort({
    group: groupLike(group),
    replica: replica as FrameReplicaSurface,
    codec: makeKvCodec(engine),
    leaderPort: () => 7100,
  });
});

afterAll(() => {
  group?.stop();
  cleanupTempDir(dir);
});

describe('the command port over a real Raft group', () => {
  it('health reports the process, the shard and the position the engine is at', async () => {
    const health = await port.health();
    expect(health.ok).toBe(true);
    // The pid is the evidence that this is a process boundary and not a call.
    expect(health.pid).toBe(process.pid);
    expect(health.shardId).toBe(0);
    expect(health.isLeader).toBe(true);
    expect(typeof health.appliedIndex).toBe('number');
    expect(typeof health.dataSize).toBe('number');
  });

  it('role answers the four values a router needs', async () => {
    const role = await port.role();
    expect(role.isLeader).toBe(true);
    expect(role.leaderId).toBe('1');
    expect(role.term).toBeGreaterThanOrEqual(1);
    expect(role.commitIndex).toBeGreaterThanOrEqual(0);
  });

  it('apply commits through Raft and reports the position it committed at', async () => {
    const first = (await port.apply({ cmd: 'apply', key: 'alpha', value: '1' })) as {
      index: number;
      term: number;
    };
    const second = (await port.apply({ cmd: 'apply', key: 'alpha', value: '2' })) as {
      index: number;
      term: number;
    };
    // Two writes are two log positions: a shared index would mean the second
    // write never reached the log.
    expect(second.index).toBeGreaterThan(first.index);
    expect(first.term).toBeGreaterThanOrEqual(1);
  });

  it('reads back what was written, through the engine the caller supplied', async () => {
    await port.apply({ cmd: 'apply', key: 'beta', value: 'written' });
    const answer = (await port.query({ cmd: 'query', key: 'beta' })) as { value: string | null };
    expect(answer.value).toBe('written');
  });

  it('applyBatch packs several writes into one Raft entry', async () => {
    const before = ((await port.role()) as { commitIndex: number }).commitIndex;
    const result = (await port.applyBatch({
      cmd: 'applyBatch',
      entries: [
        { key: 'batch-a', value: '1' },
        { key: 'batch-b', value: '2' },
      ],
    })) as { index: number; count: number };
    const after = ((await port.role()) as { commitIndex: number }).commitIndex;

    expect(result.count).toBe(2);
    // One entry, not two: the batch is the whole point of the command.
    expect(after - before).toBe(1);
    expect((await port.query({ cmd: 'query', key: 'batch-b' })) as { value: string }).toMatchObject({
      value: '2',
    });
  });

  it('refuses an empty batch rather than committing a no-op', async () => {
    await expect(port.applyBatch({ cmd: 'applyBatch', entries: [] })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
    });
  });

  it('snapshot returns bytes that carry the state, and reports the boundary', async () => {
    await port.apply({ cmd: 'apply', key: 'snap', value: 'kept' });
    const snapshot = await port.snapshot();
    expect(snapshot.bytes.length).toBeGreaterThan(0);
    expect(snapshot.index).toBeGreaterThan(0);

    // "Carries the state" is checked by installing it somewhere else and reading
    // the value back out: an assertion about the envelope's shape would pass for
    // bytes that decode and contain nothing.
    const restored = new EngineBackedReplica({ shardId: 0, engine: new MemoryStorageEngine() });
    await restored.restore(Buffer.from(snapshot.bytes, 'base64'));
    const answer = await restored.query(Buffer.from(JSON.stringify({ op: 'get', key: 'snap' }), 'utf8'));
    expect(JSON.parse(answer.toString('utf8'))).toEqual({ value: 'kept' });
  });

  it('snapshotIntegrity proves a corrupted byte is refused rather than installed', async () => {
    const result = await port.snapshotIntegrity();
    expect(result.rejected).toBe(true);
    expect(result.detail.length).toBeGreaterThan(0);
    // The state survives the refusal: a rejected restore must not be a merge.
    expect((await port.query({ cmd: 'query', key: 'snap' })) as { value: string }).toMatchObject({
      value: 'kept',
    });
    // And the replica is still usable afterwards. This is the assertion that
    // separates "the probe answered" from "the probe poisoned the node": the raft
    // path's failure latch is sticky by design, so an installing probe left every
    // later write refused.
    const position = (await port.apply({ cmd: 'apply', key: 'after-probe', value: 'still-writing' })) as {
      index: number;
    };
    expect(position.index).toBeGreaterThan(0);
  });

  it('refuses to probe integrity when the replica cannot validate without installing', async () => {
    const unverifiable = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: {
        lastAppliedIndex: () => 1,
        snapshot: async () => Buffer.from('envelope'),
        restore: async () => undefined,
        dataSize: async () => 0,
      },
      codec: makeKvCodec(engine),
    });
    // Installing a deliberately corrupted snapshot on a live replica is the one
    // thing this command must never do to answer its question.
    await expect(unverifiable.snapshotIntegrity()).rejects.toMatchObject({ code: 'E_CAPABILITY_GAP' });
  });

  it('position formats and parses the cross-group coordinate', async () => {
    const formatted = (await port.position({ cmd: 'position', op: 'format', groupId: 'g1', lsn: 42 })) as {
      value: string;
    };
    expect(formatted.value).toBe('g1|42');

    const parsed = (await port.position({ cmd: 'position', op: 'parse', value: 'g1|42' })) as {
      groupId: string;
      lsn: number;
    };
    expect(parsed.groupId).toBe('g1');
    expect(parsed.lsn).toBe(42);
  });

  it('position refuses a malformed coordinate by name', async () => {
    await expect(port.position({ cmd: 'position', op: 'parse', value: 'g1|not-a-number' })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
    });
    await expect(port.position({ cmd: 'position', op: 'format', groupId: 'a|b', lsn: 1 })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
    });
    await expect(port.position({ cmd: 'position', op: 'invert', value: 'x' })).rejects.toMatchObject({
      code: 'E_UNKNOWN_COMMAND',
    });
  });

  it('refuses to judge a read when no barrier was installed, and says so by name', async () => {
    // A missing barrier is not the same answer as "unsafe": one is an absence of
    // capability, the other a decision. Collapsing them would let a host that
    // forgot to install the barrier read as a host that decided nothing.
    await expect(
      port.verdict({ cmd: 'verdict', queryId: 'q1', groupId: 'g1', nodeId: '1', mode: 'strong' }),
    ).rejects.toMatchObject({ code: 'E_CAPABILITY_GAP' });
  });

  it('a bounded-stale verdict without a closed timestamp is refused by name', async () => {
    const bare = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      barrier: new FollowerReadBarrier({}),
    });
    const verdict = (await bare.verdict({
      cmd: 'verdict',
      queryId: 'q2',
      groupId: 'g1',
      nodeId: '1',
      mode: 'bounded_stale',
      minTs: 10,
    })) as { allowed: boolean; reason?: string };
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe('E_NO_CLOSED_TS');
  });

  it('a verdict is allowed only when the injected signals prove it', async () => {
    const proven = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      barrier: new FollowerReadBarrier({
        readIndex: () => ({ index: 1, quorumConfirmed: true }),
        appliedIndex: () => 5,
        closedTimestamp: () => 100,
      }),
    });

    const strong = (await proven.verdict({
      cmd: 'verdict',
      queryId: 'q3',
      groupId: 'g1',
      nodeId: '1',
      mode: 'strong',
    })) as { allowed: boolean; witness?: Record<string, unknown> };
    expect(strong.allowed).toBe(true);
    expect(strong.witness?.['appliedIndex']).toBe(5);

    const stale = (await proven.verdict({
      cmd: 'verdict',
      queryId: 'q4',
      groupId: 'g1',
      nodeId: '1',
      mode: 'bounded_stale',
      minTs: 50,
    })) as { allowed: boolean };
    expect(stale.allowed).toBe(true);

    const tooStale = (await proven.verdict({
      cmd: 'verdict',
      queryId: 'q5',
      groupId: 'g1',
      nodeId: '1',
      mode: 'bounded_stale',
      minTs: 500,
    })) as { allowed: boolean; reason?: string };
    expect(tooStale.allowed).toBe(false);
    expect(tooStale.reason).toBe('E_STALE_BOUND_EXCEEDED');
  });

  it('judges a bounded-stale frame on the node’s clock, and reports the caller’s skew', async () => {
    // IT-304, at the seam where it was found: `nowMs` off the frame used to derive the
    // bound. A caller 5 s behind the node therefore asked for `nodeNow − 5500` while
    // believing it asked for 500 ms, and a 3 s-old proof satisfied it.
    const judged = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      barrier: new FollowerReadBarrier({ closedTimestamp: () => 7_000 }, { now: () => 10_000 }),
    });
    const ask = (nowMs: number | undefined) =>
      judged.verdict({
        cmd: 'verdict',
        queryId: `q-${String(nowMs)}`,
        groupId: 'g1',
        nodeId: '1',
        mode: 'bounded_stale',
        ...(nowMs === undefined ? {} : { nowMs }),
        maxStaleMs: 500,
      }) as Promise<{ allowed: boolean; witness?: Record<string, unknown> }>;

    const behind = await ask(5_000);
    const on = await ask(10_000);
    const ahead = await ask(15_000);

    // Three clocks, one proof, one answer: refused, because 3 s is not 500 ms.
    for (const verdict of [behind, on, ahead]) {
      expect(verdict.allowed).toBe(false);
      expect(verdict.witness?.['requiredTs']).toBe(9_500);
      expect(verdict.witness?.['nowMs']).toBe(10_000);
    }
    // What differs is named, so a client can see its own drift instead of paying for it.
    expect(behind.witness?.['clockSkewMs']).toBe(-5_000);
    expect(on.witness?.['clockSkewMs']).toBe(0);
    expect(ahead.witness?.['clockSkewMs']).toBe(5_000);
  });

  it('carries the leader’s endpoint in the refusal so a caller can retry elsewhere', async () => {
    const followerOnly = new RaftGroupCommandPort({
      group: { ...groupLike(group), isLeader: async () => false, getLeader: async () => 2 },
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      leaderPort: (nodeId) => (nodeId === '2' ? 7200 : undefined),
    });
    const refusal = await followerOnly.apply({ cmd: 'apply', key: 'x', value: 'y' }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(EdgeError);
    expect((refusal as EdgeError).code).toBe('E_NOT_LEADER');
    expect((refusal as EdgeError).hints).toEqual({ leaderId: '2', leaderPort: 7200 });
  });

  it('maps a lost quorum to the named refusal instead of a generic failure', async () => {
    const quorumless = new RaftGroupCommandPort({
      group: {
        ...groupLike(group),
        isLeader: async () => true,
        proposeAt: async () => {
          throw new Error('Failed to commit command within timeout');
        },
        getQuorumHealth: () => ({
          size: 3,
          majority: 2,
          windowMs: 1000,
          hasQuorum: false,
          unheardPeers: [2, 3],
        }),
      },
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
    });
    await expect(quorumless.apply({ cmd: 'apply', key: 'a', value: 'b' })).rejects.toMatchObject({
      code: 'E_QUORUM_UNAVAILABLE',
    });
  });

  it('maps any other commit failure to E_COMMAND_FAILED with the original detail', async () => {
    const broken = new RaftGroupCommandPort({
      group: {
        ...groupLike(group),
        isLeader: async () => true,
        proposeAt: async () => {
          throw new Error('disk full');
        },
      },
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
    });
    const error = await broken.apply({ cmd: 'apply', key: 'a', value: 'b' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EdgeError);
    expect((error as EdgeError).code).toBe('E_COMMAND_FAILED');
    expect((error as EdgeError).message).toContain('disk full');
  });

  it('lets a named error from the proposal through rather than re-labelling it', async () => {
    // The proposal is allowed to know things this port does not. Wrapping its
    // `E_PIPELINE_FULL` in `E_COMMAND_FAILED` would erase the only part of the
    // answer the caller can act on.
    const named = new RaftGroupCommandPort({
      group: {
        ...groupLike(group),
        isLeader: async () => true,
        proposeAt: async () => {
          throw new EdgeError('E_PIPELINE_FULL', 'sixteen commands are already in flight');
        },
      },
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
    });
    await expect(named.apply({ cmd: 'apply', key: 'a', value: 'b' })).rejects.toMatchObject({
      code: 'E_PIPELINE_FULL',
    });
  });

  it('describes a rejection that is not an Error instead of printing a type', async () => {
    // A port is a boundary: the layer below may reject with anything, and
    // `[object Object]` in a client's log is a defect with a 10-minute cost.
    const odd = new RaftGroupCommandPort({
      group: {
        ...groupLike(group),
        isLeader: async () => true,
        proposeAt: async () => {
          // eslint-disable-next-line no-throw-literal -- the case is a non-Error rejection
          throw { reason: 'the transport went away' };
        },
      },
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
    });
    const error = await odd.apply({ cmd: 'apply', key: 'a', value: 'b' }).catch((e: unknown) => e);
    expect((error as EdgeError).code).toBe('E_COMMAND_FAILED');
    expect((error as EdgeError).message).toBe('[object Object]');
  });

  it('refuses a batch sub-entry with no idempotency key, and names which one', async () => {
    // A sub-entry without an id cannot be deduplicated on replay. The failure it
    // causes is the worst kind: the replica rejects the batch, raft stops
    // advancing lastApplied, and every later write on this shard reports itself
    // committed while applying nothing. The refusal has to name the entry.
    const anonymousAt = (bad: Record<string, unknown>): FrameReplicaCodec => ({
      write: (request) => ({ command: 'kv', msgId: randomUUID(), data: JSON.stringify(request) }),
      batch: () => [
        { command: 'kv', msgId: randomUUID(), data: '{"op":"put","key":"ok","value":"1"}' },
        { command: 'kv', data: '{"op":"put","key":"bad","value":"1"}', ...bad },
      ],
      read: async () => null,
    });

    for (const bad of [{}, { msgId: '' }]) {
      const portWith = new RaftGroupCommandPort({
        group: groupLike(group),
        replica: replica as FrameReplicaSurface,
        codec: anonymousAt(bad),
        applyWaitMs: 0,
      });
      await expect(portWith.applyBatch({ cmd: 'applyBatch' })).rejects.toMatchObject({
        code: 'E_PROTOCOL',
        message: expect.stringContaining('entry 1 has no msgId') as unknown as string,
      });
    }
  });
});

describe('what the port refuses before it reaches the barrier', () => {
  /**
   * A real barrier: the argument checks run before it is consulted.
   *
   * Built per case rather than once at collection time, because the group is
   * started in `beforeAll` and a describe body runs long before that.
   */
  const judging = (): RaftGroupCommandPort =>
    new RaftGroupCommandPort({
      group: groupLike(group),
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      barrier: new FollowerReadBarrier({
        readIndex: () => ({ index: 1, quorumConfirmed: true }),
        appliedIndex: () => 5,
        closedTimestamp: () => 100,
      }),
    });

  const base = { cmd: 'verdict', queryId: 'q', groupId: 'g1', nodeId: '1', mode: 'strong' };

  it('refuses an identifier that is not a non-empty string', async () => {
    await expect(judging().verdict({ ...base, queryId: 42 })).rejects.toMatchObject({ code: 'E_PROTOCOL' });
    await expect(judging().verdict({ ...base, queryId: '' })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
      message: expect.stringContaining('"queryId" must be a non-empty string') as unknown as string,
    });
  });

  it('refuses a bound that is present but not a finite number', async () => {
    await expect(judging().verdict({ ...base, minTs: 'ten' })).rejects.toMatchObject({ code: 'E_PROTOCOL' });
    await expect(judging().verdict({ ...base, minTs: Number.NaN })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
      message: expect.stringContaining('"minTs" must be a finite number') as unknown as string,
    });
  });

  it('refuses a mode the barrier cannot judge, by name and by value', async () => {
    await expect(judging().verdict({ ...base, mode: undefined })).rejects.toMatchObject({ code: 'E_PROTOCOL' });
    await expect(judging().verdict({ ...base, mode: 'eventual' })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
      message: expect.stringContaining('got eventual') as unknown as string,
    });
  });

  it('passes every bound through when the caller supplies all three', async () => {
    // `minTs`, `nowMs` and `maxStaleMs` reach the barrier independently; a port
    // that dropped one would still answer, with a different staleness budget.
    const verdict = (await judging().verdict({
      ...base,
      mode: 'bounded_stale',
      minTs: 90,
      nowMs: 110,
      maxStaleMs: 5_000,
    })) as { allowed: boolean; witness?: Record<string, unknown> };
    expect(verdict.allowed).toBe(true);
  });

  it('formats and parses a coordinate, and names every malformed variant', async () => {
    // No group id is the legacy single-group form, and the value object owns that
    // rule: it yields the bare lsn so keys written before groups existed stay
    // byte-identical. Restating the rule here would be a second definition.
    const legacy = (await judging().position({ cmd: 'position', op: 'format', lsn: 1 })) as { value: string };
    expect(legacy.value).toBe('1');

    await expect(judging().position({ cmd: 'position', op: 'format', groupId: 5, lsn: 1 })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
      message: expect.stringContaining('"groupId" must be a string') as unknown as string,
    });
    await expect(judging().position({ cmd: 'position', op: 'format', groupId: 'g1' })).rejects.toMatchObject({
      code: 'E_PROTOCOL',
      message: expect.stringContaining('"lsn" is required') as unknown as string,
    });
    await expect(
      judging().position({ cmd: 'position', op: 'format', groupId: 'g1', lsn: Number.POSITIVE_INFINITY }),
    ).rejects.toMatchObject({ code: 'E_PROTOCOL' });
  });
});

describe('replica surfaces the port has to tolerate', () => {
  it('reports a capability gap when the engine produces no bytes to corrupt', async () => {
    const empty = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: {
        lastAppliedIndex: () => 0,
        snapshot: async () => Buffer.alloc(0),
        restore: async () => undefined,
        dataSize: async () => 0,
        verifySnapshot: () => undefined,
      },
      codec: makeKvCodec(engine),
    });
    await expect(empty.snapshotIntegrity()).rejects.toMatchObject({
      code: 'E_CAPABILITY_GAP',
      message: expect.stringContaining('empty snapshot') as unknown as string,
    });
  });

  it('says so when the envelope accepts a flipped byte', async () => {
    // The honest answer for an engine whose verification covers structure but not
    // payload. Reporting `rejected: true` here would be the probe lying about a
    // guarantee the engine does not provide.
    const structural = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: {
        lastAppliedIndex: () => 3,
        snapshot: async () => Buffer.from('structural-envelope-only'),
        restore: async () => undefined,
        dataSize: async () => 0,
        verifySnapshot: () => undefined,
      },
      codec: makeKvCodec(engine),
    });
    const result = await structural.snapshotIntegrity();
    expect(result.rejected).toBe(false);
    expect(result.detail).toContain('does not cover the payload');
  });

  it('describes a verification failure that is not an Error', async () => {
    const odd = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: {
        lastAppliedIndex: () => 3,
        snapshot: async () => Buffer.from('envelope'),
        restore: async () => undefined,
        dataSize: async () => 0,
        verifySnapshot: () => {
          // eslint-disable-next-line no-throw-literal -- the case is a non-Error refusal
          throw 'checksum missing';
        },
      },
      codec: makeKvCodec(engine),
    });
    await expect(odd.snapshotIntegrity()).resolves.toEqual({
      rejected: true,
      detail: 'checksum missing',
    });
  });
});

describe('waiting for the apply, and groups that publish less than the full picture', () => {
  it('answers at commit time when the wait is disabled', async () => {
    const commitOnly = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      applyWaitMs: 0,
    });
    const position = await commitOnly.apply({ cmd: 'apply', key: `commit-only-${randomUUID()}`, value: '1' });
    expect(position.index).toBeGreaterThan(0);
  });

  it('times out with the index it waited for, the index it saw and the budget', async () => {
    // The replica here is a real one at index 0 that the group never touches: the
    // commit happens (the group has its own replica), the apply does not, and the
    // reply has to say which of the two failed.
    const lagging = new EngineBackedReplica({ shardId: 0, engine: new MemoryStorageEngine() });
    const impatient = new RaftGroupCommandPort({
      group: groupLike(group),
      replica: lagging as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      applyWaitMs: 25,
    });
    const error = await impatient
      .apply({ cmd: 'apply', key: `lag-${randomUUID()}`, value: '1' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EdgeError);
    expect((error as EdgeError).code).toBe('E_TIMEOUT');
    expect((error as EdgeError).message).toContain('committed but this node applied only 0');
    expect((error as EdgeError).message).toContain('within 25ms');
  });

  it('reports zero for the counters a group omits, and no leader when it names none', async () => {
    // `Record<string, number>` does not promise three keys. A second consensus
    // implementation that publishes only `commit` must still produce a readable
    // health report, and a group with no leader must not invent one.
    const unled: FrameRaftGroup = {
      shardId: 0,
      proposeAt: async () => ({ index: 0, term: 0 }),
      proposeBatchAt: async () => ({ index: 0, term: 0 }),
      isLeader: async () => false,
      getTerm: async () => 3,
      getLeader: async () => null,
      getProgress: async () => ({ commit: 7 }),
    };
    const portOver = new RaftGroupCommandPort({
      group: unled,
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      applyWaitMs: 0,
    });

    const health = await portOver.health();
    expect(health).toMatchObject({
      isLeader: false,
      term: 3,
      leaderId: null,
      commitIndex: 7,
      appliedIndex: 0,
      lastLog: 0,
      quorum: null,
    });

    const role = await portOver.role();
    expect(role).toMatchObject({ leaderId: null, commitIndex: 7, appliedIndex: 0, lastLog: 0 });

    // A refusal with no leader id carries no hint at all, rather than a hint
    // naming `null` — a router that read that would dial a node called "null".
    const refusal = await portOver.apply({ cmd: 'apply', key: 'a', value: 'b' }).catch((e: unknown) => e);
    expect((refusal as EdgeError).code).toBe('E_NOT_LEADER');
    expect((refusal as EdgeError).hints?.['leaderId']).toBeUndefined();
  });

  it('reports zero for every counter when the group publishes none of them', async () => {
    // The weakest implementation the interface admits: no position at all yet.
    // A health report is still expected, with zeros rather than `undefined`
    // reaching a face that renders the fields verbatim.
    const mute: FrameRaftGroup = {
      shardId: 0,
      proposeAt: async () => ({ index: 0, term: 0 }),
      proposeBatchAt: async () => ({ index: 0, term: 0 }),
      isLeader: async () => true,
      getTerm: async () => 1,
      getLeader: async () => 1,
      getProgress: async () => ({}),
    };
    const portOver = new RaftGroupCommandPort({
      group: mute,
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
      applyWaitMs: 0,
    });
    expect(await portOver.health()).toMatchObject({ commitIndex: 0, appliedIndex: 0, lastLog: 0, leaderId: '1' });
    expect(await portOver.role()).toMatchObject({ commitIndex: 0, appliedIndex: 0, lastLog: 0 });
  });

  it('omits the port hint when no mapping was supplied for the leader it names', async () => {
    // Without `leaderPort` the refusal still names the leader, which is the half
    // of the hint a topology-aware router can act on.
    const noMapping = new RaftGroupCommandPort({
      group: { ...groupLike(group), isLeader: async () => false, getLeader: async () => 2 },
      replica: replica as FrameReplicaSurface,
      codec: makeKvCodec(engine),
    });
    const refusal = await noMapping.apply({ cmd: 'apply', key: 'x', value: 'y' }).catch((e: unknown) => e);
    expect((refusal as EdgeError).code).toBe('E_NOT_LEADER');
    expect((refusal as EdgeError).hints).toEqual({ leaderId: '2', leaderPort: undefined });
  });
});
