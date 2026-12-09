/**
 * IT-240 — the half of the store that crosses a process boundary, shipped.
 *
 * `MirroredStore` is the local cell plus a write-through queue; `IStoreBackend` is the
 * other half, and until now the only implementation of it lived in the e2e harness.
 * A port whose only implementation is in a test is not an interface a host can adopt:
 * the harness backend read the whole file, merged one key and wrote it back, so two
 * processes writing different keys lost one of them, and a file that did not parse was
 * read as `{}` and then overwritten by the next write. Both are the failures a store
 * must not have, and neither was visible from the one scenario the harness ran.
 *
 * This implementation states its layout, because the layout is what a second process
 * reads:
 *
 *   <directory>/<sha256(key)>.json   `{"v":1,"k":<key>,"value":<json>}`
 *   <directory>/.tmp-<pid>-<n>       a write in progress; never read, never counted
 *
 * Three consequences, each the reason for a decision below.
 *
 * **One file per key** is what makes two writers independent. A single file holding
 * every row forces a read-modify-write, and two processes that read before either
 * renames will each write back a view that is missing the other's key. One file per key
 * has no such window: different keys never touch the same bytes, and the same key is
 * last-writer-wins, which is the strongest claim a store without a log can make.
 *
 * **The file name is a digest** rather than the key. Keys are arbitrary strings; a name
 * is not. A digest makes `../../escape`, a 400-character key and a key containing a
 * newline all valid, and makes path traversal impossible by construction rather than by
 * escaping — the one class of bug this file cannot have.
 *
 * **A record that cannot be read is refused**, never guessed at. A store that answers
 * `{}` for a damaged directory is a store that empties itself on the next write. The
 * refusal names the file, and `watch` stops rather than emitting a partial view.
 *
 * @module @agentix-e/db-node/extension/file-store-backend
 */

import { createHash, randomBytes } from 'node:crypto';
import { watch as watchDirectory, type FSWatcher } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { IStoreBackend } from './shared-store.js';

/** The record version this build writes and reads. A future shape gets a new one. */
const RECORD_VERSION = 1;

/** A record's file name: the key's digest, so any key is a legal file name. */
const RECORD_NAME = /^[0-9a-f]{64}\.json$/u;

/** Temporary files are named so this pattern cannot match them. */
const TEMP_PREFIX = '.tmp-';

/** How long a burst of directory events is collected before the directory is read. */
const DEFAULT_DEBOUNCE_MS = 25;

/** What went wrong, in the two shapes this backend can fail. */
export type StoreBackendErrorCode = 'E_STORE_UNREADABLE' | 'E_STORE_UNENCODABLE';

/**
 * A refusal from the backend.
 *
 * `subject` is the file for `E_STORE_UNREADABLE` and the key for `E_STORE_UNENCODABLE`,
 * because those are the two things a caller can act on and they are different things.
 */
export class StoreBackendError extends Error {
  readonly code: StoreBackendErrorCode;
  readonly subject: string;

  constructor(code: StoreBackendErrorCode, subject: string, detail: string) {
    super(`${code}: ${detail} (${subject})`);
    this.name = 'StoreBackendError';
    this.code = code;
    this.subject = subject;
  }
}

/** How the backend is configured. The directory is its whole identity. */
export interface FileStoreBackendOptions {
  /** Directory the rows live in. Created if it does not exist. */
  readonly directory: string;
  /** Quiet window before a change is read; default 25 ms. */
  readonly debounceMs?: number;
}

/** The file a key is stored in. Exported through nothing; the layout is documented instead. */
function recordNameFor(key: string): string {
  return `${createHash('sha256').update(key, 'utf8').digest('hex')}.json`;
}

/**
 * Read one record, or refuse it.
 *
 * Every check here is a way a hand-edited, half-restored or foreign file could lie
 * about what the store holds. The checks are cheap and the alternative is a row that
 * silently becomes `undefined`.
 */
function parseRecord(
  text: string,
  path: string,
): { readonly key: string; readonly row: { readonly raw: string; readonly value: unknown } } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StoreBackendError('E_STORE_UNREADABLE', path, 'the file is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new StoreBackendError('E_STORE_UNREADABLE', path, 'the file is not a record');
  }
  const record = parsed as { readonly v?: unknown; readonly k?: unknown; readonly value?: unknown };
  if (record.v !== RECORD_VERSION) {
    throw new StoreBackendError(
      'E_STORE_UNREADABLE',
      path,
      `record version ${String(record.v)} is not ${RECORD_VERSION}`,
    );
  }
  if (typeof record.k !== 'string') {
    throw new StoreBackendError('E_STORE_UNREADABLE', path, 'the record names no key');
  }
  if (!Object.hasOwn(record, 'value')) {
    throw new StoreBackendError('E_STORE_UNREADABLE', path, 'the record names no value');
  }
  return { key: record.k, row: { raw: JSON.stringify(record.value), value: record.value } };
}

/**
 * The store port over a directory, for hosts whose processes share a filesystem.
 *
 * Construct with `open`, which creates the directory: a backend that fails on its first
 * write because its directory was missing turns a configuration mistake into a write
 * error at the worst possible moment.
 */
export class FileStoreBackend implements IStoreBackend {
  readonly #directory: string;
  readonly #debounceMs: number;
  readonly #listeners = new Set<(key: string, value: unknown | undefined) => void>();
  /** What the directory held at the last read, as canonical JSON per key. */
  readonly #seen = new Map<string, string>();
  #watcher: FSWatcher | null = null;
  #timer: NodeJS.Timeout | null = null;
  #primed: Promise<void> | null = null;
  #lastError: unknown = null;
  #writes = 0;
  /**
   * Distinguishes this instance's temporary files from every other writer's.
   *
   * The process id separates processes and this separates instances inside one
   * process — two backends over one directory is the normal shape of a test, and the
   * first version of this file had both use `.tmp-<pid>-1`, so one renamed the
   * other's half-written file and the loser's rename failed with `ENOENT`.
   */
  readonly #nonce = randomBytes(6).toString('hex');

  private constructor(options: FileStoreBackendOptions) {
    this.#directory = options.directory;
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  /** Open a store over a directory, creating it if needed. */
  static async open(options: FileStoreBackendOptions): Promise<FileStoreBackend> {
    await mkdir(options.directory, { recursive: true });
    return new FileStoreBackend(options);
  }

  /** The directory this store reads and writes. */
  get directory(): string {
    return this.#directory;
  }

  /** Whether a change feed is running. */
  get watching(): boolean {
    return this.#watcher !== null;
  }

  /**
   * Why the feed stopped, or `null` while it is running.
   *
   * A feed that fails has no channel to report on, and continuing with half the
   * directory would be worse than stopping: a subscriber would apply a deletion that
   * never happened.
   */
  get lastError(): unknown {
    return this.#lastError;
  }

  /** Every row the directory holds. Refuses rather than skipping a damaged file. */
  async load(): Promise<Readonly<Record<string, unknown>>> {
    const rows = await this.#readAll();
    return Object.fromEntries([...rows].map(([key, row]) => [key, row.value]));
  }

  /** Persist one row: temporary file, `fsync`, rename. */
  async put(key: string, value: unknown): Promise<void> {
    await this.#write(key, this.#encode(key, value));
    this.#seen.set(key, JSON.stringify(value));
  }

  /** Remove one row. Removing a row that is not there is not a failure. */
  async remove(key: string): Promise<void> {
    try {
      await unlink(join(this.#directory, recordNameFor(key)));
    } catch (error) {
      // The only outcome that is not a failure: the row was already gone.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.#seen.delete(key);
  }

  /**
   * Follow the directory, calling `onChange` once per row that changed elsewhere.
   *
   * Subscribers are multicast over one watcher, so a second `watch` costs a `Set` entry
   * rather than another inotify watch. Unsubscribing the last one stops the watcher,
   * which is what makes a closeable feed out of a process-lifetime resource.
   */
  watch(
    onChange: (key: string, value: unknown | undefined) => void,
    baseline?: Readonly<Record<string, unknown>>,
  ): () => void {
    this.#listeners.add(onChange);
    if (this.#watcher === null) {
      this.#watcher = watchDirectory(this.#directory);
      // Both event names, because they are not interchangeable: a write to a file is
      // `change`, while creating or unlinking one is `rename`. Listening to one of them
      // misses half the feed — a deletion arrives as `rename`, and the first version of
      // this file reported creations only when a temporary file happened to be written
      // in the same burst.
      this.#watcher.on('change', this.#onChange);
      this.#watcher.on('rename', this.#onChange);
      this.#watcher.on('error', this.#onFailure);
      if (baseline === undefined) {
        this.#primed = this.#prime();
      } else {
        // The caller's rows are the truth as of a read it already made, and seeding from
        // them is what makes a write that landed since that read reportable at all.
        for (const [key, value] of Object.entries(baseline)) this.#seen.set(key, JSON.stringify(value));
        this.#primed = Promise.resolve();
        // A write can land between the caller's read and this registration, and a
        // watcher that was not yet listening saw no event for it. One immediate diff
        // against the caller's rows is what turns those writes into changes.
        void this.#refresh();
      }
    }
    return () => {
      this.#listeners.delete(onChange);
      if (this.#listeners.size === 0) this.#stop();
    };
  }

  /** Stop the feed and forget every subscriber. Rows and pending work are untouched. */
  close(): void {
    this.#stop();
  }

  #encode(key: string, value: unknown): string {
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(value);
    } catch (error) {
      throw new StoreBackendError(
        'E_STORE_UNENCODABLE',
        key,
        `the value is not representable as JSON: ${(error as Error).message}`,
      );
    }
    if (encoded === undefined) {
      throw new StoreBackendError('E_STORE_UNENCODABLE', key, 'the value has no JSON form');
    }
    return `{"v":${RECORD_VERSION},"k":${JSON.stringify(key)},"value":${encoded}}`;
  }

  async #write(key: string, text: string): Promise<void> {
    const target = join(this.#directory, recordNameFor(key));
    const temporary = join(this.#directory, `${TEMP_PREFIX}${process.pid}-${this.#nonce}-${++this.#writes}`);
    let renamed = false;
    try {
      const handle = await open(temporary, 'w');
      try {
        await handle.writeFile(text, 'utf8');
        // A row that survives a rename but not a power cut is not a durable row: the
        // bytes reach the disk before the name points at them.
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
      renamed = true;
    } finally {
      // `force` because the temporary may never have been created, which is not a
      // second failure to report over the one that is on its way out.
      if (!renamed) await rm(temporary, { force: true });
    }
  }

  async #readAll(): Promise<Map<string, { readonly raw: string; readonly value: unknown }>> {
    const names = await readdir(this.#directory);
    const rows = new Map<string, { readonly raw: string; readonly value: unknown }>();
    for (const name of names.sort()) {
      if (!RECORD_NAME.test(name)) continue;
      const path = join(this.#directory, name);
      const { key, row } = parseRecord(await readFile(path, 'utf8'), path);
      if (rows.has(key)) {
        // Two files, one key: the directory was edited or restored from a backup that
        // held both. Choosing one would make the store's answer depend on sort order.
        throw new StoreBackendError(
          'E_STORE_UNREADABLE',
          path,
          `another record already holds key ${JSON.stringify(key)}`,
        );
      }
      rows.set(key, row);
    }
    return rows;
  }

  async #prime(): Promise<void> {
    try {
      const rows = await this.#readAll();
      for (const [key, row] of rows) this.#seen.set(key, row.raw);
    } catch (error) {
      this.#onFailure(error);
    }
  }

  async #refresh(): Promise<void> {
    try {
      // The seeding read, if it is still in flight: diffing against a half-filled map
      // would report every row it had not reached yet as new.
      await this.#primed;
      const rows = await this.#readAll();
      const changes: [string, unknown | undefined][] = [];
      for (const [key, row] of rows) {
        if (this.#seen.get(key) === row.raw) continue;
        this.#seen.set(key, row.raw);
        changes.push([key, row.value]);
      }
      for (const key of [...this.#seen.keys()]) {
        if (rows.has(key)) continue;
        this.#seen.delete(key);
        changes.push([key, undefined]);
      }
      for (const [key, value] of changes) {
        // Copied, because a listener is allowed to unsubscribe from inside its callback.
        for (const listener of [...this.#listeners]) listener(key, value);
      }
    } catch (error) {
      this.#onFailure(error);
    }
  }

  #schedule(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#refresh();
    }, this.#debounceMs);
  }

  readonly #onChange = (): void => {
    this.#schedule();
  };

  readonly #onFailure = (error: unknown): void => {
    this.#lastError = error;
    this.#stop();
  };

  #stop(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#watcher?.close();
    this.#watcher = null;
    this.#listeners.clear();
    this.#seen.clear();
    this.#primed = null;
  }
}
