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
});
