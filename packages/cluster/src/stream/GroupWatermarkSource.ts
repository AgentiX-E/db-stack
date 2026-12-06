/**
 * Watermark sources — the only place a stream learns what a group committed.
 *
 * The cluster owns consensus and the application owns the state machine, so the
 * two facts a projection needs (commit position, applied position) live outside
 * the stream. These adapters read them from a Raft group's progress and hand
 * the stream a read-only view; they never write, never propose, never vote.
 *
 * Failure is fail-closed by design: a group that cannot answer `getProgress()`
 * reports `ok: false` and a zero watermark, so nothing is emitted instead of
 * something unverifiable.
 */

import { GroupPosition } from '../multiraft/GroupPosition';
import type { GroupWatermark, WatermarkSource } from './IWalStreamer';

/**
 * The narrow slice of a Raft group a watermark needs: its replicated progress
 * and, optionally, its current term. `commit` is the leader's commit index as
 * reported by the group; `undefined` means the group cannot vouch.
 */
export interface GroupProgressView {
  getProgress(): Promise<{ commit?: number } | null>;
  getTerm?(): Promise<number>;
}

/** Coerce a candidate position into a legal lsn, or 0 when it is not usable. */
function clampLsn(value: number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Watermark of exactly one group.
 *
 * `appliedIndex` is a synchronous read of the host's state machine, because the
 * host applies on its own thread of control; the consensus commit index is read
 * from the group on demand.
 */
export class GroupWatermarkSource implements WatermarkSource {
  constructor(
    private readonly groupId: string,
    private readonly view: GroupProgressView,
    private readonly appliedIndex: () => number,
  ) {}

  async committed(): Promise<GroupPosition> {
    return new GroupPosition(this.groupId, clampLsn(await this.readCommit()));
  }

  async applied(): Promise<GroupPosition> {
    return new GroupPosition(this.groupId, clampLsn(this.appliedIndex()));
  }

  async groups(): Promise<GroupWatermark[]> {
    const commit = await this.readCommit();
    return [{ group: this.groupId, lsn: clampLsn(commit), ok: commit !== undefined }];
  }

  /** Commit index, or `undefined` when the group cannot vouch for one. */
  private async readCommit(): Promise<number | undefined> {
    try {
      const progress = await this.view.getProgress();
      const commit = progress?.commit;
      return typeof commit === 'number' && Number.isFinite(commit) ? commit : undefined;
    } catch {
      // A group that cannot report progress cannot vouch for a position. This is
      // a fact about the group, not an error in the stream, so it degrades to
      // `ok: false` and a zero watermark rather than throwing mid-poll.
      return undefined;
    }
  }
}

/**
 * One view over several groups, for cross-group reads.
 *
 * It deliberately does not implement `committed()` or `applied()`: a stream
 * tails one group, and answering a single-group question on behalf of many
 * would make an arbitrary choice look authoritative. Cross-group callers ask
 * `groups()` and then decide, which is exactly what `requireGlobal` does.
 */
export class MultiGroupWatermarks implements WatermarkSource {
  constructor(private readonly sources: WatermarkSource[]) {}

  async groups(): Promise<GroupWatermark[]> {
    const reported: GroupWatermark[] = [];
    for (const source of this.sources) {
      if (source.groups === undefined) continue;
      reported.push(...(await source.groups()));
    }
    return reported;
  }
}
