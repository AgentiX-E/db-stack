/**
 * The Raft adapter for the frame protocol.
 *
 * This is the seam the access layer was missing: {@link FrameHost} decodes
 * frames and knows nothing about consensus, {@link FrameCommandPort} declares
 * what a state owner must answer, and this class is the one place that satisfies
 * that declaration from a real `RaftGroup`. Putting the binding here — rather
 * than in each host's bootstrap — is what makes "a face in front of a group"
 * a supported configuration instead of a paragraph in a README.
 *
 * Two boundaries are held deliberately:
 *
 *   **Nothing engine-specific appears here.** A write is whatever the injected
 *   {@link FrameReplicaCodec} encodes; a read is whatever it evaluates. The port
 *   never learns that a command is SQL, a `put`, or a protobuf. That is the same
 *   division the storage SPI already uses, applied one layer up.
 *
 *   **Nothing consensus-specific escapes.** The port answers `role` and `health`
 *   in terms a router understands — term, leader, commit index, applied index —
 *   and never exposes the adapter. A face that could reach into Raft would grow a
 *   dependency on it, which is the thing the separate process exists to prevent.
 *
 * Failures are translated, not wrapped. A follower refuses a write with
 * `E_NOT_LEADER` *and the leader's endpoint*, because a caller that cannot be
 * told where to go next turns a one-hop redirect into a timeout. A commit that
 * fails while the node cannot hear a majority is `E_QUORUM_UNAVAILABLE`;
 * everything else is `E_COMMAND_FAILED` carrying the original message. None of
 * these is decided by matching text: the quorum answer comes from the adapter's
 * own accounting, which is the only party that knows.
 */

import { EdgeError, isEdgeError } from './errors';
import type { FrameCommandPort, FrameCommandRequest } from './host';
import type { FollowerReadRequest, FollowerReadVerdict } from '../multiraft/FollowerReadBarrier';
import { formatGroupPosition, GroupPosition, parseGroupPosition } from '../multiraft/GroupPosition';

/**
 * One write as a codec produces it: the entry the state machine will apply, minus
 * the position only Raft can assign.
 *
 * Declared here rather than imported from the consensus layer on purpose. A host
 * that talks to this port should not have to name a consensus type to describe a
 * write, and the two shapes are structurally compatible: `RaftGroup` accepts a
 * `FrameWrite` because the fields it adds are optional.
 */
export interface FrameWrite {
  /** The operation name the replica dispatches on. Owned by the engine. */
  readonly command: string;
  /** Opaque payload bytes, produced by the engine's own encoder. */
  readonly data: Buffer | string;
  /** Idempotency key; required for every batch sub-entry. */
  readonly msgId?: string;
  /** Operation discriminator carried through to the engine's apply context. */
  readonly type?: string;
}

/** Where a committed entry landed. */
export interface FramePosition {
  readonly index: number;
  readonly term: number;
}

/**
 * How a caller's bytes become this engine's commands.
 *
 * The three methods are the entire engine-specific surface of the port. An engine
 * that speaks SQL encodes a statement; one that speaks opcodes encodes a buffer.
 * The port neither knows nor records which.
 */
export interface FrameReplicaCodec {
  /** One write frame → one entry for Raft to replicate. */
  write(request: FrameCommandRequest): FrameWrite;
  /** One batch frame → the entries it carries, committed as a single Raft entry. */
  batch(request: FrameCommandRequest): FrameWrite[];
  /** A read against already-applied state. */
  read(request: FrameCommandRequest): Promise<unknown>;
}

/**
 * The subset of a group this port needs.
 *
 * Structural on purpose: `RaftGroup` satisfies it, and so does a wrapper or a
 * second consensus implementation. The port is written against the capability,
 * not against a class it would then have to be able to construct.
 */
export interface FrameRaftGroup {
  readonly shardId: number;
  /**
   * Commit one entry and report where it landed. Resolves at commit, not at local
   * apply — the port waits for the apply itself, so a host that only exposes the
   * commit position can still answer a write correctly.
   */
  proposeAt(entry: FrameWrite): Promise<FramePosition>;
  /** Commit several writes as one entry. */
  proposeBatchAt(entries: FrameWrite[]): Promise<FramePosition>;
  isLeader(): Promise<boolean>;
  getTerm(): Promise<number>;
  getLeader(): Promise<number | null>;
  getProgress(): Promise<Record<string, number>>;
  /** Optional: absent on implementations that do not account for quorum health. */
  getQuorumHealth?(): FrameQuorumHealth | null;
}

/** Whether this node can still hear a majority, as the consensus layer accounts it. */
export interface FrameQuorumHealth {
  readonly size: number;
  readonly majority: number;
  readonly windowMs: number;
  readonly hasQuorum: boolean;
  readonly unheardPeers: number[];
}

/**
 * The applied-state side of a replica: everything the port needs that is not a
 * write. Split from {@link FrameRaftGroup} because a replica knows its state and
 * a group knows its log; conflating them would make the port ask the log for
 * bytes it does not hold.
 */
export interface FrameReplicaSurface {
  lastAppliedIndex(): number;
  snapshot(boundaryIndex?: number): Promise<Buffer>;
  restore(snapshot: Buffer): Promise<void>;
  dataSize(): Promise<number>;
  /**
   * Validate a snapshot without installing it. Optional, because a replica that
   * can only answer this by restoring is a replica an integrity probe would
   * damage — and the port refuses to probe one (`E_CAPABILITY_GAP`) rather than
   * trade a healthy node for an answer.
   */
  verifySnapshot?(snapshot: Buffer): void | Promise<void>;
}

/** A read-safety judge. `FollowerReadBarrier` is the one this project ships. */
export interface ReadSafetyBarrier {
  decide(request: FollowerReadRequest): Promise<FollowerReadVerdict>;
}

/** Construction options for {@link RaftGroupCommandPort}. */
export interface RaftGroupCommandPortOptions {
  readonly group: FrameRaftGroup;
  readonly replica: FrameReplicaSurface;
  readonly codec: FrameReplicaCodec;
  /**
   * Maps a leader id to the port a client should dial. Without it a refusal still
   * names the leader, which is the half of the hint a topology-aware router needs.
   */
  readonly leaderPort?: (nodeId: string) => number | undefined;
  /**
   * The read-safety judge. Omitted means the host has not installed one, and
   * `verdict` refuses with `E_CAPABILITY_GAP` rather than inventing an answer.
   */
  readonly barrier?: ReadSafetyBarrier;
  /** Overridable for tests; the process id is the honest default. */
  readonly pid?: number;
  /**
   * How long a write waits for its own entry to be applied locally before the
   * reply reports a timeout. `0` disables the wait, for a host that deliberately
   * answers at commit time.
   */
  readonly applyWaitMs?: number;
}

/** What `health` answers. Stable field names: a face renders these verbatim. */
export interface FrameHealthReport {
  readonly ok: true;
  readonly pid: number;
  readonly shardId: number;
  readonly isLeader: boolean;
  readonly term: number;
  readonly leaderId: string | null;
  readonly commitIndex: number;
  readonly appliedIndex: number;
  readonly lastLog: number;
  readonly dataSize: number;
  readonly quorum: FrameQuorumHealth | null;
}

/** What `role` answers. */
export interface FrameRoleReport {
  readonly isLeader: boolean;
  readonly term: number;
  readonly leaderId: string | null;
  readonly commitIndex: number;
  readonly appliedIndex: number;
  readonly lastLog: number;
}

/** What `snapshot` answers. */
export interface FrameSnapshotReport {
  /** Base64: the frame body is JSON, and a Buffer does not survive it intact. */
  readonly bytes: string;
  readonly index: number;
}

/** What `snapshotIntegrity` answers. */
export interface FrameSnapshotIntegrityReport {
  readonly rejected: boolean;
  readonly detail: string;
}

/** One tick in any healthy configuration; the margin is for a loaded node. */
const DEFAULT_APPLY_WAIT_MS = 5_000;

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new EdgeError('E_PROTOCOL', `"${field}" must be a non-empty string`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EdgeError('E_PROTOCOL', `"${field}" must be a finite number when present`);
  }
  return value;
}

/**
 * Answer the frame protocol from a running Raft group.
 *
 * One instance per group. It holds no state of its own beyond its dependencies —
 * the position it reports is always the one the group just returned, never a
 * cached counter, so two faces in front of the same group cannot disagree.
 */
export class RaftGroupCommandPort implements FrameCommandPort {
  private readonly group: FrameRaftGroup;
  private readonly replica: FrameReplicaSurface;
  private readonly codec: FrameReplicaCodec;
  private readonly leaderPortOf: (nodeId: string) => number | undefined;
  private readonly barrier: ReadSafetyBarrier | null;
  private readonly pid: number;
  private readonly applyWaitMs: number;

  constructor(options: RaftGroupCommandPortOptions) {
    this.group = options.group;
    this.replica = options.replica;
    this.codec = options.codec;
    this.leaderPortOf = options.leaderPort ?? (() => undefined);
    this.barrier = options.barrier ?? null;
    this.pid = options.pid ?? process.pid;
    this.applyWaitMs = options.applyWaitMs ?? DEFAULT_APPLY_WAIT_MS;
  }

  async health(): Promise<FrameHealthReport> {
    const [isLeader, term, leader, progress, dataSize] = await Promise.all([
      this.group.isLeader(),
      this.group.getTerm(),
      this.group.getLeader(),
      this.group.getProgress(),
      this.replica.dataSize(),
    ]);
    return {
      ok: true,
      pid: this.pid,
      shardId: this.group.shardId,
      isLeader,
      term,
      leaderId: leader === null ? null : String(leader),
      commitIndex: progress['commit'] ?? 0,
      appliedIndex: progress['applied'] ?? 0,
      lastLog: progress['lastLog'] ?? 0,
      dataSize,
      quorum: this.group.getQuorumHealth?.() ?? null,
    };
  }

  async role(): Promise<FrameRoleReport> {
    const [isLeader, term, leader, progress] = await Promise.all([
      this.group.isLeader(),
      this.group.getTerm(),
      this.group.getLeader(),
      this.group.getProgress(),
    ]);
    return {
      isLeader,
      term,
      leaderId: leader === null ? null : String(leader),
      commitIndex: progress['commit'] ?? 0,
      appliedIndex: progress['applied'] ?? 0,
      lastLog: progress['lastLog'] ?? 0,
    };
  }

  /**
   * Commit one write and answer with its position.
   *
   * The leadership check is explicit rather than left to the proposal because the
   * two produce different answers: a proposal on a follower fails after a round
   * trip with a message about commit timeouts, while this refusal names the leader
   * immediately. The check is not a guarantee — leadership can move between the
   * check and the proposal — so the proposal's own failure is still translated
   * below, and a lost race becomes `E_QUORUM_UNAVAILABLE` at worst.
   */
  async apply(request: FrameCommandRequest): Promise<FramePosition> {
    await this.refuseUnlessLeader();
    const entry = this.codec.write(request);
    const position = await this.commit(() => this.group.proposeAt(entry));
    // The reply says "written", so this node has to be able to read it back. The
    // position is committed at this point and applied one tick later; answering
    // now would make the caller's next frame a race.
    await this.awaitApplied(position.index);
    return position;
  }

  /**
   * Commit several writes as one Raft entry.
   *
   * An empty batch is refused rather than committed: it would consume a log index
   * and replicate nothing, and a caller that sent one has a bug it should hear
   * about. The alternative — treating it as a no-op — hides the bug behind a
   * success answer.
   */
  async applyBatch(request: FrameCommandRequest): Promise<FramePosition & { count: number }> {
    await this.refuseUnlessLeader();
    const entries = this.codec.batch(request);
    if (entries.length === 0) {
      throw new EdgeError('E_PROTOCOL', 'applyBatch requires at least one entry');
    }
    // A sub-entry without an id cannot be deduplicated on replay, and the failure
    // it causes is the worst kind: the replica rejects the batch, raft stops
    // advancing lastApplied, and every later write on this shard stops applying
    // while still reporting itself committed. Refusing here keeps the damage at
    // the caller that produced the bad entry.
    const anonymous = entries.findIndex((entry) => typeof entry.msgId !== 'string' || entry.msgId.length === 0);
    if (anonymous >= 0) {
      throw new EdgeError('E_PROTOCOL', `applyBatch entry ${anonymous} has no msgId; every batch sub-entry needs one`);
    }
    const position = await this.commit(() => this.group.proposeBatchAt(entries));
    await this.awaitApplied(position.index);
    return { ...position, count: entries.length };
  }

  async query(request: FrameCommandRequest): Promise<unknown> {
    return await this.codec.read(request);
  }

  /**
   * Answer whether a read may be served, with the values that decided it.
   *
   * No barrier installed is an absence of capability, not a verdict of "unsafe",
   * and the two must not be conflated on the wire: a host that forgot to install
   * the judge would otherwise look exactly like a host that judged the read and
   * refused it. `E_CAPABILITY_GAP` says which one happened.
   *
   * `nowMs` off the frame is the caller's *stated* clock and travels no further than
   * the witness. It used to derive the bound, which made the same policy a different
   * bound per client: the barrier now measures a duration on this node's clock and
   * reports the difference, so a caller behind this node cannot buy freshness it did
   * not have and a caller ahead of it is not refused freshness it does have (IT-304).
   */
  async verdict(request: FrameCommandRequest): Promise<FollowerReadVerdict> {
    if (!this.barrier) {
      throw new EdgeError(
        'E_CAPABILITY_GAP',
        'this host has no read-safety barrier installed, so it cannot judge a follower read',
      );
    }
    const mode = request['mode'];
    if (mode !== 'strong' && mode !== 'bounded_stale') {
      throw new EdgeError('E_PROTOCOL', `"mode" must be "strong" or "bounded_stale", got ${String(mode)}`);
    }
    const decision: FollowerReadRequest = {
      queryId: asString(request['queryId'], 'queryId'),
      groupId: asString(request['groupId'], 'groupId'),
      nodeId: asString(request['nodeId'], 'nodeId'),
      mode,
    };
    const minTs = optionalNumber(request['minTs'], 'minTs');
    const nowMs = optionalNumber(request['nowMs'], 'nowMs');
    const maxStaleMs = optionalNumber(request['maxStaleMs'], 'maxStaleMs');
    return await this.barrier.decide({
      ...decision,
      ...(minTs === undefined ? {} : { minTs }),
      ...(nowMs === undefined ? {} : { nowMs }),
      ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
    });
  }

  /**
   * Format or parse a `(groupId, lsn)` coordinate.
   *
   * Exposed over the wire because the coordinate is shared: a client that holds a
   * checkpoint has to be able to ask the owner what it means, and a host that
   * only formatted it internally would make every client reimplement the parser —
   * including the legacy bare-lsn form, which is exactly the rule that gets
   * reimplemented wrongly.
   */
  async position(request: FrameCommandRequest): Promise<{ value: string } | { groupId: string; lsn: number }> {
    const op = request['op'];
    if (op === 'format') {
      const groupId = request['groupId'] ?? '';
      const lsn = optionalNumber(request['lsn'], 'lsn');
      if (typeof groupId !== 'string') throw new EdgeError('E_PROTOCOL', '"groupId" must be a string');
      if (lsn === undefined) throw new EdgeError('E_PROTOCOL', '"lsn" is required to format a position');
      return { value: this.formatPosition(groupId, lsn) };
    }
    if (op === 'parse') {
      const value = asString(request['value'], 'value');
      try {
        const parsed = parseGroupPosition(value);
        return { groupId: parsed.groupId, lsn: parsed.lsn };
      } catch (error) {
        // The parser states why in its message; the code is what a peer branches
        // on, and a malformed coordinate is a protocol fault, not a command fault.
        throw new EdgeError('E_PROTOCOL', error instanceof Error ? error.message : String(error));
      }
    }
    throw new EdgeError('E_UNKNOWN_COMMAND', `position does not implement "${String(op)}"`);
  }

  /**
   * Capture the applied state.
   *
   * The boundary is the replica's own applied index, reported alongside the bytes:
   * a snapshot whose declared position is not the state's position is the one
   * thing a restore cannot detect on its own.
   */
  async snapshot(): Promise<FrameSnapshotReport> {
    const index = this.replica.lastAppliedIndex();
    const bytes = await this.replica.snapshot(index);
    return { bytes: bytes.toString('base64'), index };
  }

  /**
   * Prove that a corrupted snapshot is refused instead of installed.
   *
   * One byte is flipped in the middle of the envelope — not its length prefix, and
   * not its checksum field, so the corruption is one the envelope has to *detect*
   * rather than one that fails a structural parse for free.
   *
   * The probe validates; it does not install. `restore` on a live replica is the
   * raft-driven path, where a failure is deliberately sticky (raft has already
   * discarded the log the snapshot covered, so continuing to apply would leave a
   * current index over a hole). A probe that called `restore` therefore converted
   * one deliberate corruption into a permanently broken node — observed the first
   * time this command was driven over a real socket. A replica that cannot answer
   * "would this install?" without installing gets `E_CAPABILITY_GAP`.
   */
  async snapshotIntegrity(): Promise<FrameSnapshotIntegrityReport> {
    const verify = this.replica.verifySnapshot;
    if (!verify) {
      throw new EdgeError(
        'E_CAPABILITY_GAP',
        'this replica cannot validate a snapshot without installing it, so an integrity probe would damage live state',
      );
    }
    const index = this.replica.lastAppliedIndex();
    const original = await this.replica.snapshot(index);
    if (original.length === 0) {
      throw new EdgeError('E_CAPABILITY_GAP', 'the engine produced an empty snapshot, so nothing can be corrupted');
    }
    const corrupted = Buffer.from(original);
    const at = Math.floor(corrupted.length / 2);
    corrupted[at] = (corrupted[at] as number) ^ 0xff;
    try {
      // Bound to the replica: a class-based replica reads its own fields to decide
      // which shard the envelope must belong to.
      await verify.call(this.replica, corrupted);
    } catch (error) {
      return { rejected: true, detail: error instanceof Error ? error.message : String(error) };
    }
    return {
      rejected: false,
      detail: `the envelope accepted a snapshot with byte ${at} flipped; its checksum does not cover the payload`,
    };
  }

  /**
   * Wait until this node has applied `index`.
   *
   * Asked of the replica rather than the group so a host can satisfy the port with
   * anything that holds applied state — the port's promise is about what its reply
   * means, not about which component produced it.
   */
  private async awaitApplied(index: number): Promise<void> {
    if (this.applyWaitMs <= 0) return;
    const deadline = Date.now() + this.applyWaitMs;
    while (this.replica.lastAppliedIndex() < index) {
      if (Date.now() >= deadline) {
        throw new EdgeError(
          'E_TIMEOUT',
          `entry ${index} committed but this node applied only ${this.replica.lastAppliedIndex()} ` +
            `within ${this.applyWaitMs}ms`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  /** Turn "am I the leader?" into the refusal a router can act on. */
  private async refuseUnlessLeader(): Promise<void> {
    if (await this.group.isLeader()) return;
    const leader = await this.group.getLeader();
    const leaderId = leader === null ? undefined : String(leader);
    throw new EdgeError('E_NOT_LEADER', `shard ${this.group.shardId} has no leadership on this node`, {
      ...(leaderId === undefined ? {} : { leaderId, leaderPort: this.leaderPortOf(leaderId) }),
    });
  }

  /**
   * Run a commitment and translate its failure.
   *
   * The quorum answer comes from the group's own accounting rather than from the
   * error text. A node that cannot hear a majority knows it independently of what
   * the proposal threw, and that knowledge is the difference between "retry
   * elsewhere" and "open the log".
   */
  private async commit(action: () => Promise<FramePosition>): Promise<FramePosition> {
    try {
      return await action();
    } catch (error) {
      if (isEdgeError(error)) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      const quorum = this.group.getQuorumHealth?.() ?? null;
      if (quorum && !quorum.hasQuorum) {
        throw new EdgeError(
          'E_QUORUM_UNAVAILABLE',
          `${quorum.unheardPeers.length} of ${quorum.size} members are unheard; quorum is ${quorum.majority}: ${detail}`,
        );
      }
      throw new EdgeError('E_COMMAND_FAILED', detail);
    }
  }

  private formatPosition(groupId: string, lsn: number): string {
    try {
      // The value object is the one place that knows both rules (no `|` in a group
      // id, lsn a non-negative safe integer). Restating them here would be a
      // second definition that can drift from the parser's.
      return formatGroupPosition(new GroupPosition(groupId, lsn));
    } catch (error) {
      throw new EdgeError('E_PROTOCOL', error instanceof Error ? error.message : String(error));
    }
  }
}
