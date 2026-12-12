/**
 * ReadPath — the one place that decides how a shard answers a read, and the port a
 * SQL reader must offer.
 *
 * Why this file exists
 * --------------------
 * `RaftGroup.read()` ended in `(this.replica as any).query(sql, params)`. The cast was
 * load-bearing in three ways nobody had written down:
 *
 *   - `IShardReplica` never declared `query`, so a host implementing the interface was
 *     told the SQL path needed nothing further — and found out at runtime;
 *   - a replica without the method produced `TypeError: this.replica.query is not a
 *     function`, an error carrying no shard, no reason, and no suggestion;
 *   - `RaftGroupManager.proposeRead()` asked for a proof and waited for the apply the
 *     proof named *before* discovering the group could not read at all, so a
 *     deployment with no SQL port paid the linearizable path to reach the TypeError.
 *
 * A cast cannot be fixed by another cast. What replaces it is a resolved answer: three
 * arrangements, stated once, consumed by every read entry point. `read()`,
 * `readBytes()` and `proposeRead()` therefore cannot disagree about what a shard can
 * do — the disagreement was the bug.
 *
 * The SQL port is deliberately optional and structural
 * ---------------------------------------------------
 * The middleware stays engine-agnostic: it never imports a driver, and a replica that
 * speaks its own wire format simply does not implement `query`. Such a deployment
 * installs an engine read handler instead, and `readBytes()` carries its bytes. Both
 * arrangements are first class; neither is a fallback for the other.
 */

import type { IShardReplica } from '../../interfaces/IShardReplica';

/**
 * A replica that can answer SQL.
 *
 * Not part of {@link IShardReplica}: requiring it would force every engine to expose a
 * SQL surface it may not have. A replica that does expose one is a `SqlReadableReplica`
 * and is served by `read()` / `proposeRead()`; one that does not is served by
 * `readBytes()` through an installed handler.
 *
 * Why the method is `sqlQuery` and not `query`
 * --------------------------------------------
 * `EngineBackedReplica` already has `query(request: Buffer): Promise<Buffer>` — the
 * engine's opaque wire port, where the bytes are the engine's own format and SQL text is
 * not a valid request. A SQL port that reused the name would be indistinguishable from
 * it by feature detection, so `resolveReadPath()` would hand `'SELECT 1'` to an engine
 * that cannot parse it and call the answer a row set. That is not hypothetical: the
 * first version of this file checked `typeof replica.query === 'function'`, and the
 * multi-process suite (S57) caught it by reporting an engine-backed shard as SQL-capable.
 *
 * Two dialects, two names. The name is the contract.
 */
export interface SqlReadPort {
  /**
   * Evaluate one statement against the replica's applied state.
   *
   * The result type is the shard's own: the middleware never inspects a row, so it
   * declares what it returns rather than reshaping it.
   *
   * @param sql    The statement, in whatever dialect the engine accepts.
   * @param params Positional parameters, passed through unchanged.
   */
  sqlQuery(sql: string, params?: any[]): Promise<any[]>;
}

/** A replica that satisfies both the state-machine contract and the SQL port. */
export type SqlReadableReplica = IShardReplica & SqlReadPort;

/**
 * Why a shard cannot serve the read that was asked of it.
 *
 * Three distinct facts, because an operator acts differently on each: installing a
 * handler is not the same fix as registering an SQL port, and asking for bytes from a
 * shard with no handler is not the same mistake as asking for rows from a shard with
 * only a handler.
 */
export type ReadPathAbsence = 'engine-handler-installed' | 'no-sql-port' | 'no-read-handler';

/**
 * What a shard can answer, and with what.
 *
 * `engine` names the arrangement rather than the handler: the caller that needs the
 * handler already has it (it installed it), and the caller that needs SQL only has to
 * know that SQL is *not* how this shard answers.
 */
export type ReadPath =
  | { readonly kind: 'engine' }
  | { readonly kind: 'sql'; readonly port: SqlReadPort }
  | { readonly kind: 'none'; readonly reason: ReadPathAbsence };

/**
 * Does this replica expose a usable SQL port?
 *
 * A function check on the SQL-specific name, not a truthiness check and not a check on
 * `query`: `EngineBackedReplica.query()` takes opaque bytes, and treating it as a SQL
 * port is the defect this resolver exists to prevent.
 */
export function isSqlReadable(replica: unknown): replica is SqlReadableReplica {
  if (typeof replica !== 'object' || replica === null) return false;
  const candidate = (replica as { sqlQuery?: unknown }).sqlQuery;
  return typeof candidate === 'function';
}

/**
 * Decide how a shard answers reads.
 *
 * Order is the rule, not an implementation detail: an installed engine handler wins,
 * because it is the operator's explicit statement that the engine speaks its own wire
 * format, and reaching past it into `query` would silently bypass it — the exact defect
 * IT-140 removed from `read()`.
 *
 * @param replica                The shard's state machine.
 * @param engineHandlerInstalled Whether `setReadHandler()` has been called.
 */
export function resolveReadPath(replica: unknown, engineHandlerInstalled: boolean): ReadPath {
  if (engineHandlerInstalled) return { kind: 'engine' };
  if (isSqlReadable(replica)) return { kind: 'sql', port: replica };
  return { kind: 'none', reason: 'no-sql-port' };
}

/**
 * A read that this shard cannot serve, and why.
 *
 * Carries `shardId` and `reason` as fields rather than only inside the sentence: the
 * caller that has to choose between `readBytes()` and an operator page should not parse
 * prose to find out which. `code` is stable across packages, `name` survives the
 * `instanceof` boundary that a duplicated package install creates.
 */
export class ReadPathUnavailableError extends Error {
  readonly code = 'E_READ_PATH_UNAVAILABLE';

  constructor(
    readonly shardId: number,
    readonly reason: ReadPathAbsence,
  ) {
    super(messageFor(shardId, reason));
    this.name = 'ReadPathUnavailableError';
  }
}

/** One sentence per absence, each naming the remedy the caller can apply. */
function messageFor(shardId: number, reason: ReadPathAbsence): string {
  switch (reason) {
    case 'engine-handler-installed':
      return `Shard ${shardId} has an engine read handler installed; ` + `use readBytes() instead of the SQL read path`;
    case 'no-sql-port':
      return (
        `Shard ${shardId} has no SQL read port: its replica does not implement sqlQuery(). ` +
        `Install an engine read handler and use readBytes() instead, or register a replica ` +
        `that speaks SQL`
      );
    case 'no-read-handler':
      return (
        `Shard ${shardId} has no read handler installed; ` +
        `install one with setReadHandler(), or read SQL through read()`
      );
  }
}
