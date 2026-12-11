/**
 * The replica decorator that puts a decision register in front of an engine.
 *
 * `IShardReplica` is the seam every engine in this package already implements, so a
 * decorator here is what keeps the decision layer engine-agnostic: the engine's apply
 * path is untouched, its snapshot format is untouched, and a decision never reaches it.
 *
 * Two things a decorator can get wrong, and both are asserted by the suite:
 *
 *   - **The watermark.** A decision entry consumes a log index that the engine never
 *     sees, so a replica that reported the engine's watermark would leave `waitForApplied`
 *     polling for an index that has already been applied — a write that committed and
 *     whose caller is told nothing. The decorator therefore reports the higher of the two.
 *   - **The snapshot.** The register is a function of the log, and Raft is allowed to
 *     discard the log. A register that did not travel with the engine's snapshot would
 *     come back empty after a restore, and the next first decision on a key would take a
 *     budget that was already spent. The register is framed in front of the engine's
 *     bytes, under a magic of its own, so a snapshot written before this layer existed is
 *     still readable by it.
 *
 * @module consensus/decisions/DecisionReplica
 */

import type { ApplyEntry, IShardReplica } from '../../interfaces/IShardReplica';

import { DecisionRegister } from './DecisionRegister';

/** Framing magic. A snapshot that does not start with it predates this layer. */
const MAGIC = Buffer.from('DBDQ', 'utf8');

/** Frame layout version. */
const VERSION = 1;

/** magic(4) + version(4) + decisionsLength(4). */
const HEADER_SIZE = 12;

/** The two halves of a framed snapshot. */
export interface DecisionSnapshot {
  /** The register, as `DecisionRegister.encode` produced it. */
  readonly decisions: string;
  /** The engine's own snapshot, byte for byte. */
  readonly engine: Buffer;
}

/**
 * Put the register in front of an engine snapshot.
 *
 * Deliberately not checksummed: the engine's frame already carries a CRC over its
 * payload, and the register is a short JSON document whose only realistic corruption is
 * truncation — which fails to parse, and is refused by `restore` rather than restored as
 * an empty register.
 */
export function frameDecisions(decisions: string, engine: Buffer): Buffer {
  const body = Buffer.from(decisions, 'utf8');
  const header = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(header, 0);
  header.writeUInt32BE(VERSION, 4);
  header.writeUInt32BE(body.length, 8);
  return Buffer.concat([header, body, engine]);
}

/**
 * Split a framed snapshot, or answer `null` for one that is not framed.
 *
 * `null` is not an error. A node upgraded in place restores the snapshot its previous
 * build wrote; refusing it would require the operator to discard state to adopt a
 * feature, which is the kind of cost that keeps a feature unused.
 */
export function unframeDecisions(snapshot: Buffer): DecisionSnapshot | null {
  if (snapshot.length < HEADER_SIZE || !snapshot.subarray(0, 4).equals(MAGIC)) return null;
  const version = snapshot.readUInt32BE(4);
  if (version !== VERSION) {
    throw new Error(`decision snapshot: unsupported frame version ${version}`);
  }
  const length = snapshot.readUInt32BE(8);
  if (HEADER_SIZE + length > snapshot.length) {
    throw new Error(
      `decision snapshot: header claims ${length} bytes of register state but only ${snapshot.length - HEADER_SIZE} remain`,
    );
  }
  return {
    decisions: snapshot.subarray(HEADER_SIZE, HEADER_SIZE + length).toString('utf8'),
    engine: snapshot.subarray(HEADER_SIZE + length),
  };
}

/**
 * A replica that orders decisions before the engine sees them.
 *
 * Composes with any `IShardReplica`: `EngineBackedReplica` for an engine behind the SPI,
 * or a host's own implementation. The engine's index, snapshot and size are all delegated;
 * only apply and the watermark are answered here.
 */
export class DecisionReplica implements IShardReplica {
  readonly #inner: IShardReplica;
  readonly #register: DecisionRegister;
  #lastApplied = 0;

  constructor(inner: IShardReplica, register: DecisionRegister) {
    this.#inner = inner;
    this.#register = register;
  }

  /** The register this replica feeds. The client half reads outcomes from it. */
  get register(): DecisionRegister {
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
    return frameDecisions(this.#register.encode(), await this.#inner.snapshot(boundaryIndex));
  }

  async restore(snapshot: Buffer): Promise<void> {
    const framed = unframeDecisions(snapshot);
    if (framed === null) {
      await this.#inner.restore(snapshot);
      return;
    }
    this.#register.decode(framed.decisions);
    await this.#inner.restore(framed.engine);
  }

  async dataSize(): Promise<number> {
    return (await this.#inner.dataSize()) + Buffer.byteLength(this.#register.encode(), 'utf8');
  }
}

/**
 * Wrap a replica and hand back the register the client half needs.
 *
 * The order is fixed by the constructor of the group above: the replica is built before
 * the group, the group is built before the log, and the log reads the register the replica
 * writes. Returning both from one call is what keeps a deployment from wiring a register
 * into a log that no replica ever feeds — a mistake that produces a log which accepts
 * decisions and never answers them.
 */
export function withDecisions(replica: IShardReplica): { replica: DecisionReplica; register: DecisionRegister } {
  const register = new DecisionRegister();
  return { replica: new DecisionReplica(replica, register), register };
}
