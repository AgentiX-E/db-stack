/**
 * A durable key/value engine implementing db-cluster's storage SPI.
 *
 * Why a file engine and not the shipped `MemoryStorageEngine`
 * -----------------------------------------------------------
 * Two properties of this suite can only be observed against a real engine:
 *
 *   1. **The SPI is implementable outside the package.** An in-memory reference
 *      implementation that the tests import from the product would not prove that
 *      an operator's own engine — one written in this repo, in another language
 *      behind a socket, or by a vendor — can be replicated. This file is written
 *      against the published interface only.
 *   2. **A restart has to recover state, not a counter.** A process that dies and
 *      comes back with an empty map but a matching applied index is the exact
 *      failure mode the SPI's rules exist to prevent. Persisting here is what
 *      makes "kill it and read it again" a meaningful acceptance case.
 *
 * The format is deliberately boring: an append-only journal of JSON lines, replayed
 * on open. Snapshots carry a checksum so a corrupted one is refused before it can
 * replace a healthy state — rule 4 of the SPI, which the access face's
 * `snapshotIntegrity` command exercises.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** Where the journal and the state file live. */
function paths(dir) {
  return { journal: join(dir, 'journal.log'), snapshot: join(dir, 'snapshot.json') };
}

function checksum(entries) {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export class FileKvEngine {
  name = 'file-kv';

  constructor(dir) {
    this.dir = dir;
    this.store = new Map();
    this.appliedIndex = 0;
    this.journalBuffer = [];
    mkdirSync(dir, { recursive: true });
    this.#replay();
  }

  /** The last raft index this engine has durably applied. */
  lastIndex() {
    return this.appliedIndex;
  }

  #replay() {
    const { journal, snapshot } = paths(this.dir);
    if (existsSync(snapshot)) {
      const body = JSON.parse(readFileSync(snapshot, 'utf8'));
      if (body.checksum !== checksum(body.entries)) {
        throw new Error('file-kv: snapshot checksum does not match its entries');
      }
      for (const [key, value] of body.entries) this.store.set(key, value);
      this.appliedIndex = body.index;
    }
    if (!existsSync(journal)) return;
    for (const line of readFileSync(journal, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      const record = JSON.parse(line);
      // Replaying a record the snapshot already covers would count an index twice;
      // replaying one below the watermark would move it backwards.
      if (record.index <= this.appliedIndex) continue;
      this.#mutate(record);
      this.appliedIndex = record.index;
    }
  }

  #mutate(record) {
    if (record.op === 'put') this.store.set(record.key, record.value);
    else if (record.op === 'del') this.store.delete(record.key);
    // 'nop' consumes the index without touching state, which is what keeps the
    // applied sequence contiguous across entries the application did not interpret.
  }

  async apply(context, payload) {
    let request;
    try {
      request = JSON.parse(payload.toString('utf8'));
    } catch {
      throw new Error('file-kv: payload is not valid JSON');
    }
    if (request === null || typeof request !== 'object') {
      throw new Error('file-kv: payload must be a JSON object');
    }
    if (!Number.isSafeInteger(context.index) || context.index < 0) {
      throw new Error(`file-kv: invalid apply index ${context.index}`);
    }
    const record = { index: context.index, op: request.op, key: request.key, value: request.value };
    if (record.op === 'put' && (typeof record.key !== 'string' || typeof record.value !== 'string')) {
      throw new Error('file-kv: "put" requires string key and value');
    }
    if ((record.op === 'del' || record.op === 'get') && typeof record.key !== 'string') {
      throw new Error(`file-kv: "${record.op}" requires a string key`);
    }
    if (record.op !== 'put' && record.op !== 'del' && record.op !== 'nop') {
      throw new Error(`file-kv: "${record.op}" is not a command`);
    }

    // Journal before mutate: a crash between the two replays the record, and the
    // map is rebuilt from the journal anyway, so the order that survives is the
    // one where the record is never lost.
    appendFileSync(paths(this.dir).journal, `${JSON.stringify(record)}\n`);
    this.#mutate(record);
    this.appliedIndex = record.index;
    this.journalBuffer.push(record.index);
    return undefined;
  }

  async query(request) {
    const parsed = JSON.parse(request.toString('utf8'));
    switch (parsed.op) {
      case 'get':
        return Buffer.from(JSON.stringify({ value: this.store.get(parsed.key) ?? null }), 'utf8');
      case 'keys':
        return Buffer.from(JSON.stringify({ keys: [...this.store.keys()].sort() }), 'utf8');
      case 'size':
        return Buffer.from(JSON.stringify({ size: this.#liveBytes() }), 'utf8');
      default:
        throw new Error(`file-kv: "${parsed.op}" is not a query`);
    }
  }

  async snapshot() {
    const entries = [...this.store.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Buffer.from(JSON.stringify({ index: this.appliedIndex, checksum: checksum(entries), entries }), 'utf8');
  }

  async restore(snapshot) {
    let body;
    try {
      body = JSON.parse(snapshot.toString('utf8'));
    } catch {
      throw new Error('file-kv: snapshot is not valid JSON');
    }
    if (body === null || typeof body !== 'object' || !Array.isArray(body.entries)) {
      throw new Error('file-kv: snapshot is missing "entries"');
    }
    // Validate completely before mutating: a refused install must leave the
    // previous state exactly as it was, or a corrupt peer takes down a good node.
    if (body.checksum !== checksum(body.entries)) {
      throw new Error('file-kv: snapshot checksum does not match its entries');
    }
    if (!Number.isSafeInteger(body.index) || body.index < 0) {
      throw new Error('file-kv: snapshot has no valid index');
    }
    const next = new Map();
    for (const pair of body.entries) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
        throw new Error('file-kv: snapshot entry must be [string, string]');
      }
      next.set(pair[0], pair[1]);
    }

    // Write the snapshot and truncate the journal it supersedes, both atomically
    // from this engine's point of view: a journal left behind would be replayed on
    // top of a newer snapshot at the next start.
    const target = paths(this.dir);
    const staging = `${target.snapshot}.tmp`;
    writeFileSync(staging, JSON.stringify({ index: body.index, checksum: body.checksum, entries: body.entries }));
    renameSync(staging, target.snapshot);
    writeFileSync(target.journal, '');

    this.store = next;
    this.appliedIndex = body.index;
  }

  async sizeInBytes() {
    return this.#liveBytes();
  }

  async close() {
    // Nothing held open: every write is already in the journal.
  }

  #liveBytes() {
    let total = 0;
    for (const [key, value] of this.store) total += Buffer.byteLength(key) + Buffer.byteLength(value);
    return total;
  }
}
