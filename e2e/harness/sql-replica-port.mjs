/**
 * The SQL replica's port, observed — the way raft calls it and the ways raft cannot.
 *
 * Why this program exists
 * -----------------------
 * `sql-replica.mjs` is the only replica in the tree that is a real SQL engine on
 * disk, and `cluster-sql-snapshot-catchup` drives it through three processes and a
 * TLS link — the arrangement that proves the *middleware* hands a replica its state.
 * It cannot reach the port's own refusals, and the reason is structural rather than
 * a missing assertion: `RaftGroup` injects the authoritative index before applying,
 * so an index that is not a position, an entry the log re-sends at or below the
 * watermark, and a command the replica cannot decode are states the product never
 * produces. Three of `IShardReplica`'s seven members (`shardId`, `getAppliedIndex`,
 * `dataSize`) are the same shape: code every deployment depends on and no deployment
 * reaches.
 *
 * This programme *observes* and the suite *judges*. It returns what each arm of the
 * port answered — rows, watermark, refusals, the envelope's own fields — and holds no
 * expectation of its own, because an expectation written here would be a throw no
 * passing run can reach, and a program whose failure paths are its majority is a
 * program no coverage report can describe. The split is the one `harness/coverage.ts`
 * makes between `report` and `main`: the measurement is data, and a verdict belongs to
 * the thing that has a terminal.
 *
 * What each arm observes
 * ----------------------
 *   applies-and-reads               the happy path: the row, and the watermark that says
 *                                   how much of the log this replica has seen
 *   implements-the-shard-contract   `shardId`, `getAppliedIndex` and `dataSize`, the
 *                                   three members no cluster path calls, against the
 *                                   rows the SQL port serves
 *   replay-is-a-no-op               raft re-sends; a replayed index must not overwrite
 *                                   state the engine already committed
 *   index-that-is-not-a-position    an apply with no valid position, and whether the
 *                                   serialized tail survives it
 *   payload-that-is-not-a-command   a JSON document that is not a command
 *   command-without-a-key           `{op:'put'}` with no string key
 *   command-this-replica-does-not-implement
 *                                   an operation this replica does not model: the
 *                                   watermark advances and no row appears
 *   delete-removes-the-row          the port's second command shape, and the row it
 *                                   takes out of the table the envelope then carries
 *   snapshot-carries-the-boundary   the boundary raft named, not the watermark the
 *                                   replica happened to hold
 *   restore-replaces-rather-than-merges
 *                                   a restore is state replacement, not a merge
 *
 * IPC contract
 * ------------
 *   parent → probe : { cmd: 'stop' }
 *   probe  → parent : { type: 'ready', data: { first, second } }
 *                   | { type: 'report', data: { [arm]: observation } }
 *                   | { type: 'stopped' }
 *
 * A boot that cannot open its files reports `{ boot: <message> }` and exits 1: the
 * suite then has a verdict rather than a child that died without one.
 */

import { SqlReplica } from './sql-replica.mjs';

const RAW = process.env.SQL_REPLICA_PROBE_CONFIG;
if (!RAW) {
  process.stderr.write('[sql-replica-port] SQL_REPLICA_PROBE_CONFIG missing\n');
  process.exit(2);
}

const cfg = JSON.parse(RAW);

function send(message) {
  // A hand-run has no channel; the report still reaches stdout, which is what makes
  // this program usable when a suite is not the one asking.
  if (process.send) process.send(message);
  else if (message.type === 'report') process.stdout.write(`${JSON.stringify(message.data)}\n`);
}

// Registered before the first arm runs, so a `stop` that arrives mid-apply is honoured
// when it lands rather than after the report.
process.on('message', (message) => {
  if (message?.cmd !== 'stop') return;
  send({ type: 'stopped' });
  process.exit(0);
});

/** A command as the writer frames it: one JSON object, opaque to the middleware. */
function command(object) {
  return JSON.stringify(object);
}

/** The rows this replica holds: all of them, or the one a key names. */
async function rowsOf(replica, key) {
  return key === undefined
    ? replica.sqlQuery('SELECT key, value FROM kv ORDER BY key')
    : replica.sqlQuery('SELECT value FROM kv WHERE key = ?', [key]);
}

/**
 * What one port call answered: its value, or the sentence it refused with.
 *
 * A refusal is data here for the same reason it is data in the product: "this entry
 * was refused" and "this entry was applied" are two different facts, and an observer
 * that threw on the first could not report the second.
 */
async function attempt(run) {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function main() {
  const first = new SqlReplica({ shardId: 7, file: cfg.first });
  const second = new SqlReplica({ shardId: 7, file: cfg.second });
  send({ type: 'ready', data: { first: cfg.first, second: cfg.second } });

  const observed = {};

  await first.apply({ index: 1, data: command({ op: 'put', key: 'quota', value: 'first' }) });
  observed['applies-and-reads'] = { rows: await rowsOf(first), watermark: first.lastAppliedIndex() };

  observed['implements-the-shard-contract'] = {
    shardId: first.shardId(),
    applied: await first.getAppliedIndex(),
    watermark: first.lastAppliedIndex(),
    size: await first.dataSize(),
    served: (await rowsOf(first)).length,
  };

  await first.apply({ index: 1, data: command({ op: 'put', key: 'quota', value: 'replayed' }) });
  observed['replay-is-a-no-op'] = { rows: await rowsOf(first), watermark: first.lastAppliedIndex() };

  const refusedPosition = await attempt(() =>
    first.apply({ index: 1.5, data: command({ op: 'put', key: 'ghost', value: 'no' }) }),
  );
  // The serialized tail is what a refusal must not poison: a replica that stopped
  // applying after one bad entry would look healthy and diverge forever.
  await first.apply({ index: 2, data: command({ op: 'put', key: 'after', value: 'refusal' }) });
  observed['index-that-is-not-a-position'] = {
    refused: refusedPosition,
    watermark: first.lastAppliedIndex(),
    ghost: await rowsOf(first, 'ghost'),
  };

  const refusedPayload = await attempt(() => first.apply({ index: 3, data: '"not a command"' }));
  observed['payload-that-is-not-a-command'] = { refused: refusedPayload, watermark: first.lastAppliedIndex() };

  const refusedKey = await attempt(() => first.apply({ index: 4, data: command({ op: 'put', key: 42 }) }));
  observed['command-without-a-key'] = { refused: refusedKey, watermark: first.lastAppliedIndex() };

  await first.apply({ index: 5, data: command({ op: 'increment', key: 'counter' }) });
  observed['command-this-replica-does-not-implement'] = {
    watermark: first.lastAppliedIndex(),
    counter: await rowsOf(first, 'counter'),
  };

  await first.apply({ index: 6, data: command({ op: 'del', key: 'after' }) });
  observed['delete-removes-the-row'] = { rows: await rowsOf(first), watermark: first.lastAppliedIndex() };

  // A boundary the replica has not reached: the middleware names it, and an envelope that
  // reported its own watermark instead would make a restored peer reapply entries the
  // snapshot already covers.
  const envelope = await first.snapshot(7);
  observed['snapshot-carries-the-boundary'] = JSON.parse(envelope.toString('utf8'));

  await second.apply({ index: 1, data: command({ op: 'put', key: 'doomed', value: 'here-before' }) });
  await second.restore(envelope);
  observed['restore-replaces-rather-than-merges'] = {
    rows: await rowsOf(second),
    watermark: second.lastAppliedIndex(),
    size: await second.dataSize(),
  };

  send({ type: 'report', data: observed });
  first.close();
  second.close();
  // A hand-run has nothing to wait for: no channel will deliver a `stop`, so the report
  // is the whole answer and a process left listening would be a hang an operator reads
  // as a failure.
  if (!process.send) process.exit(0);
}

main().catch((error) => {
  send({ type: 'report', data: { boot: error instanceof Error ? error.message : String(error) } });
  process.exit(1);
});
