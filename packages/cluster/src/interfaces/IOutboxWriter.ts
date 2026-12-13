/**
 * A committed Raft entry handed to the outbox for asynchronous fan-out.
 * This is the payload RaftGroup builds after a successful commit.
 */
export interface OutboxRecord {
  /** Stable message id for de-duplication downstream */
  msgId: string;
  /** Raft log index the entry committed at */
  raftIndex: number;
  /** Raft term the entry committed in */
  raftTerm: number;
  /** Shard the entry belongs to */
  shardId: number;
  /** Target data centre, '*' for fan-out to all */
  targetDC: string;
  /** Operation type carried by the entry */
  type: string;
  /** Serialised operation payload */
  payload: string | Buffer;
  /** Commit timestamp (epoch ms) */
  createdAt: number;
}

/**
 * IOutboxWriter — the consensus → outbox seam, and the whole of it.
 *
 * `append` is the only member, because it is the only one consensus calls. Every
 * path that commits an entry — `proposeAt`, `proposeBatchAt`, `proposeAndWait`,
 * `proposeAsync` — appends exactly one record, and a batch arrives as one record
 * whose payload is the framed batch. A writer that implements this method and
 * nothing else is therefore a complete implementation, which is what an interface
 * owed to a third party's adapter has to mean.
 *
 * Three members this declaration used to require are gone. `write` and
 * `getLastWrittenIndex` were announced as breaking removals in the 1.x changelog
 * and the declaration did not follow it: no component in the package called
 * either, so every implementer paid for two methods nothing invoked.
 * `appendBatch` was kept on the belief that `RaftGroup` called it — it does not;
 * the batch path frames its sub-entries into one entry and calls `append` with
 * the record of that entry, which is also why a writer never has to know that a
 * payload can be a batch. A declared member nothing calls is a contract that
 * cannot be satisfied by measurement, only by copying the declaration.
 */
export interface IOutboxWriter {
  /** Append one committed entry to the outbox. */
  append(record: OutboxRecord): void | Promise<void>;
}
