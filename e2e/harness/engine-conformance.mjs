/**
 * Engine conformance — the published kit, run against an engine the package does not ship.
 *
 * Why this program exists
 * -----------------------
 * `@agentix-e/db-cluster/testing` publishes `runEngineConformance`, and the package's own
 * test tree runs it twice: once against the in-memory reference engine, once against a
 * SQL-backed durable engine. Both live *inside* the package, so the pair proves the
 * contract holds for two encodings but not that it can be satisfied from outside — and
 * "an operator's engine, written in this repo or by a vendor, can be replicated" is the
 * claim the SPI and the `file-kv` harness engine both make. A suite that imports the kit
 * into its own process cannot settle it either: the kit needs a `describe`/`it` pair, and
 * the engine under test is a `.mjs` file V8 only records faithfully when a child process
 * runs it.
 *
 * So this is a program: it loads an engine module by path, supplies a bare `describe`/`it`
 * shim (the kit's documented minimum — no runner, no globals), runs every case, and prints
 * one JSON verdict. The suite spawns it; an operator can run it by hand against their own
 * engine without installing anything:
 *
 * ```sh
 * ENGINE_CONFORMANCE_CONFIG='{"dir":"/tmp/kv","phase":"contract","engine":"./my-engine.mjs","export":"MyEngine"}' \
 *   node harness/engine-conformance.mjs
 * ```
 *
 * The five phases, and why the kit is not enough on its own
 * ---------------------------------------------------------
 *   contract        every case of the published kit, unchanged.
 *   refusals        rule 2 (all-or-nothing) and rule 4 (validate before mutating) say an
 *                   engine must refuse a malformed command and leave the state intact — but
 *                   the kit cannot produce a malformed command for an arbitrary engine: it
 *                   does not know the encoding. Only the engine's own encoder can make one,
 *                   so this phase builds them from the engine's encoding and asserts both
 *                   the refusal and the state that survives it.
 *   restart-write   a durable engine's applied index lives on disk. This phase writes a
 *                   journal, installs a snapshot over it, and leaves a stale journal line
 *                   below the snapshot's watermark — the exact shape a crash produces.
 *   restart-read    a second process opens the same directory and must recover the state
 *                   the first one committed, ignore the stale line, and keep writing from
 *                   the recovered index. A recovery that resumes at a smaller index replays
 *                   entries the engine already applied, which is the failure the SPI's
 *                   "starts at this index" rule exists to prevent.
 *   restart-corrupt the snapshot on disk is edited so it no longer matches its checksum,
 *                   and the next process must refuse to open instead of serving state
 *                   nobody wrote.
 *
 * A `create()` for a durable engine is a fresh *directory*, not a fresh object: the kit's
 * first case asserts an engine starts empty, and an engine that reopens the journal of the
 * previous case is not empty — it is correct, and the fixture would be wrong.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { EngineBackedReplica } from '@agentix-e/db-cluster';
import { runEngineConformance } from '@agentix-e/db-cluster/testing';

const RAW = process.env.ENGINE_CONFORMANCE_CONFIG;
if (!RAW) {
  process.stderr.write('[engine-conformance] ENGINE_CONFORMANCE_CONFIG missing\n');
  process.exit(2);
}
let cfg;
try {
  cfg = JSON.parse(RAW);
} catch {
  process.stderr.write('[engine-conformance] ENGINE_CONFORMANCE_CONFIG is not JSON\n');
  process.exit(2);
}

/** The engine spec: a module path, and the export that names the class. */
const ENGINE_MODULE = cfg.engine ?? fileURLToPath(new URL('./file-kv-engine.mjs', import.meta.url));
const ENGINE_EXPORT = cfg.export ?? 'FileKvEngine';
const DIR = cfg.dir;
if (typeof DIR !== 'string' || DIR === '') {
  process.stderr.write('[engine-conformance] config needs a "dir"\n');
  process.exit(2);
}
mkdirSync(DIR, { recursive: true });

const loaded = await import(pathToFileURL(ENGINE_MODULE).href);
const Engine = loaded[ENGINE_EXPORT];
if (typeof Engine !== 'function') {
  process.stderr.write(`[engine-conformance] ${ENGINE_MODULE} has no export ${ENGINE_EXPORT}\n`);
  process.exit(2);
}

/** The standard workload in the engine's own encoding: JSON documents. */
const encode = (body) => Buffer.from(JSON.stringify(body), 'utf8');
const codec = {
  put: (key, value) => encode({ op: 'put', key, value }),
  del: (key) => encode({ op: 'del', key }),
  get: (key) => encode({ op: 'get', key }),
  keys: () => encode({ op: 'keys' }),
  decodeGet: (response) => JSON.parse(response.toString('utf8')).value ?? null,
  decodeKeys: (response) => JSON.parse(response.toString('utf8')).keys,
};

/** The checksum a peer's snapshot carries, computed the way the engine computes it. */
const digest = (entries) => createHash('sha256').update(JSON.stringify(entries)).digest('hex');

const cases = [];
function record(name, body) {
  cases.push({ name, body });
}

/** One `describe`/`it` pair, which is the whole framework surface the kit asks for. */
function shim() {
  const path = [];
  return {
    describe(name, fn) {
      path.push(name);
      fn();
      path.pop();
    },
    it(name, fn) {
      record([...path, name].join(' > '), fn);
    },
  };
}

/** A fresh engine: a fresh directory for a durable engine, which is what "empty" means. */
let directoryOrdinal = 0;
function fresh(directory = DIR) {
  directoryOrdinal += 1;
  return new Engine(join(directory, `engine-${directoryOrdinal}`));
}

async function run(runner) {
  const results = [];
  for (const entry of cases.splice(0)) {
    try {
      await runner(entry.body);
      results.push({ name: entry.name, ok: true });
    } catch (error) {
      results.push({ name: entry.name, ok: false, error: String(error instanceof Error ? error.message : error) });
    }
  }
  return results;
}

/** Print the verdict and exit: 0 when every case passed, 1 when one did not. */
function report(phase, results, data = undefined) {
  const failed = results.filter((result) => !result.ok);
  process.stdout.write(`RESULT ${JSON.stringify({ phase, engine: ENGINE_EXPORT, dir: DIR, data, results })}\n`);
  process.exit(failed.length === 0 ? 0 : 1);
}

/**
 * What the kit cannot say: the engine's own encoding, refused.
 *
 * Every case asserts three things, because a refusal that half-applied is worse than an
 * acceptance: the promise rejects with the named reason, the applied index does not move,
 * and the state is what it was before the refusal.
 */
async function refusals() {
  const directory = join(DIR, 'refusals');
  const engine = new Engine(directory);
  const replica = new EngineBackedReplica({ shardId: 0, engine, initialIndex: engine.lastIndex() });
  /** The engine's own entry point: the adapter is not what these cases are about. */
  const apply = (index, payload) => engine.apply({ shardId: 0, index, applyTerm: 1 }, payload);

  // One committed key, so "unchanged" is a state rather than an absence.
  await replica.apply({ index: 1, term: 1, command: 'kv', data: codec.put('kept', 'v') });
  const before = codec.decodeKeys(await engine.query(codec.keys()));
  const size = JSON.parse((await engine.query(encode({ op: 'size' }))).toString('utf8')).size;

  record('the query surface answers get, keys and size', async () => {
    assert(before.length === 1 && before[0] === 'kept', `keys read ${JSON.stringify(before)}`);
    assert(size === 'kept'.length + 'v'.length, `size read ${size}`);
    assert(codec.decodeGet(await engine.query(codec.get('kept'))) === 'v', 'get did not read the committed value');
  });

  record('an unknown query is refused by name', async () => {
    await refuses(() => engine.query(encode({ op: 'scan' })), /"scan" is not a query/);
  });

  const commands = [
    ['payload is not JSON', Buffer.from('not json', 'utf8'), /payload is not valid JSON/],
    ['payload is not an object', Buffer.from('"just a string"', 'utf8'), /must be a JSON object/],
    ['index is negative', codec.put('a', '1'), /invalid apply index -1/, -1],
    ['index is not an integer', codec.put('a', '1'), /invalid apply index 1.5/, 1.5],
    ['put carries a non-string value', encode({ op: 'put', key: 'a', value: 1 }), /"put" requires string/],
    ['put carries no key', encode({ op: 'put', value: '1' }), /"put" requires string/],
    ['del carries no key', encode({ op: 'del' }), /"del" requires a string key/],
    ['get is not a command, only a query', encode({ op: 'get', key: 'kept' }), /"get" is not a command/],
    ['an unknown command is refused by name', encode({ op: 'scan' }), /"scan" is not a command/],
  ];
  for (const [label, payload, reason, index = 2] of commands) {
    record(`apply refuses: ${label}`, async () => {
      await refuses(() => apply(index, payload), reason);
      const keys = codec.decodeKeys(await engine.query(codec.keys()));
      assert(keys.join(',') === 'kept', `state changed to ${JSON.stringify(keys)}`);
      assert(engine.lastIndex() === 1, `applied index moved to ${engine.lastIndex()}`);
    });
  }

  const snapshots = [
    ['snapshot is not JSON', Buffer.from('{', 'utf8'), /snapshot is not valid JSON/],
    ['snapshot is null', Buffer.from('null', 'utf8'), /snapshot is missing "entries"/],
    ['snapshot has no entries', encode({ index: 1 }), /snapshot is missing "entries"/],
    ['checksum does not match its entries', encode({ index: 1, checksum: 'x', entries: [['a', '1']] }), /checksum/],
    [
      'index is not a safe integer',
      encode({ index: -1, checksum: digest([['a', '1']]), entries: [['a', '1']] }),
      /no valid index/,
    ],
    [
      'an entry is not a [string, string] pair',
      encode({ index: 1, checksum: digest([['a']]), entries: [['a']] }),
      /entry must be \[string, string\]/,
    ],
  ];
  for (const [label, payload, reason] of snapshots) {
    record(`restore refuses: ${label}`, async () => {
      await refuses(() => engine.restore(payload), reason);
      const keys = codec.decodeKeys(await engine.query(codec.keys()));
      assert(keys.join(',') === 'kept', `state changed to ${JSON.stringify(keys)}`);
    });
  }

  // A refusal that reached the disk would be half-applied: the journal is what a restart
  // reads, so the last word on "unchanged" is a second instance opening the same
  // directory. This case runs last, after every refusal above has been attempted.
  record('a refused command and a refused snapshot leave the journal intact', async () => {
    const reopened = new Engine(directory);
    const keys = codec.decodeKeys(await reopened.query(codec.keys()));
    assert(keys.join(',') === 'kept', `reopened state is ${JSON.stringify(keys)}`);
    assert(reopened.lastIndex() === 1, `reopened index is ${reopened.lastIndex()}`);
    await reopened.close();
  });

  // The verdict machinery is part of the program an operator runs, so its own refusals are
  // cases too. "The engine did not refuse" and "the engine refused for a different reason"
  // are the two ways a refusal checker is wrong, and a checker nobody has made say them is a
  // checker that reports green for an engine which ignores its input. They are recorded here,
  // in a phase that exits 0, rather than left to the broken-engine case: the proof that the
  // checker can say no should not depend on a child whose exit code is 1.
  record('the checker reports a body that does not refuse', async () => {
    await refuses(() => refuses(async () => undefined, /the stated reason/), /expected a refusal/);
  });
  record('the checker reports a refusal given for another reason', async () => {
    await refuses(
      () =>
        refuses(async () => {
          throw new Error('some other answer');
        }, /the stated reason/),
      /some other answer/,
    );
  });
  record('the checker reports a condition that is false', async () => {
    await refuses(() => assert(false, 'the state moved'), /the state moved/);
  });

  await engine.close();
}

/** Apply `count` commands to a directory, then install a snapshot over them. */
async function restartWrite() {
  const engine = new Engine(join(DIR, 'state'));
  const replica = new EngineBackedReplica({ shardId: 0, engine, initialIndex: engine.lastIndex() });
  const apply = (index, payload) => replica.apply({ index, term: 1, command: 'kv', data: payload });

  await apply(1, codec.put('alpha', '1'));
  await apply(2, codec.put('beta', '2'));
  await apply(3, codec.del('alpha'));
  await apply(4, encode({ op: 'nop' }));

  const journaled = { lastIndex: engine.lastIndex(), keys: codec.decodeKeys(await engine.query(codec.keys())) };
  record('four commands reached the journal, and the deletion is part of the state', async () => {
    assert(journaled.lastIndex === 4, `journal ends at ${journaled.lastIndex}`);
    assert(journaled.keys.join(',') === 'beta', `journal holds ${JSON.stringify(journaled.keys)}`);
  });

  // A snapshot over the journal, then the stale line a crash between the snapshot and the
  // journal truncation would leave: it is below the watermark and must never be replayed.
  await replica.restore(await replica.snapshot());
  writeFileSync(
    join(DIR, 'state', 'journal.log'),
    `${JSON.stringify({ index: 3, op: 'put', key: 'ghost', value: 'x' })}\n`,
  );
  record('the snapshot supersedes the journal and survives the stale line', async () => {
    assert(engine.lastIndex() === 4, `snapshot index is ${engine.lastIndex()}`);
    assert(
      codec.decodeKeys(await engine.query(codec.keys())).join(',') === 'beta',
      'snapshot state is not the journal state',
    );
  });

  await engine.close();
}

async function restartRead() {
  const engine = new Engine(join(DIR, 'state'));
  const recovered = { lastIndex: engine.lastIndex(), keys: codec.decodeKeys(await engine.query(codec.keys())) };
  record('a second process recovers the committed state', async () => {
    assert(recovered.lastIndex === 4, `recovered index is ${recovered.lastIndex}`);
    assert(recovered.keys.join(',') === 'beta', `recovered keys are ${JSON.stringify(recovered.keys)}`);
  });
  record('a journal line below the snapshot watermark is not replayed', async () => {
    assert(!recovered.keys.includes('ghost'), 'a superseded journal line came back');
  });

  const replica = new EngineBackedReplica({ shardId: 0, engine, initialIndex: engine.lastIndex() });
  await replica.apply({ index: recovered.lastIndex + 1, term: 1, command: 'kv', data: codec.put('gamma', '3') });
  const after = { lastIndex: engine.lastIndex(), keys: codec.decodeKeys(await engine.query(codec.keys())) };
  record('writing resumes at the index the engine recovered', async () => {
    assert(after.lastIndex === 5, `index after the write is ${after.lastIndex}`);
    assert(after.keys.join(',') === 'beta,gamma', `keys after the write are ${JSON.stringify(after.keys)}`);
  });

  await engine.close();
  return { recovered, after };
}

/**
 * A snapshot on disk whose bytes no longer match its checksum.
 *
 * This is the one refusal that cannot be made through the API — `restore` refuses such a
 * payload — and it is the one that matters most at boot: the alternative to refusing is a
 * node that opens with state nobody wrote, and then replicates it.
 */
function corruptSnapshot() {
  const file = join(DIR, 'state', 'snapshot.json');
  const body = JSON.parse(readFileSync(file, 'utf8'));
  body.entries.push(['forged', 'x']);
  writeFileSync(file, JSON.stringify(body));

  let error;
  try {
    new Engine(join(DIR, 'state'));
  } catch (caught) {
    error = caught;
  }
  record('a snapshot on disk that does not match its checksum stops the engine from opening', async () => {
    assert(error instanceof Error, 'the engine opened over a corrupted snapshot');
    assert(/checksum/.test(error.message), `refused with "${error.message}"`);
  });
}

/** Resolve when `body` rejects with a message matching `reason`; reject otherwise. */
async function refuses(body, reason) {
  let error;
  try {
    await body();
  } catch (caught) {
    error = caught;
  }
  if (!(error instanceof Error)) throw new Error(`expected a refusal, got ${error === undefined ? 'success' : error}`);
  if (!reason.test(error.message)) throw new Error(`refused with "${error.message}", expected ${reason}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const phase = cfg.phase ?? 'contract';
switch (phase) {
  case 'contract': {
    runEngineConformance({ label: `file-kv (${ENGINE_EXPORT})`, framework: shim(), create: () => fresh(), codec });
    report(phase, await run((body) => body()));
    break;
  }
  case 'refusals':
    await refusals();
    report(phase, await run((body) => body()));
    break;
  case 'restart-write':
    await restartWrite();
    report(phase, await run((body) => body()));
    break;
  case 'restart-read': {
    const data = await restartRead();
    report(phase, await run((body) => body()), data);
    break;
  }
  case 'restart-corrupt':
    corruptSnapshot();
    report(phase, await run((body) => body()));
    break;
  default:
    process.stderr.write(`[engine-conformance] unknown phase ${phase}\n`);
    process.exit(2);
}
