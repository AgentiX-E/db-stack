/**
 * IT-341 — the artifact store over a replication port.
 *
 * The store is the half a deployment calls: a write is an entry and its answer is what the
 * local register computed when it applied it; a read waits for the barrier when the port can
 * prove one; a member that does not order refuses with the leader in a field. The port here
 * is a real in-memory replication loop feeding a real register, not a stub of the store.
 */

import { describe, expect, it, vi } from 'vitest';

import type { ReadProof, RaftAdapter } from '../../consensus/core/RaftAdapter';
import type { RaftGroup } from '../../consensus/core/RaftGroup';
import {
  ARTIFACT_ENTRY_TYPE,
  ArtifactDigestMismatchError,
  ArtifactMalformedError,
  ArtifactNotOrderedByMemberError,
  ArtifactRegister,
  ArtifactTimeoutError,
  ClusterArtifactStore,
  DEFAULT_ARTIFACT_TIMEOUT_MS,
  computeDigest,
  decodeArtifact,
  encodeArtifact,
  raftAdapterArtifactPort,
  raftGroupArtifactPort,
} from '../../index';
import type { ArtifactProposal, ArtifactReplicationPort } from '../../index';

const enc = new TextEncoder();

function bytesOf(text: string): Uint8Array {
  return enc.encode(text);
}

interface PortOptions {
  leader?: boolean;
  leaderId?: number | null;
  barrier?: ReadProof | null;
  tamper?: 'digest' | 'size' | 'reject' | 'none';
  timeoutMs?: number;
}

/** A single-member replication loop: proposing is applying, in index order. */
class OneMemberPort implements ArtifactReplicationPort {
  readonly register: ArtifactRegister;
  readonly proposed: ArtifactProposal[] = [];
  readonly waited: number[] = [];
  leader: boolean;
  barrier: ReadProof | null;
  tamper: 'digest' | 'size' | 'reject' | 'none';
  readonly #leaderId: number | null;
  #index = 0;

  constructor(register: ArtifactRegister, options: PortOptions = {}) {
    this.register = register;
    this.leader = options.leader ?? true;
    this.#leaderId = options.leaderId === undefined ? null : options.leaderId;
    this.barrier = options.barrier ?? null;
    this.tamper = options.tamper ?? 'none';
  }

  async proposeAt(entry: ArtifactProposal): Promise<{ index: number; term: number }> {
    this.proposed.push(entry);
    if (this.tamper === 'reject') throw new Error('proposal lost its quorum');
    const index = ++this.#index;
    const parsed = JSON.parse(entry.data) as {
      id: string;
      digest: string;
      sizeBytes: number;
      content: string;
    };
    const command =
      this.tamper === 'digest'
        ? { ...parsed, digest: '0'.repeat(64) }
        : this.tamper === 'size'
          ? { ...parsed, sizeBytes: parsed.sizeBytes + 1 }
          : parsed;
    this.register.absorbProposed(
      JSON.stringify({
        msgId: parsed.id,
        command: entry.command,
        type: entry.type,
        data: encodeArtifact({ ...command, op: 'put' }),
      }),
      index,
    );
    return { index, term: 1 };
  }

  async waitForApplied(index: number): Promise<void> {
    this.waited.push(index);
  }

  async isLeader(): Promise<boolean> {
    return this.leader;
  }

  async leaderId(): Promise<number | null> {
    return this.#leaderId;
  }

  async readBarrier(): Promise<ReadProof> {
    return this.barrier ?? { proven: false, reason: 'no-lease' };
  }
}

function makeStore(options: PortOptions = {}): {
  store: ClusterArtifactStore;
  register: ArtifactRegister;
  port: OneMemberPort;
} {
  const register = new ArtifactRegister();
  const port = new OneMemberPort(register, options);
  const store = new ClusterArtifactStore({ port, register, timeoutMs: options.timeoutMs });
  return { store, register, port };
}

describe('ClusterArtifactStore writes', () => {
  it('commits a put as one artifact entry and reports stored once', async () => {
    const { store, port } = makeStore();
    const content = bytesOf('kernel v1');
    const first = await store.put(content);
    expect(first).toEqual({
      manifest: { digest: computeDigest(content), sizeBytes: content.byteLength },
      stored: true,
    });
    expect(port.proposed[0]).toMatchObject({ command: ARTIFACT_ENTRY_TYPE, type: ARTIFACT_ENTRY_TYPE });
    expect(decodeArtifact(port.proposed[0]!.data)).toMatchObject({ op: 'put', digest: computeDigest(content) });
    expect(port.waited).toContain(1);
    const second = await store.put(content);
    expect(second.stored).toBe(false);
    expect(second.manifest).toEqual(first.manifest);
    expect(await store.list()).toEqual([first.manifest]);
  });

  it('orders distinct artifacts by digest in the listing', async () => {
    const { store } = makeStore();
    const a = await store.put(bytesOf('a'));
    const b = await store.put(bytesOf('b'));
    const listed = (await store.list()).map((manifest) => manifest.digest);
    expect(listed).toEqual([a.manifest.digest, b.manifest.digest].sort());
  });

  it('refuses a write on a member that does not order, naming the leader', async () => {
    const { store } = makeStore({ leader: false, leaderId: 2 });
    const content = bytesOf('follower');
    await expect(store.put(content)).rejects.toMatchObject({
      name: 'ArtifactNotOrderedByMemberError',
      code: 'E_NOT_ORDERED',
      digest: computeDigest(content),
      leaderId: 2,
    });
    await expect(store.put(content)).rejects.toThrow(`the leader is 2 (digest '${computeDigest(content)}')`);
  });

  it('refuses a write on a member that knows of no leader', async () => {
    const { store } = makeStore({ leader: false });
    await expect(store.put(bytesOf('x'))).rejects.toThrow(/does not order artifacts and knows of no leader/);
  });

  it('rejects a put whose committed entry does not match its digest', async () => {
    const { store } = makeStore({ tamper: 'digest' });
    await expect(store.put(bytesOf('tampered'))).rejects.toBeInstanceOf(ArtifactDigestMismatchError);
    await expect(store.put(bytesOf('tampered'))).rejects.toMatchObject({ code: 'E_DIGEST_MISMATCH' });
    expect(await store.list()).toEqual([]);
  });

  it('rejects a put whose committed entry declares the wrong size', async () => {
    const { store } = makeStore({ tamper: 'size' });
    await expect(store.put(bytesOf('malformed'))).rejects.toBeInstanceOf(ArtifactMalformedError);
    await expect(store.put(bytesOf('malformed'))).rejects.toMatchObject({ code: 'E_ARTIFACT_MALFORMED' });
  });

  it('propagates a proposal failure and abandons its waiter', async () => {
    const { store, register } = makeStore({ tamper: 'reject' });
    await expect(store.put(bytesOf('lost'))).rejects.toThrow('proposal lost its quorum');
    expect(register.state().waiting).toBe(0);
  });

  it('times out a write that committed but was never applied here', async () => {
    const register = new ArtifactRegister();
    const port: ArtifactReplicationPort = {
      proposeAt: async () => ({ index: 1, term: 1 }),
      // The entry committed and this replica claims to have applied it, yet no register
      // entry arrived: the waiter must give up rather than hang a request handler.
      waitForApplied: async () => undefined,
      isLeader: async () => true,
      leaderId: async () => null,
    };
    const store = new ClusterArtifactStore({ port, register, timeoutMs: 5 });
    await expect(store.put(bytesOf('never applied'))).rejects.toBeInstanceOf(ArtifactTimeoutError);
    expect(register.state().waiting).toBe(0);
  });

  it('propagates a waitForApplied failure and abandons its waiter', async () => {
    const register = new ArtifactRegister();
    const port: ArtifactReplicationPort = {
      proposeAt: async () => ({ index: 1, term: 1 }),
      waitForApplied: async () => {
        throw new Error('replica fell behind');
      },
      isLeader: async () => true,
      leaderId: async () => null,
    };
    const store = new ClusterArtifactStore({ port, register });
    await expect(store.put(bytesOf('unapplied'))).rejects.toThrow('replica fell behind');
    expect(register.state().waiting).toBe(0);
    expect(store.state().artifacts).toBe(0);
  });
});

describe('ClusterArtifactStore reads', () => {
  it('reads committed bytes, waits for a proven barrier, and returns defensive copies', async () => {
    const { store, port } = makeStore();
    const content = bytesOf('durable bytes');
    const { manifest } = await store.put(content);
    port.waited.length = 0;
    port.barrier = { proven: true, index: 7 };
    const read = await store.get(manifest.digest);
    expect(port.waited).toEqual([7]);
    expect(Buffer.from(read!).toString('utf8')).toBe('durable bytes');
    read![0] = 0;
    expect(Buffer.from((await store.get(manifest.digest))!).toString('utf8')).toBe('durable bytes');
  });

  it('serves the local committed state when the barrier is unproven or absent', async () => {
    const { store, port } = makeStore();
    const { manifest } = await store.put(bytesOf('local'));
    port.waited.length = 0;
    port.barrier = { proven: false, reason: 'no-lease' };
    expect(await store.get(manifest.digest)).toBeDefined();
    expect(port.waited).toEqual([]);
    port.barrier = null;
    expect(await store.get('f'.repeat(64))).toBeUndefined();
    expect(port.waited).toEqual([]);
  });

  it('rechecks content against the digest before touching stored bytes', async () => {
    const { store } = makeStore();
    const content = bytesOf('verify me');
    const { manifest } = await store.put(content);
    expect(await store.verify(manifest.digest, bytesOf('verify mf'))).toEqual({
      valid: false,
      reason: 'E_DIGEST_MISMATCH',
    });
    expect(await store.verify(manifest.digest, content)).toEqual({ valid: true });
    const absent = computeDigest(bytesOf('absent'));
    expect(await store.verify(absent, bytesOf('absent'))).toEqual({ valid: false, reason: 'E_NO_SOURCE' });
  });

  it('reports the register state through the store', async () => {
    const { store } = makeStore();
    await store.put(bytesOf('one'));
    expect(store.state()).toEqual({ artifacts: 1, appliedIndex: 1, discarded: 0, waiting: 0 });
  });

  it('defaults the apply deadline to five seconds', () => {
    expect(DEFAULT_ARTIFACT_TIMEOUT_MS).toBe(5_000);
  });
});

describe('the port factories', () => {
  it('forwards every call to a RaftGroup', async () => {
    const port = raftGroupArtifactPort({
      proposeAt: async () => ({ index: 3, term: 2 }),
      waitForApplied: async () => undefined,
      isLeader: async () => true,
      getLeader: async () => 1,
      getRaftAdapter: () => ({ readBarrier: async () => ({ proven: false, reason: 'no-lease' }) }),
    } as unknown as RaftGroup);
    const proposal: ArtifactProposal = {
      msgId: 'm',
      command: ARTIFACT_ENTRY_TYPE,
      type: ARTIFACT_ENTRY_TYPE,
      data: '{}',
    };
    expect(await port.proposeAt(proposal)).toEqual({ index: 3, term: 2 });
    await port.waitForApplied(3);
    expect(await port.isLeader()).toBe(true);
    expect(await port.leaderId()).toBe(1);
    expect(await port.readBarrier!()).toEqual({ proven: false, reason: 'no-lease' });
  });

  it('forwards every call to a bare adapter and polls until applied', async () => {
    let applied = 0;
    const adapter = {
      propose: async () => ({ index: '4', term: '9' }),
      getAppliedIndex: async () => ((applied += 1) > 4 ? 4 : applied),
      isLeader: async () => true,
      getLeader: () => 1,
      readBarrier: async () => ({ proven: false, reason: 'no-lease' }),
    } as unknown as RaftAdapter;
    const port = raftAdapterArtifactPort(adapter);
    expect(await port.proposeAt({ msgId: 'm', command: 'x', type: 'x', data: '{}' })).toEqual({ index: 4, term: 9 });
    await port.waitForApplied(3);
    expect(await port.isLeader()).toBe(true);
    expect(await port.leaderId()).toBe(1);
    expect(await port.readBarrier!()).toEqual({ proven: false, reason: 'no-lease' });
  });

  it('resolves immediately when the replica has already applied the index', async () => {
    const adapter = {
      propose: async () => ({ index: '1', term: '1' }),
      getAppliedIndex: async () => 10,
      isLeader: async () => false,
      getLeader: () => 2,
      readBarrier: vi.fn(async () => ({ proven: true, index: 10 }) as ReadProof),
    } as unknown as RaftAdapter;
    const port = raftAdapterArtifactPort(adapter);
    await port.waitForApplied(5);
    expect(await port.isLeader()).toBe(false);
    expect(await port.leaderId()).toBe(2);
  });

  it('reports an apply deadline that expires before the replica reaches the index', async () => {
    const adapter = {
      propose: async () => ({ index: '1', term: '1' }),
      getAppliedIndex: async () => 0,
      isLeader: async () => true,
      getLeader: () => null,
      readBarrier: async () => ({ proven: false, reason: 'no-quorum' }),
    } as unknown as RaftAdapter;
    const port = raftAdapterArtifactPort(adapter, { appliedTimeoutMs: 0 });
    await expect(port.waitForApplied(5)).rejects.toThrow('stopped applying short of it');
  });
});
