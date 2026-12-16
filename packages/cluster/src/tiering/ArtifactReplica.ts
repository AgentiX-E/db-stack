/**
 * The replica decorator that puts an artifact register in front of an engine.
 *
 * `IShardReplica` is the seam every engine in this package already implements, so a
 * decorator here keeps the artifact layer engine-agnostic: the engine's apply path is
 * untouched, its snapshot format is untouched, and an artifact entry never reaches it.
 *
 * The watermark and the snapshot are the two things a decorator can get wrong, and both
 * are asserted by the suite: an artifact entry consumes a log index the engine never sees,
 * so the decorator reports the higher of the two watermarks; and the register travels in
 * front of the engine's bytes under a magic of its own, so a node that installs a snapshot
 * comes back holding its artifacts and a snapshot written before this layer existed still
 * restores.
 *
 * @module tiering/ArtifactReplica
 */

import type { ApplyEntry, IShardReplica } from '../interfaces/IShardReplica';

import { ArtifactRegister } from './ArtifactRegister';

/** Framing magic. A snapshot that does not start with it predates this layer. */
const MAGIC = Buffer.from('DBAR', 'utf8');

/** Frame layout version. */
const VERSION = 1;

/** magic(4) + version(4) + artifactsLength(4). */
const HEADER_SIZE = 12;

/** The two halves of a framed snapshot. */
export interface ArtifactSnapshot {
  /** The register, as `ArtifactRegister.encode` produced it. */
  readonly artifacts: string;
  /** The inner snapshot, byte for byte. */
  readonly inner: Buffer;
}

/** Put the register in front of an engine snapshot. */
export function frameArtifacts(artifacts: string, inner: Buffer): Buffer {
  const body = Buffer.from(artifacts);
  const header = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(header, 0);
  header.writeUInt32BE(VERSION, 4);
  header.writeUInt32BE(body.length, 8);
  return Buffer.concat([header, body, inner]);
}

/** Split a framed snapshot, or answer `null` for one that is not framed. */
export function unframeArtifacts(snapshot: Buffer): ArtifactSnapshot | null {
  if (snapshot.length < HEADER_SIZE || !snapshot.subarray(0, 4).equals(MAGIC)) return null;
  const version = snapshot.readUInt32BE(4);
  if (version !== VERSION) {
    throw new Error(`artifact snapshot: unsupported frame version ${version}`);
  }
  const length = snapshot.readUInt32BE(8);
  if (HEADER_SIZE + length > snapshot.length) {
    throw new Error(
      `artifact snapshot: header claims ${length} bytes of register state but only ${snapshot.length - HEADER_SIZE} remain`,
    );
  }
  return {
    artifacts: snapshot.subarray(HEADER_SIZE, HEADER_SIZE + length).toString('utf8'),
    inner: snapshot.subarray(HEADER_SIZE + length),
  };
}

/**
 * A replica that stores artifacts before the engine sees them.
 *
 * Composes with any `IShardReplica`; only apply, the watermark, snapshot, restore and size
 * are answered here, and every other member is delegated.
 */
export class ArtifactReplica implements IShardReplica {
  readonly #inner: IShardReplica;
  readonly #register: ArtifactRegister;
  #lastApplied = 0;

  constructor(inner: IShardReplica, register: ArtifactRegister) {
    this.#inner = inner;
    this.#register = register;
  }

  /** The register this replica feeds. The client half reads its state from it. */
  get register(): ArtifactRegister {
    return this.#register;
  }

  async apply(entry: ApplyEntry): Promise<void> {
    if (this.#register.absorb(entry)) {
      // Consumed: the engine is not told, and the index still counts as applied here.
      if (entry.index > this.#lastApplied) this.#lastApplied = entry.index;
      return;
    }
    await this.#inner.apply(entry);
    if (entry.index > this.#lastApplied) this.#lastApplied = entry.index;
  }

  async getAppliedIndex(): Promise<number> {
    return Math.max(await this.#inner.getAppliedIndex(), this.#lastApplied);
  }

  lastAppliedIndex(): number {
    return Math.max(this.#inner.lastAppliedIndex(), this.#lastApplied);
  }

  shardId(): number {
    return this.#inner.shardId();
  }

  async snapshot(boundaryIndex?: number): Promise<Buffer> {
    return frameArtifacts(this.#register.encode(), await this.#inner.snapshot(boundaryIndex));
  }

  async restore(snapshot: Buffer): Promise<void> {
    const framed = unframeArtifacts(snapshot);
    if (framed === null) {
      await this.#inner.restore(snapshot);
      return;
    }
    this.#register.decode(framed.artifacts);
    await this.#inner.restore(framed.inner);
  }

  async dataSize(): Promise<number> {
    return (await this.#inner.dataSize()) + Buffer.byteLength(this.#register.encode());
  }
}

/** Wrap a replica and hand back the register the client half needs. */
export function withArtifacts(replica: IShardReplica): { replica: ArtifactReplica; register: ArtifactRegister } {
  const register = new ArtifactRegister();
  return { replica: new ArtifactReplica(replica, register), register };
}
