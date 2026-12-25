/**
 * IT-240 — the port ships with an implementation.
 *
 * `IStoreBackend` was a seam with nothing behind it: the e2e harness carried its own
 * file backend, and that backend read the whole file, merged one key and rewrote it —
 * so two processes writing different keys lost one of them, and a file that did not
 * parse became `{}` and was overwritten by the next write. It was correct for the one
 * scenario it was written for and wrong in the two ways a store is wrong.
 *
 * `FileStoreBackend` is the shipped half: a directory, one file per key named by the
 * key's digest, written through a temporary file and an atomic rename. The cases below
 * are about what a consumer can rely on — the layout (which is on-disk contract, not
 * implementation detail), the refusals (a store that guesses is a store that loses),
 * the concurrency the harness version failed, and the change feed.
 *
 * The tests use the real filesystem: a scratch directory per case, real `inotify`
 * events, and no fake. Where a case needs a damaged directory it writes the damage.
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { IStoreBackend } from '../shared-store.js';
import { MirroredStore, SharedStore } from '../shared-store.js';
import { FileStoreBackend, StoreBackendError } from '../file-store-backend.js';

/** The on-disk name for a key. Part of the layout, so the test computes it the same way. */
function recordName(key: string): string {
  return `${createHash('sha256').update(key, 'utf8').digest('hex')}.json`;
}

/** A record as a writer would have left it, for cases that need a specific body. */
function recordText(body: unknown): string {
  return JSON.stringify(body);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met within the timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let root: string;
let directory: string;
let open: FileStoreBackend[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dbstack-file-store-'));
  directory = join(root, 'rows');
  open = [];
});

afterEach(async () => {
  for (const backend of open) backend.close();
  await rm(root, { recursive: true, force: true });
});

/** Track every backend so `close` runs even when a case fails before its own cleanup. */
async function backendAt(options: { debounceMs?: number } = {}): Promise<FileStoreBackend> {
  const backend = await FileStoreBackend.open({ directory, ...options });
  open.push(backend);
  return backend;
}

describe('FileStoreBackend — the on-disk layout', () => {
  it('creates the directory it was given, including parents', async () => {
    const nested = join(root, 'a', 'b', 'rows');
    const backend = await FileStoreBackend.open({ directory: nested });

    expect(backend.directory).toBe(nested);
    expect((await readdir(nested)).length).toBe(0);
  });

  it('stores a row as one file named by the digest of its key', async () => {
    const backend = await backendAt();
    await backend.put('row:1', { i: 1 });

    const files = await readdir(directory);
    expect(files).toEqual([recordName('row:1')]);

    const body = JSON.parse(await readFile(join(directory, files[0]!), 'utf8')) as Record<string, unknown>;
    expect(body).toEqual({ v: 1, k: 'row:1', value: { i: 1 } });
  });

  it('a key that looks like a path cannot escape the directory', async () => {
    const backend = await backendAt();
    await backend.put('../../escape', 'value');

    // One file, inside the directory, and nothing named `escape` beside it.
    expect(await readdir(directory)).toEqual([recordName('../../escape')]);
    expect((await readdir(root)).sort()).toEqual(['rows']);
    expect(await backend.load()).toEqual({ '../../escape': 'value' });
  });

  it('a key longer than a filename is stored, because the name is a digest', async () => {
    const backend = await backendAt();
    const key = `row:${'x'.repeat(400)}`;
    await backend.put(key, 1);

    expect((await readdir(directory))[0]).toHaveLength(64 + '.json'.length);
    expect(await backend.load()).toEqual({ [key]: 1 });
  });
});

describe('FileStoreBackend — load', () => {
  it('an empty directory loads as no rows', async () => {
    const backend = await backendAt();
    expect(await backend.load()).toEqual({});
  });

  it('ignores files that are not records, so a crashed writer is not a parse error', async () => {
    const backend = await backendAt();
    await writeFile(join(directory, 'notes.txt'), 'not a record');
    await writeFile(join(directory, '.tmp-1234-1'), '{"v":1,"k":"x","value":1}');
    await writeFile(join(directory, 'abc.json'), '{"v":1,"k":"x","value":1}');
    await backend.put('row:1', true);

    expect(await backend.load()).toEqual({ 'row:1': true });
  });

  it('round-trips every JSON shape a row can hold', async () => {
    const backend = await backendAt();
    const rows: Record<string, unknown> = {
      a: null,
      b: false,
      c: 0,
      d: '',
      e: [],
      f: {},
      g: { nested: [1, 'two', null] },
    };
    for (const [key, value] of Object.entries(rows)) await backend.put(key, value);

    expect(await backend.load()).toEqual(rows);
  });

  it('refuses a record that is not JSON, rather than reading it as empty', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, recordName('a')), 'half a writ');

    const backend = await backendAt();
    await expect(backend.load()).rejects.toMatchObject({
      name: 'StoreBackendError',
      code: 'E_STORE_UNREADABLE',
      subject: join(directory, recordName('a')),
    });
  });

  it('refuses a record that is not an object', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, recordName('a')), '[1,2]');

    const backend = await backendAt();
    await expect(backend.load()).rejects.toMatchObject({ code: 'E_STORE_UNREADABLE' });
  });

  it('refuses a record with a version this build does not know', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, recordName('a')), recordText({ v: 2, k: 'a', value: 1 }));

    const backend = await backendAt();
    await expect(backend.load()).rejects.toMatchObject({ code: 'E_STORE_UNREADABLE' });
  });

  it('refuses a record whose key is not a string', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, recordName('a')), recordText({ v: 1, k: 7, value: 1 }));

    const backend = await backendAt();
    await expect(backend.load()).rejects.toMatchObject({ code: 'E_STORE_UNREADABLE' });
  });

  it('refuses a record that names no value', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, recordName('a')), recordText({ v: 1, k: 'a' }));

    const backend = await backendAt();
    await expect(backend.load()).rejects.toMatchObject({ code: 'E_STORE_UNREADABLE' });
  });

  it('refuses two files that claim one key, instead of picking one', async () => {
    await mkdir(directory, { recursive: true });
    const body = recordText({ v: 1, k: 'a', value: 1 });
    await writeFile(join(directory, recordName('a')), body);
    // A file whose name is a digest of something else, holding the same key: the
    // shape a hand-edited or restored-from-backup directory takes.
    await writeFile(join(directory, recordName('b')), body);

    const backend = await backendAt();
    await expect(backend.load()).rejects.toMatchObject({ code: 'E_STORE_UNREADABLE' });
  });
});

describe('FileStoreBackend — put and remove', () => {
  it('the last write for a key wins, and it is still one file', async () => {
    const backend = await backendAt();
    await backend.put('row:1', 1);
    await backend.put('row:1', 2);

    expect(await readdir(directory)).toEqual([recordName('row:1')]);
    expect(await backend.load()).toEqual({ 'row:1': 2 });
  });

  it('removing a row deletes its file and is idempotent', async () => {
    const backend = await backendAt();
    await backend.put('row:1', 1);
    await backend.remove('row:1');
    await backend.remove('row:1');

    expect(await readdir(directory)).toEqual([]);
    expect(await backend.load()).toEqual({});
  });

  it('refuses a value JSON cannot carry, and names the key', async () => {
    const backend = await backendAt();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    for (const value of [undefined, () => 1, 1n, cyclic]) {
      await expect(backend.put('row:1', value)).rejects.toMatchObject({
        name: 'StoreBackendError',
        code: 'E_STORE_UNENCODABLE',
        subject: 'row:1',
      });
    }
    expect(await readdir(directory)).toEqual([]);
  });

  it('a refused write leaves the row that was already there', async () => {
    const backend = await backendAt();
    await backend.put('row:1', 'kept');

    await expect(backend.put('row:1', undefined)).rejects.toThrow(StoreBackendError);
    expect(await backend.load()).toEqual({ 'row:1': 'kept' });
  });

  it('a write that cannot be renamed leaves no temporary file behind', async () => {
    const backend = await backendAt();
    // Occupy the record's name with a directory: the rename has nowhere to land.
    await mkdir(join(directory, recordName('row:1')));

    await expect(backend.put('row:1', 1)).rejects.toThrow();
    expect(await readdir(directory)).toEqual([recordName('row:1')]);
  });

  it('a row whose file cannot be removed reports the failure', async () => {
    const backend = await backendAt();
    // The record's name is occupied by a directory: `unlink` refuses, and the refusal
    // is not "already gone", so it is the caller's to see.
    await mkdir(join(directory, recordName('row:1')));

    await expect(backend.remove('row:1')).rejects.toThrow();
  });

  it('two backends over one directory do not lose each other’s keys', async () => {
    // The defect the harness backend had: read the whole file, merge one key, rewrite.
    const first = await backendAt();
    const second = await backendAt();

    await Promise.all([first.put('a', 1), second.put('b', 2)]);

    expect(await (await backendAt()).load()).toEqual({ a: 1, b: 2 });
  });
});

describe('FileStoreBackend — watch', () => {
  it('reports a row another backend wrote', async () => {
    const reader = await backendAt();
    const writer = await backendAt();
    const baseline = await reader.load();
    const seen: [string, unknown][] = [];
    reader.watch((key, value) => seen.push([key, value]), baseline);

    await writer.put('row:1', { i: 1 });
    await waitFor(() => seen.length === 1);

    expect(seen).toEqual([['row:1', { i: 1 }]]);
  });

  it('reports a deletion as undefined', async () => {
    const reader = await backendAt();
    const writer = await backendAt();
    await writer.put('row:1', 1);

    const baseline = await reader.load();
    const seen: [string, unknown][] = [];
    reader.watch((key, value) => seen.push([key, value]), baseline);
    await writer.remove('row:1');
    await waitFor(() => seen.length === 1);

    expect(seen).toEqual([['row:1', undefined]]);
  });

  it('reports a write that landed between load() and watch()', async () => {
    // The window a feed seeded by its own second read would swallow: the row is in
    // that read, so it is never a change. The caller's rows are the baseline instead,
    // which is why hydrate hands over the rows it just read.
    const reader = await backendAt();
    const writer = await backendAt();
    const baseline = await reader.load();
    await writer.put('row:1', 'written before the feed existed');

    const seen: [string, unknown][] = [];
    reader.watch((key, value) => seen.push([key, value]), baseline);
    await waitFor(() => seen.length === 1);

    expect(baseline).toEqual({});
    expect(seen).toEqual([['row:1', 'written before the feed existed']]);
  });

  it('without a baseline the feed takes its own snapshot, and follows afterwards', async () => {
    const reader = await backendAt();
    const writer = await backendAt();
    await writer.put('row:1', 'in the snapshot');

    const seen: [string, unknown][] = [];
    reader.watch((key, value) => seen.push([key, value]));
    // The snapshot is a directory read; nothing about it is reported.
    await new Promise((resolve) => setTimeout(resolve, 50));

    await writer.put('row:2', 'after the snapshot');
    await waitFor(() => seen.length === 1);

    expect(seen).toEqual([['row:2', 'after the snapshot']]);
  });

  it('does not report its own write back to the writer', async () => {
    const backend = await backendAt();
    const seen: string[] = [];
    backend.watch((key) => seen.push(key), await backend.load());

    await backend.put('row:1', 1);
    // Long enough for an inotify event to arrive and be debounced.
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(seen).toEqual([]);
  });

  it('collects a burst into one read', async () => {
    // The debounce belongs to the backend that watches: a reader left on the
    // 25 ms default can fire between two fsync-bound writes on a loaded disk,
    // and the burst then reads as two batches.
    const reader = await backendAt({ debounceMs: 1_000 });
    const writer = await backendAt();
    const seen: [string, unknown][] = [];
    reader.watch((key, value) => seen.push([key, value]), await reader.load());

    // Two writes inside one quiet window: the second event resets the timer.
    await writer.put('row:1', 1);
    await writer.put('row:1', 2);
    await waitFor(() => seen.length > 0);

    expect(seen.at(-1)).toEqual(['row:1', 2]);
    expect(seen).toHaveLength(1);
  });

  it('ignores a file that is not a record', async () => {
    const reader = await backendAt();
    const seen: string[] = [];
    reader.watch((key) => seen.push(key), await reader.load());

    await writeFile(join(directory, 'notes.txt'), 'not a record');
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(seen).toEqual([]);
  });

  it('hands one change to every subscriber', async () => {
    const reader = await backendAt();
    const writer = await backendAt();
    const baseline = await reader.load();
    const first: string[] = [];
    const second: string[] = [];
    reader.watch((key) => first.push(key), baseline);
    reader.watch((key) => second.push(key), baseline);

    await writer.put('row:1', 1);
    await waitFor(() => first.length === 1 && second.length === 1);

    expect([first, second]).toEqual([['row:1'], ['row:1']]);
  });

  it('stops when the last subscriber leaves', async () => {
    const reader = await backendAt();
    const writer = await backendAt();
    const baseline = await reader.load();
    const seen: string[] = [];
    const stopFirst = reader.watch((key) => seen.push(`first:${key}`), baseline);
    const stopSecond = reader.watch((key) => seen.push(`second:${key}`), baseline);

    stopFirst();
    expect(reader.watching).toBe(true);
    stopSecond();
    expect(reader.watching).toBe(false);

    await writer.put('row:1', 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(seen).toEqual([]);
  });

  it('a damaged record stops the feed and records why', async () => {
    const reader = await backendAt();
    const seen: string[] = [];
    reader.watch((key) => seen.push(key), await reader.load());
    await waitFor(() => reader.watching);

    // A store that could not read its own directory must not keep answering with a
    // partial view of it: it stops, and the host can decide.
    await writeFile(join(directory, recordName('a')), 'half a writ');
    await waitFor(() => reader.lastError !== null);

    expect(reader.watching).toBe(false);
    expect(reader.lastError).toBeInstanceOf(StoreBackendError);
    expect((reader.lastError as StoreBackendError).code).toBe('E_STORE_UNREADABLE');
    expect(seen).toEqual([]);
  });

  it('a directory that is already damaged stops the feed at its first read', async () => {
    const reader = await backendAt();
    await writeFile(join(directory, recordName('a')), 'half a writ');

    const seen: string[] = [];
    reader.watch((key) => seen.push(key));
    await waitFor(() => reader.lastError !== null);

    expect(reader.watching).toBe(false);
    expect((reader.lastError as StoreBackendError).code).toBe('E_STORE_UNREADABLE');
    expect(seen).toEqual([]);
  });

  it('close stops the feed without unsubscribing by hand', async () => {
    const reader = await backendAt({ debounceMs: 1_000 });
    const writer = await backendAt();
    reader.watch(() => undefined, await reader.load());
    await waitFor(() => reader.watching);

    // An event is pending when the feed closes, so the timer is cancelled rather than
    // left to fire into a stopped store.
    await writer.put('row:1', 1);
    reader.close();
    expect(reader.watching).toBe(false);
    reader.close();
  });
});

describe('FileStoreBackend — behind MirroredStore', () => {
  it('hydrates the rows another instance wrote', async () => {
    const first = new MirroredStore(new SharedStore(Symbol('first')), await backendAt());
    first.set('row:1', { i: 1 }).markWriter('1.0.0');
    await first.flush();

    const local = new SharedStore(Symbol('second'));
    const second = new MirroredStore(local, await backendAt());
    const applied = await second.hydrate();

    expect(applied).toBe(1);
    expect(second.get('row:1')).toEqual({ i: 1 });
    expect(second.failures).toEqual([]);
  });

  it('reports a refused write through the store rather than throwing from the setter', async () => {
    const backend: IStoreBackend = await backendAt();
    const store = new MirroredStore(new SharedStore(Symbol('failures')), backend);

    expect(() => store.set('row:1', 1n)).not.toThrow();
    await store.flush();

    expect(store.failures).toHaveLength(1);
    expect(store.failures[0]).toMatchObject({ operation: 'put', key: 'row:1' });
    expect((store.failures[0]!.error as StoreBackendError).code).toBe('E_STORE_UNENCODABLE');
  });

  it('a local row and the shared row agree after a flush', async () => {
    const store = new MirroredStore(new SharedStore(Symbol('agree')), await backendAt());
    store.set('row:1', 'v').delete('row:2');
    await store.flush();

    // The directory carries a stamped envelope rather than the value, so the row is read
    // back the way the product reads it: through a store over the same directory.
    const peer = new MirroredStore(new SharedStore(Symbol('agree-peer')), await backendAt());
    await peer.hydrate();

    expect(peer.get('row:1')).toBe('v');
    expect(peer.has('row:2')).toBe(false);
  });
});
