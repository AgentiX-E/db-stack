/**
 * IT-359 — cluster artifact mutation convergence.
 *
 * The IT-341 target left deterministic survivors in the four tiering files:
 * snapshot boundaries, watermark replays masked by a higher inner index, error
 * messages and timers, optional read barriers, port forwarding and a timeout
 * default that the 0 ms case could not distinguish. This suite kills those
 * survivors by behaviour without changing the artifact contract.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReadProof, RaftAdapter } from '../../consensus/core/RaftAdapter';
import type { RaftGroup } from '../../consensus/core/RaftGroup';
import type { ApplyEntry, IShardReplica } from '../../interfaces/IShardReplica';
import {
  ARTIFACT_ENTRY_TYPE,
  ARTIFACT_MARKER,
  ARTIFACT_VERSION,
  ArtifactDigestMismatchError,
  ArtifactMalformedError,
  ArtifactRegister,
  ArtifactReplica,
  ArtifactTimeoutError,
  ClusterArtifactStore,
  computeDigest,
  decodeArtifact,
  encodeArtifact,
  frameArtifacts,
  raftAdapterArtifactPort,
  raftGroupArtifactPort,
  unframeArtifacts,
  withArtifacts,
} from '../../index';
import type { ArtifactProposal, ArtifactReplicationPort } from '../../index';

const enc = new TextEncoder();
const bytesOf = (text: string): Uint8Array => enc.encode(text);
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

function commandFor(content: Uint8Array, id: string, overrides: Partial<{ digest: string; sizeBytes: number }> = {}) {
  return {
    id,
    op: 'put' as const,
    digest: overrides.digest ?? computeDigest(content),
    sizeBytes: overrides.sizeBytes ?? content.byteLength,
    content: b64(content),
  };
}

function entryFor(content: Uint8Array, id: string, index: number) {
  return { index, data: encodeArtifact(commandFor(content, id)) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ArtifactCommand canonical content', () => {
  const marker = { [ARTIFACT_MARKER]: ARTIFACT_VERSION, id: 'a', op: 'put', digest: 'd', sizeBytes: 0 };

  it('refuses base64 that passes the alphabet check but does not round-trip', () => {
    // 'AB==' has length 4 and valid alphabet/padding, but decodes to bytes that
    // canonical base64 spells 'AA=='; accepting both would hash two spellings as one.
    expect(decodeArtifact(JSON.stringify({ ...marker, content: 'AB==' }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...marker, content: 'AB==AAAA' }))).toBe('shape');
  });

  it('refuses a canonical string with non-zero length multiple mismatch', () => {
    for (const content of ['YQ', 'YQ=', 'YQ===', 'Y Q==', 'YQ==\n']) {
      expect(decodeArtifact(JSON.stringify({ ...marker, content }))).toBe('shape');
    }
  });

  it('accepts the canonical spellings of empty and non-empty bytes', () => {
    expect(decodeArtifact(JSON.stringify({ ...marker, content: '' }))).toMatchObject({ content: '' });
    expect(decodeArtifact(JSON.stringify({ ...marker, content: 'YQ==' }))).toMatchObject({ content: 'YQ==' });
  });
});

describe('ArtifactReplica snapshot frames and watermark boundaries', () => {
  it('returns null for snapshots shorter than the header or without the magic', () => {
    expect(unframeArtifacts(Buffer.alloc(0))).toBeNull();
    expect(unframeArtifacts(Buffer.alloc(11))).toBeNull();
    expect(unframeArtifacts(Buffer.from('DBAR'))).toBeNull();
    expect(unframeArtifacts(Buffer.from('XBAR\r\n\u0000\u0000\u0000\u0001\u0000\u0000\u0000\u0000'))).toBeNull();
  });

  it('accepts a frame whose register length ends exactly at the buffer end', () => {
    const frame = frameArtifacts('{"version":1,"artifacts":[]}', Buffer.alloc(0));
    expect(unframeArtifacts(frame)).toEqual({
      artifacts: '{"version":1,"artifacts":[]}',
      inner: Buffer.alloc(0),
    });
  });

  it('keeps its watermark when a lower-index artifact replay arrives with an idle inner replica', async () => {
    const inner = new (class implements IShardReplica {
      applied: ApplyEntry[] = [];
      async apply(entry: ApplyEntry): Promise<void> {
        this.applied.push(entry);
      }
      async getAppliedIndex(): Promise<number> {
        return 0;
      }
      lastAppliedIndex(): number {
        return 0;
      }
      shardId(): number {
        return 0;
      }
      async snapshot(): Promise<Buffer> {
        return Buffer.alloc(0);
      }
      async restore(): Promise<void> {}
      async dataSize(): Promise<number> {
        return 0;
      }
    })();
    const { replica } = withArtifacts(inner);
    const high = entryFor(bytesOf('high'), 'high', 5);
    await replica.apply({ index: 5, term: 1, command: 'c', data: high.data });
    const low = entryFor(bytesOf('low'), 'low', 1);
    await replica.apply({ index: 1, term: 1, command: 'c', data: low.data });
    expect(inner.applied).toHaveLength(0);
    expect(replica.lastAppliedIndex()).toBe(5);
    expect(await replica.getAppliedIndex()).toBe(5);
  });

  it('counts an engine entry the inner replica applied without moving its own watermark', async () => {
    const inner = new (class implements IShardReplica {
      async apply(): Promise<void> {}
      async getAppliedIndex(): Promise<number> {
        return 0;
      }
      lastAppliedIndex(): number {
        return 0;
      }
      shardId(): number {
        return 0;
      }
      async snapshot(): Promise<Buffer> {
        return Buffer.alloc(0);
      }
      async restore(): Promise<void> {}
      async dataSize(): Promise<number> {
        return 0;
      }
    })();
    const replica = new ArtifactReplica(inner, new ArtifactRegister());
    await replica.apply({ index: 7, term: 1, command: 'kv', data: 'row' });
    expect(replica.lastAppliedIndex()).toBe(7);
    expect(await replica.getAppliedIndex()).toBe(7);
  });
});

describe('ArtifactRegister survivor edges', () => {
  it('pins the timeout error name and message', async () => {
    const register = new ArtifactRegister();
    const pending = register.expect('write-1', 5);
    await expect(pending.answer).rejects.toThrow(
      'no answer for artifact write write-1 within 5ms — the entry may not have been applied here',
    );
    await expect(register.expect('write-2', 5).answer).rejects.toMatchObject({ name: 'ArtifactTimeoutError' });
  });

  it('processes an index-zero envelope instead of treating it as a replay', () => {
    const register = new ArtifactRegister();
    register.absorb(entryFor(bytesOf('five'), 'five', 5));
    const damaged = JSON.stringify({ [ARTIFACT_MARKER]: 99, id: 'a' });
    expect(register.absorb({ index: 0, data: damaged })).toBe(true);
    expect(register.state()).toMatchObject({ appliedIndex: 5, discarded: 1 });
  });

  it('clears the waiter timer both when answered and when abandoned', async () => {
    const register = new ArtifactRegister();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const answered = register.expect('answered', 1_000);
    register.absorb(entryFor(bytesOf('answered'), 'answered', 1));
    expect((await answered.answer).ok).toBe(true);
    expect(clearSpy).toHaveBeenCalled();

    clearSpy.mockClear();
    const abandoned = register.expect('abandoned', 10);
    const states: string[] = [];
    abandoned.answer.then(
      () => states.push('resolved'),
      () => states.push('rejected'),
    );
    abandoned.abandon();
    expect(clearSpy).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(states).toEqual([]);
  });

  it('writes snapshot artifacts in digest-sorted order regardless of insertion order', () => {
    const register = new ArtifactRegister();
    const digests = ['alpha', 'beta', 'gamma'].map((text) => computeDigest(bytesOf(text))).sort();
    // Insert in descending digest order so insertion order cannot coincide with sorted order.
    let index = 0;
    for (const digest of [...digests].reverse()) {
      index += 1;
      const content = bytesOf(['alpha', 'beta', 'gamma'].find((text) => computeDigest(bytesOf(text)) === digest)!);
      register.absorb(entryFor(content, digest.slice(0, 8), index));
    }
    const parsed = JSON.parse(register.encode()) as { artifacts: Array<{ digest: string }> };
    expect(parsed.artifacts.map((item) => item.digest)).toEqual(digests);
  });

  it('refuses primitive snapshot roots and primitive artifact entries by exact message', () => {
    const register = new ArtifactRegister();
    expect(() => register.decode('"text"')).toThrow('artifact snapshot: not an object');
    expect(() => register.decode('5')).toThrow('artifact snapshot: not an object');
    expect(() => register.decode(JSON.stringify({ version: 1, artifacts: ['text'] }))).toThrow(
      'artifact snapshot: artifacts holds an entry that is not an object',
    );
  });

  it('reports missing fields when any one of digest, sizeBytes or content has the wrong type', () => {
    const register = new ArtifactRegister();
    const content = b64(bytesOf('x'));
    const digest = computeDigest(bytesOf('x'));
    const sizeBytes = bytesOf('x').byteLength;
    const badEntries = [
      { digest: 7, sizeBytes, content },
      { digest, sizeBytes: '1', content },
      { digest, sizeBytes, content: 7 },
      { digest, content },
      { sizeBytes, content },
      { digest, sizeBytes },
    ];
    for (const bad of badEntries) {
      expect(() => register.decode(JSON.stringify({ version: 1, artifacts: [bad] }))).toThrow(
        'artifact snapshot: artifacts holds an entry with missing fields',
      );
    }
  });
});

describe('ClusterArtifactStore survivor edges', () => {
  function makeStore(options: { timeoutMs?: number } = {}) {
    const register = new ArtifactRegister();
    const proposed: ArtifactProposal[] = [];
    const waited: number[] = [];
    let index = 0;
    const port: ArtifactReplicationPort = {
      async proposeAt(entry) {
        proposed.push(entry);
        index += 1;
        const parsed = JSON.parse(entry.data) as ReturnType<typeof commandFor>;
        register.absorbProposed(
          JSON.stringify({
            msgId: parsed.id,
            command: entry.command,
            type: entry.type,
            data: encodeArtifact({ ...parsed, op: 'put' }),
          }),
          index,
        );
        return { index, term: 1 };
      },
      async waitForApplied(applied) {
        waited.push(applied);
      },
      async isLeader() {
        return true;
      },
      async leaderId() {
        return null;
      },
    };
    return { store: new ClusterArtifactStore({ port, register, timeoutMs: options.timeoutMs }), register, port };
  }

  it('pins the digest-mismatch and malformed error messages', async () => {
    const content = bytesOf('wrong digest');
    const digest = computeDigest(content);
    expect(new ArtifactDigestMismatchError(digest).message).toBe(`artifact bytes do not match digest ${digest}`);
    expect(new ArtifactDigestMismatchError(digest).name).toBe('ArtifactDigestMismatchError');
    expect(new ArtifactMalformedError(digest).message).toBe(
      `artifact entry for ${digest} is malformed: its size does not match its bytes`,
    );
    expect(new ArtifactMalformedError(digest).name).toBe('ArtifactMalformedError');
    const register = new ArtifactRegister();
    const port: ArtifactReplicationPort = {
      async proposeAt() {
        return { index: 1, term: 1 };
      },
      async waitForApplied() {},
      async isLeader() {
        return true;
      },
      async leaderId() {
        return null;
      },
    };
    const store = new ClusterArtifactStore({ port, register, timeoutMs: 5 });
    await expect(store.put(content)).rejects.toMatchObject({ timeoutMs: 5 });
  });

  it('reads local state when the port has no read barrier method at all', async () => {
    const register = new ArtifactRegister();
    const content = bytesOf('no barrier port');
    register.absorb(entryFor(content, 'one', 1));
    const port: ArtifactReplicationPort = {
      async proposeAt() {
        return { index: 1, term: 1 };
      },
      async waitForApplied() {},
      async isLeader() {
        return true;
      },
      async leaderId() {
        return null;
      },
    };
    const store = new ClusterArtifactStore({ port, register });
    expect(Buffer.from((await store.get(computeDigest(content)))!).toString('utf8')).toBe('no barrier port');
  });

  it('does not wait for a barrier whose proven flag is truthy but not true', async () => {
    const register = new ArtifactRegister();
    const content = bytesOf('truthy barrier');
    register.absorb(entryFor(content, 'one', 1));
    const waited: number[] = [];
    const port: ArtifactReplicationPort = {
      async proposeAt() {
        return { index: 1, term: 1 };
      },
      async waitForApplied(index) {
        waited.push(index);
      },
      async isLeader() {
        return true;
      },
      async leaderId() {
        return null;
      },
      async readBarrier() {
        return { proven: 1, index: 9 } as unknown as ReadProof;
      },
    };
    const store = new ClusterArtifactStore({ port, register });
    expect(await store.get(computeDigest(content))).toBeDefined();
    expect(waited).toEqual([]);
  });

  it('forwards waitForApplied to the RaftGroup with the requested index', async () => {
    const wait = vi.fn(async () => undefined);
    const port = raftGroupArtifactPort({
      proposeAt: async () => ({ index: 1, term: 1 }),
      waitForApplied: wait,
      isLeader: async () => true,
      getLeader: async () => 1,
      getRaftAdapter: () => ({ readBarrier: async () => ({ proven: false, reason: 'no-lease' }) }),
    } as unknown as RaftGroup);
    await port.waitForApplied(11);
    expect(wait).toHaveBeenCalledWith(11);
  });

  it('honours an explicit non-zero apply deadline', async () => {
    vi.useFakeTimers();
    const adapter = {
      getAppliedIndex: async () => 0,
      isLeader: async () => true,
      getLeader: () => null,
      readBarrier: async () => ({ proven: false, reason: 'no-quorum' }) as ReadProof,
    } as unknown as RaftAdapter;
    const port = raftAdapterArtifactPort(adapter, { appliedTimeoutMs: 25 });
    const settled = port.waitForApplied(5).then(
      () => 'resolved',
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await settled).toContain('stopped applying short of it');
  });

  it('resolves exactly when the replica applied index equals the requested one', async () => {
    const getAppliedIndex = vi.fn(async () => 5);
    const adapter = {
      getAppliedIndex,
      isLeader: async () => true,
      getLeader: () => null,
      readBarrier: async () => ({ proven: false, reason: 'no-quorum' }) as ReadProof,
    } as unknown as RaftAdapter;
    const port = raftAdapterArtifactPort(adapter, { appliedTimeoutMs: 20 });
    await port.waitForApplied(5);
    expect(getAppliedIndex).toHaveBeenCalledTimes(1);
  });
});
