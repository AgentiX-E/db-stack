/**
 * IT-341 — a replicated artifact registry: the wire, the register, and the snapshot frame.
 *
 * The claim under test is that a manifest and the bytes behind it commit at one position of
 * the log, every replica computes the same `stored` answer from the same entry, and the
 * register survives a snapshot that outlives the log. Nothing here depends on a wall clock
 * or a network; the consensus layer is exercised separately in the e2e suite with three
 * real processes.
 */

import { describe, expect, it } from 'vitest';

import type { ApplyEntry, IShardReplica } from '../../interfaces/IShardReplica';
import {
  ARTIFACT_ENTRY_TYPE,
  ARTIFACT_MARKER,
  ARTIFACT_VERSION,
  ArtifactRegister,
  ArtifactReplica,
  ArtifactTimeoutError,
  artifactPayload,
  computeDigest,
  decodeArtifact,
  encodeArtifact,
  frameArtifacts,
  unframeArtifacts,
  withArtifacts,
} from '../../index';

const enc = new TextEncoder();

function bytesOf(text: string): Uint8Array {
  return enc.encode(text);
}

function commandFor(content: Uint8Array, id: string, overrides: Partial<{ digest: string; sizeBytes: number }> = {}) {
  return {
    id,
    op: 'put' as const,
    digest: overrides.digest ?? computeDigest(content),
    sizeBytes: overrides.sizeBytes ?? content.byteLength,
    content: Buffer.from(content).toString('base64'),
  };
}

function proposed(command: ReturnType<typeof commandFor>): string {
  return JSON.stringify({
    msgId: command.id,
    command: ARTIFACT_ENTRY_TYPE,
    type: ARTIFACT_ENTRY_TYPE,
    data: encodeArtifact(command),
  });
}

describe('the artifact command wire form', () => {
  it('leaves an engine command to the engine', () => {
    expect(decodeArtifact(JSON.stringify({ sql: 'select 1' }))).toBe('marker');
    expect(decodeArtifact('not json at all')).toBe('marker');
    expect(decodeArtifact('[]')).toBe('marker');
    expect(decodeArtifact('"a string"')).toBe('marker');
    expect(decodeArtifact('null')).toBe('marker');
  });

  it('names an envelope from another version rather than guessing at it', () => {
    const future = JSON.stringify({
      [ARTIFACT_MARKER]: 99,
      id: 'a',
      op: 'put',
      digest: 'd',
      sizeBytes: 0,
      content: '',
    });
    expect(decodeArtifact(future)).toBe('version');
  });

  it('refuses every shape it cannot read as a command', () => {
    const base = {
      [ARTIFACT_MARKER]: ARTIFACT_VERSION,
      id: 'a',
      op: 'put',
      digest: 'd',
      sizeBytes: 0,
      content: '',
    };
    expect(decodeArtifact(JSON.stringify({ ...base, id: 7 }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...base, op: 'delete' }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...base, digest: null }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...base, sizeBytes: -1 }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...base, sizeBytes: 1.5 }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...base, sizeBytes: '0' }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...base, content: 0 }))).toBe('shape');
  });

  it('refuses base64 that is not canonical, because two spellings would be two inputs', () => {
    const marker = { [ARTIFACT_MARKER]: ARTIFACT_VERSION, id: 'a', op: 'put', digest: 'd', sizeBytes: 0 };
    expect(decodeArtifact(JSON.stringify({ ...marker, content: 'A' }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...marker, content: '!!!!' }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...marker, content: 'AAA' }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...marker, content: 'A A=' }))).toBe('shape');
    expect(decodeArtifact(JSON.stringify({ ...marker, content: '====' }))).toBe('shape');
  });

  it('round-trips a command, including an empty artifact', () => {
    const empty = commandFor(new Uint8Array(), 'empty');
    expect(decodeArtifact(encodeArtifact(empty))).toEqual(empty);
    const content = bytesOf('kernel bytes');
    const command = commandFor(content, 'kernel');
    expect(decodeArtifact(encodeArtifact(command))).toEqual(command);
  });

  it('reads the envelope out of a proposed entry and ignores anything else', () => {
    const inner = encodeArtifact(commandFor(bytesOf('x'), 'a'));
    expect(artifactPayload(JSON.stringify({ command: ARTIFACT_ENTRY_TYPE, data: inner }))).toBe(inner);
    expect(artifactPayload(JSON.stringify({ type: ARTIFACT_ENTRY_TYPE, data: inner }))).toBe(inner);
    expect(artifactPayload(JSON.stringify({ command: 'kv', data: inner }))).toBeNull();
    expect(artifactPayload(JSON.stringify({ command: ARTIFACT_ENTRY_TYPE, data: 5 }))).toBeNull();
    expect(artifactPayload('[]')).toBeNull();
    expect(artifactPayload('null')).toBeNull();
    expect(artifactPayload('not json')).toBeNull();
  });
});

function entry(
  content: Uint8Array,
  id: string,
  index: number,
  overrides?: Partial<{ digest: string; sizeBytes: number }>,
) {
  return { index, data: encodeArtifact(commandFor(content, id, overrides)) };
}

describe('the artifact register', () => {
  it('lets an engine command through and consumes an artifact entry', () => {
    const register = new ArtifactRegister();
    expect(register.absorb({ index: 1, data: JSON.stringify({ sql: 'select 1' }) })).toBe(false);
    const content = bytesOf('one');
    expect(register.absorb(entry(content, 'a', 2))).toBe(true);
    expect(register.state()).toEqual({ artifacts: 1, appliedIndex: 2, discarded: 0, waiting: 0 });
    expect(Buffer.from(register.bytes(computeDigest(content))!).toString('utf8')).toBe('one');
  });

  it('accepts the Buffer form the apply path may hand it', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('buffered');
    const data = Buffer.from(encodeArtifact(commandFor(content, 'a')), 'utf8');
    expect(register.absorb({ index: 1, data })).toBe(true);
    expect(register.bytes(computeDigest(content))).toBeDefined();
  });

  it('reports stored once per digest and never twice', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('same bytes');
    const digest = computeDigest(content);
    const first = register.expect('w1', 1_000);
    register.absorb(entry(content, 'w1', 1));
    return first.answer.then(async (answer) => {
      expect(answer).toEqual({ ok: true, manifest: { digest, sizeBytes: content.byteLength }, stored: true });
      const second = register.expect('w2', 1_000);
      register.absorb(entry(content, 'w2', 2));
      expect(await second.answer).toEqual({
        ok: true,
        manifest: { digest, sizeBytes: content.byteLength },
        stored: false,
      });
      expect(register.list()).toEqual([{ digest, sizeBytes: content.byteLength }]);
    });
  });

  it('answers a waiter even when the entry arrives before the answer is awaited', async () => {
    const register = new ArtifactRegister();
    const content = bytesOf('early');
    const pending = register.expect('w', 1_000);
    expect(register.state().waiting).toBe(1);
    register.absorb(entry(content, 'w', 1));
    expect(register.state().waiting).toBe(0);
    expect((await pending.answer).ok).toBe(true);
  });

  it('times out a write nothing answered, and removes its waiter', async () => {
    const register = new ArtifactRegister();
    const pending = register.expect('lost', 5);
    expect(register.state().waiting).toBe(1);
    await expect(pending.answer).rejects.toBeInstanceOf(ArtifactTimeoutError);
    await expect(pending.answer).rejects.toMatchObject({ code: 'E_ARTIFACT_TIMEOUT', writeId: 'lost', timeoutMs: 5 });
    expect(register.state().waiting).toBe(0);
  });

  it('lets a caller stop waiting without settling its promise', () => {
    const register = new ArtifactRegister();
    const pending = register.expect('cancelled', 1_000);
    pending.abandon();
    expect(register.state().waiting).toBe(0);
    // A second abandon is a no-op rather than an underflow.
    pending.abandon();
    expect(register.state().waiting).toBe(0);
    expect(register.absorb(entry(bytesOf('late'), 'cancelled', 1))).toBe(true);
  });

  it('forgets a waiter that has already been answered', async () => {
    const register = new ArtifactRegister();
    const content = bytesOf('answered');
    const pending = register.expect('w', 1_000);
    register.absorb(entry(content, 'w', 1));
    pending.abandon();
    expect((await pending.answer).ok).toBe(true);
    expect(register.state().waiting).toBe(0);
  });

  it('consumes a damaged or future envelope without letting it reach the engine', () => {
    const register = new ArtifactRegister();
    const future = JSON.stringify({ [ARTIFACT_MARKER]: 99, id: 'a' });
    const broken = JSON.stringify({ [ARTIFACT_MARKER]: ARTIFACT_VERSION, id: 'a' });
    expect(register.absorb({ index: 1, data: future })).toBe(true);
    expect(register.absorb({ index: 2, data: broken })).toBe(true);
    expect(register.state()).toMatchObject({ artifacts: 0, discarded: 2, appliedIndex: 2 });
  });

  it('does not count a replayed index twice', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('replayed');
    expect(register.absorb(entry(content, 'w', 4))).toBe(true);
    const discardedBefore = register.state().discarded;
    const damaged = JSON.stringify({ [ARTIFACT_MARKER]: 99 });
    expect(register.absorb({ index: 4, data: damaged })).toBe(true);
    expect(register.state()).toMatchObject({ artifacts: 1, appliedIndex: 4, discarded: discardedBefore });
    expect(register.absorb({ index: 0, data: JSON.stringify({ plain: true }) })).toBe(false);
  });

  it('reads a proposed wrapper and passes an engine entry through', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('wrapped');
    expect(register.absorbProposed(JSON.stringify({ command: 'kv', data: 'x' }), 1)).toBe(false);
    expect(register.absorbProposed(proposed(commandFor(content, 'w')), 2)).toBe(true);
    expect(register.bytes(computeDigest(content))).toBeDefined();
  });

  it('refuses a command whose declared size does not match its bytes', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('size matters');
    const pending = register.expect('bad-size', 1_000);
    register.absorb(entry(content, 'bad-size', 1, { sizeBytes: content.byteLength + 1 }));
    return pending.answer.then((answer) => {
      expect(answer).toEqual({ ok: false, code: 'E_ARTIFACT_MALFORMED' });
      expect(register.state().artifacts).toBe(0);
    });
  });

  it('refuses a command whose bytes do not match the digest it claims', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('real bytes');
    const pending = register.expect('bad-digest', 1_000);
    register.absorb(entry(content, 'bad-digest', 1, { digest: '0'.repeat(64) }));
    return pending.answer.then((answer) => {
      expect(answer).toEqual({ ok: false, code: 'E_DIGEST_MISMATCH' });
      expect(register.state().artifacts).toBe(0);
    });
  });

  it('applies a malformed command quietly when no member is waiting for it', () => {
    const register = new ArtifactRegister();
    expect(register.absorb(entry(bytesOf('x'), 'nobody', 1, { sizeBytes: 999 }))).toBe(true);
    expect(register.state()).toMatchObject({ artifacts: 0, appliedIndex: 1 });
  });

  it('hands out copies of stored bytes and manifests', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('immutable');
    const digest = computeDigest(content);
    register.absorb(entry(content, 'w', 1));
    const read = register.bytes(digest)!;
    read[0] = 0;
    expect(Buffer.from(register.bytes(digest)!).toString('utf8')).toBe('immutable');
    const manifest = register.manifest(digest)!;
    manifest.sizeBytes = 0;
    expect(register.manifest(digest)).toEqual({ digest, sizeBytes: content.byteLength });
    expect(register.manifest('f'.repeat(64))).toBeUndefined();
    expect(register.bytes('f'.repeat(64))).toBeUndefined();
  });

  it('lists manifests in digest order, as fresh objects', () => {
    const register = new ArtifactRegister();
    const one = bytesOf('one');
    const two = bytesOf('two');
    register.absorb(entry(two, 'b', 1));
    register.absorb(entry(one, 'a', 2));
    const listed = register.list();
    const digests = listed.map((manifest) => manifest.digest);
    expect(digests).toEqual([...digests].sort());
    listed[0]!.sizeBytes = 0;
    expect(register.list()[0]!.sizeBytes).toBeGreaterThan(0);
  });

  it('verifies content against the stored bytes and says which half failed', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('verified');
    const digest = computeDigest(content);
    expect(register.verify(digest, content)).toEqual({ valid: false, reason: 'E_NO_SOURCE' });
    register.absorb(entry(content, 'w', 1));
    expect(register.verify(digest, content)).toEqual({ valid: true });
    const tampered = bytesOf('verifiet');
    expect(register.verify(digest, tampered)).toEqual({ valid: false, reason: 'E_DIGEST_MISMATCH' });
  });

  it('round-trips a snapshot, sorted and defensive', () => {
    const register = new ArtifactRegister();
    const one = bytesOf('one');
    const two = bytesOf('two');
    register.absorb(entry(two, 'b', 1));
    register.absorb(entry(one, 'a', 2));
    const encoded = register.encode();
    const restored = new ArtifactRegister();
    restored.decode(encoded);
    expect(restored.encode()).toBe(encoded);
    expect(restored.list()).toEqual(register.list());
    expect(Buffer.from(restored.bytes(computeDigest(one))!).toString('utf8')).toBe('one');
    // Decoding replaces state rather than merging into it.
    restored.decode(new ArtifactRegister().encode());
    expect(restored.list()).toEqual([]);
  });

  it('refuses a snapshot that does not describe artifacts it can verify', () => {
    const register = new ArtifactRegister();
    const content = bytesOf('snap');
    const digest = computeDigest(content);
    const content64 = Buffer.from(content).toString('base64');
    expect(() => register.decode('null')).toThrow('not an object');
    expect(() => register.decode('[]')).toThrow('unsupported version');
    expect(() => register.decode(JSON.stringify({ version: 2, artifacts: [] }))).toThrow('unsupported version 2');
    expect(() => register.decode(JSON.stringify({ version: 1, artifacts: {} }))).toThrow('not an array');
    expect(() => register.decode(JSON.stringify({ version: 1, artifacts: [null] }))).toThrow('not an object');
    expect(() => register.decode(JSON.stringify({ version: 1, artifacts: [{ digest }] }))).toThrow('missing fields');
    expect(() =>
      register.decode(JSON.stringify({ version: 1, artifacts: [{ digest, sizeBytes: 1, content: content64 }] })),
    ).toThrow('does not match its bytes');
    expect(() =>
      register.decode(
        JSON.stringify({
          version: 1,
          artifacts: [{ digest: '0'.repeat(64), sizeBytes: content.byteLength, content: content64 }],
        }),
      ),
    ).toThrow('does not match its bytes');
  });
});

class InnerReplica implements IShardReplica {
  applied: ApplyEntry[] = [];
  restored: Buffer | null = null;
  innerApplied = 0;
  data = 10;

  async apply(entry: ApplyEntry): Promise<void> {
    this.applied.push(entry);
    if (entry.index > this.innerApplied) this.innerApplied = entry.index;
  }
  async getAppliedIndex(): Promise<number> {
    return this.innerApplied;
  }
  lastAppliedIndex(): number {
    return this.innerApplied;
  }
  shardId(): number {
    return 3;
  }
  async snapshot(boundaryIndex?: number): Promise<Buffer> {
    return Buffer.from(`engine:${boundaryIndex ?? this.innerApplied}`);
  }
  async restore(snapshot: Buffer): Promise<void> {
    this.restored = snapshot;
  }
  async dataSize(): Promise<number> {
    return this.data;
  }
}

describe('the artifact replica decorator', () => {
  it('consumes artifact entries, passes engine entries through, and reports the higher watermark', async () => {
    const inner = new InnerReplica();
    const { replica, register } = withArtifacts(inner);
    expect(replica.register).toBe(register);
    const content = bytesOf('replica bytes');
    await replica.apply({ index: 5, term: 1, command: 'engine', data: encodeArtifact(commandFor(content, 'w')) });
    expect(inner.applied).toHaveLength(0);
    expect(register.bytes(computeDigest(content))).toBeDefined();
    await replica.apply({ index: 3, term: 1, command: 'kv', data: 'engine row' });
    expect(inner.applied).toHaveLength(1);
    expect(replica.lastAppliedIndex()).toBe(5);
    expect(await replica.getAppliedIndex()).toBe(5);
    await replica.apply({ index: 6, term: 1, command: 'kv', data: 'newer engine row' });
    expect(replica.lastAppliedIndex()).toBe(6);
    expect(await replica.getAppliedIndex()).toBe(6);
    // An inner watermark beyond the decorator's own is the one reported.
    inner.innerApplied = 9;
    expect(replica.lastAppliedIndex()).toBe(9);
    expect(await replica.getAppliedIndex()).toBe(9);
    // A lower index after a higher one does not move the watermark back.
    await replica.apply({ index: 2, term: 1, command: 'kv', data: 'older' });
    expect(replica.lastAppliedIndex()).toBe(9);
    // Neither does a replayed artifact entry below the watermark.
    await replica.apply({ index: 1, term: 1, command: 'c', data: encodeArtifact(commandFor(bytesOf('old'), 'w')) });
    expect(replica.lastAppliedIndex()).toBe(9);
  });

  it('frames the register in front of the inner snapshot and restores it', async () => {
    const inner = new InnerReplica();
    const replica = new ArtifactReplica(inner, new ArtifactRegister());
    const content = bytesOf('snapshotted');
    await replica.apply({ index: 1, term: 1, command: 'c', data: encodeArtifact(commandFor(content, 'w')) });
    expect(replica.shardId()).toBe(3);
    const frame = await replica.snapshot(4);
    const unframed = unframeArtifacts(frame)!;
    expect(unframed.inner.toString('utf8')).toBe('engine:4');
    const freshInner = new InnerReplica();
    const fresh = new ArtifactReplica(freshInner, new ArtifactRegister());
    await fresh.restore(frame);
    expect(freshInner.restored?.toString('utf8')).toBe('engine:4');
    expect(fresh.register.bytes(computeDigest(content))).toBeDefined();
    expect(await fresh.dataSize()).toBe(10 + Buffer.byteLength(fresh.register.encode()));
  });

  it('passes an unframed snapshot straight to the engine', async () => {
    const inner = new InnerReplica();
    const replica = new ArtifactReplica(inner, new ArtifactRegister());
    await replica.restore(Buffer.from('legacy engine snapshot'));
    expect(inner.restored?.toString('utf8')).toBe('legacy engine snapshot');
  });

  it('rejects a frame from another version or one that claims more bytes than exist', () => {
    expect(unframeArtifacts(Buffer.from('short'))).toBeNull();
    expect(unframeArtifacts(Buffer.from('XXXX000000000000', 'utf8'))).toBeNull();
    const header = Buffer.alloc(12);
    Buffer.from('DBAR', 'utf8').copy(header, 0);
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(0, 8);
    expect(() => unframeArtifacts(header)).toThrow('unsupported frame version 2');
    header.writeUInt32BE(1, 4);
    header.writeUInt32BE(50, 8);
    expect(() => unframeArtifacts(Buffer.concat([header, Buffer.from('{}')]))).toThrow('only 2 remain');
    expect(frameArtifacts('{}', Buffer.from('e')).subarray(0, 4).toString('utf8')).toBe('DBAR');
  });
});
