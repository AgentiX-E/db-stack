/**
 * The replica decorator that puts an audit register in front of an engine.
 *
 * `IShardReplica` is the seam every engine in this package implements, so a decorator
 * keeps the audit layer engine-agnostic: the engine's apply path is untouched, its
 * snapshot format is untouched, and an audit entry never reaches it. The decorator
 * reports the higher watermark and frames the register in front of the inner snapshot
 * under its own magic (`DBAU`), so a node that installs a snapshot comes back holding
 * its trail and a snapshot written before this layer existed still restores.
 *
 * @module audit/AuditReplica
 */

import type { ApplyEntry, IShardReplica } from '../interfaces/IShardReplica';

import { AuditRegister } from './AuditRegister';

/** Framing magic. A snapshot that does not start with it predates this layer. */
const MAGIC = Buffer.from('DBAU', 'utf8');

/** Frame layout version. */
const VERSION = 1;

/** magic(4) + version(4) + auditsLength(4). */
const HEADER_SIZE = 12;

/** The two halves of a framed snapshot. */
export interface AuditSnapshot {
  /** The register, as `AuditRegister.encode` produced it. */
  readonly audits: string;
  /** The inner snapshot, byte for byte. */
  readonly inner: Buffer;
}

/** Put the register in front of an engine snapshot. */
export function frameAudits(audits: string, inner: Buffer): Buffer {
  const body = Buffer.from(audits);
  const header = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(header, 0);
  header.writeUInt32BE(VERSION, 4);
  header.writeUInt32BE(body.length, 8);
  return Buffer.concat([header, body, inner]);
}

/** Split a framed snapshot, or answer `null` for one that is not framed. */
export function unframeAudits(snapshot: Buffer): AuditSnapshot | null {
  if (snapshot.length < HEADER_SIZE || !snapshot.subarray(0, 4).equals(MAGIC)) return null;
  const version = snapshot.readUInt32BE(4);
  if (version !== VERSION) {
    throw new Error(`audit snapshot: unsupported frame version ${version}`);
  }
  const length = snapshot.readUInt32BE(8);
  if (HEADER_SIZE + length > snapshot.length) {
    throw new Error(
      `audit snapshot: header claims ${length} bytes of register state but only ${snapshot.length - HEADER_SIZE} remain`,
    );
  }
  return {
    audits: snapshot.subarray(HEADER_SIZE, HEADER_SIZE + length).toString('utf8'),
    inner: snapshot.subarray(HEADER_SIZE + length),
  };
}

/**
 * A replica that stores audit entries before the engine sees them.
 *
 * Composes with any `IShardReplica`; only apply, the watermark, snapshot, restore and size
 * are answered here, and every other member is delegated.
 */
export class AuditReplica implements IShardReplica {
  readonly #inner: IShardReplica;
  readonly #register: AuditRegister;
  #lastApplied = 0;

  constructor(inner: IShardReplica, register: AuditRegister) {
    this.#inner = inner;
    this.#register = register;
  }

  /** The register this replica feeds. The client half reads its state from it. */
  get register(): AuditRegister {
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
    return frameAudits(this.#register.encode(), await this.#inner.snapshot(boundaryIndex));
  }

  async restore(snapshot: Buffer): Promise<void> {
    const framed = unframeAudits(snapshot);
    if (framed === null) {
      await this.#inner.restore(snapshot);
      return;
    }
    this.#register.decode(framed.audits);
    await this.#inner.restore(framed.inner);
  }

  async dataSize(): Promise<number> {
    return (await this.#inner.dataSize()) + Buffer.byteLength(this.#register.encode());
  }
}

/** Wrap a replica and hand back the register the client half needs. */
export function withAudits(replica: IShardReplica): { replica: AuditReplica; register: AuditRegister } {
  const register = new AuditRegister();
  return { replica: new AuditReplica(replica, register), register };
}
