/**
 * IT-333 — the audit store's read guard, its retention boundary, its job set and
 * the cleanup that keeps a caller's read port honest.
 *
 * Each case pins a contract the cluster's node mutation run reported as surviving:
 *
 *   - `readView` answers `{ exists: true, text: null }` when the configured reader
 *     throws — a damaged segment is still a name a reader prefers over its twin,
 *     and its bytes are unreadable rather than absent;
 *   - `pruneOlderThan(timestamp)` keeps a segment whose mtime equals the boundary;
 *   - `close()` returns with the pending-compression set empty, because the job
 *     deletes itself in `finally` before the snapshot settles;
 *   - the expiration sweeps only read names that came from the directory listing,
 *     never a placeholder injected into the candidate list.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileAuditStore, newestOpenSegment, readSegmentFromDisk, readView } from '../impl/FileAuditStore.js';

const ENTRY = {
  operation: 'LOGIN',
  actor: 'admin',
  resource: '/api/login',
  result: 'success' as const,
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'it333-audit-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('IT-333 — the audit store residuals', () => {
  it('a reader that throws leaves the view existing with no text', () => {
    const path = join(dir, 'audit-20260101-0001.ndjson');
    writeFileSync(path, 'x');

    expect(
      readView(path, false, () => {
        throw new Error('disk said no');
      }),
    ).toEqual({ exists: true, text: null });
  });

  it('keeps a closed segment whose mtime equals the prune boundary', async () => {
    const store = new FileAuditStore({ dataDir: dir, maxFileSize: 1, retentionDays: 0 });
    await store.write(ENTRY);
    await store.write(ENTRY);
    await store.close();

    const boundary = new Date(Date.UTC(2026, 0, 1));
    const segments = readdirSync(dir).filter((name) => name.endsWith('.ndjson') || name.endsWith('.ndjson.gz'));
    expect(segments.length).toBeGreaterThan(0);
    for (const name of segments) utimesSync(join(dir, name), boundary, boundary);
    // The closed segment's mtime is the boundary itself, not below it.
    expect(statSync(join(dir, segments[0]!)).mtimeMs).toBe(boundary.getTime());

    expect(await store.pruneOlderThan(boundary)).toBe(0);
    expect(readdirSync(dir).filter((name) => name.endsWith('.ndjson') || name.endsWith('.ndjson.gz'))).toEqual(
      segments,
    );
  });

  it('close returns only after the compression jobs removed themselves', async () => {
    const store = new FileAuditStore({ dataDir: dir, maxFileSize: 1, retentionDays: 0 });
    await store.write(ENTRY);
    await store.write(ENTRY);
    await store.close();

    const pending = Reflect.get(store, 'pendingCompressions') as Set<Promise<void>>;
    expect(pending.size).toBe(0);
  });

  it('the explicit prune reads only paths the directory listing produced', async () => {
    const calls: string[] = [];
    const store = new FileAuditStore({
      dataDir: dir,
      maxFileSize: 1,
      retentionDays: 0,
      segmentReader: (path, compressed) => {
        calls.push(path);
        return readSegmentFromDisk(path, compressed);
      },
    });
    await store.write(ENTRY);
    await store.write(ENTRY);
    await store.close();
    calls.length = 0;

    await store.pruneOlderThan(new Date(Date.now() + 60_000));

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((path) => path.startsWith(dir))).toBe(true);
  });

  it('the rotation sweep reads only paths the directory listing produced', async () => {
    const calls: string[] = [];
    const store = new FileAuditStore({
      dataDir: dir,
      maxFileSize: 1,
      retentionDays: 1,
      segmentReader: (path, compressed) => {
        calls.push(path);
        return readSegmentFromDisk(path, compressed);
      },
    });
    await store.write(ENTRY);
    await store.write(ENTRY);
    await store.close();

    expect(calls.every((path) => path.startsWith(dir))).toBe(true);
  });

  it('picks the newest open segment out of three candidates in any order', () => {
    const names = ['audit-20260101-0001.ndjson', 'audit-20260101-0002.ndjson', 'audit-20260101-0003.ndjson'];
    expect(newestOpenSegment(names, 'audit')).toBe('audit-20260101-0003.ndjson');
    expect(newestOpenSegment([...names].reverse(), 'audit')).toBe('audit-20260101-0003.ndjson');
  });

  it('does not attempt rotation before a segment has been claimed', async () => {
    let now = Date.UTC(2026, 0, 1);
    const store = new FileAuditStore({
      dataDir: dir,
      maxFileSize: 1,
      maxAgeMs: 1,
      clock: { now: () => now },
    });
    const internals = store as unknown as { rotate(): void };
    const original = internals.rotate.bind(store);
    let rotations = 0;
    internals.rotate = () => {
      rotations += 1;
      original();
    };
    now += 10;
    await store.write(ENTRY);
    expect(rotations).toBe(0);
    await store.close();
  });

  it('clearing the active name leaves an empty name, not a placeholder', async () => {
    const store = new FileAuditStore({ dataDir: dir });
    await store.write(ENTRY);
    const internals = store as unknown as {
      activeFilePath: string;
      releaseActiveFile(): void;
      rotate(): void;
    };
    expect(internals.activeFilePath).not.toBe('');
    internals.releaseActiveFile();
    expect(internals.activeFilePath).toBe('');
    await store.write(ENTRY);
    internals.rotate();
    expect(internals.activeFilePath).toBe('');
    await store.close();
  });

  it('a rotation whose segment vanished schedules no compression turn', async () => {
    const store = new FileAuditStore({
      dataDir: dir,
      maxFileSize: 1,
      retentionDays: 0,
      fileSystem: {
        append: () => undefined,
        syncFile: () => undefined,
        syncDirectory: () => undefined,
        needsSeparator: () => false,
      },
    });
    await store.write(ENTRY);
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
    const spy = vi.spyOn(globalThis, 'setImmediate');
    try {
      const pending = store.write(ENTRY);
      expect(spy).toHaveBeenCalledTimes(1);
      await pending;
      await store.close();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not hand an undatable segment to the reader while pruning', async () => {
    const calls: string[] = [];
    const store = new FileAuditStore({
      dataDir: dir,
      retentionDays: 0,
      segmentReader: (path, compressed) => {
        calls.push(path);
        return readSegmentFromDisk(path, compressed);
      },
    });
    await store.write(ENTRY);
    await store.close();
    const undatable = join(dir, 'audit-20200101-0002.ndjson');
    symlinkSync(join(dir, 'not-there'), undatable);
    calls.length = 0;
    expect(await store.pruneOlderThan(new Date(Date.now() + 60_000))).toBe(0);
    expect(calls).not.toContain(undatable);
  });

  it('skips an unreadable or non-array legacy export without failing the query', async () => {
    writeFileSync(join(dir, 'audit-legacy.json'), '[{"id":"x"}]');
    const unreadable = new FileAuditStore({ dataDir: dir, segmentReader: () => null });
    expect(await unreadable.query({})).toEqual([]);
    expect(await unreadable.count()).toBe(0);
    expect(await unreadable.verify()).toMatchObject({ ok: false, entries: 0, unreadable: true });

    writeFileSync(join(dir, 'audit-legacy.json'), '{"id":"not-an-array"}');
    const nonArray = new FileAuditStore({ dataDir: dir });
    expect(await nonArray.query({})).toEqual([]);
  });

  it('rotates when a segment reaches the maximum age exactly', async () => {
    let now = Date.UTC(2026, 0, 1);
    const store = new FileAuditStore({
      dataDir: dir,
      maxAgeMs: 10,
      maxFileSize: 1_000_000,
      retentionDays: 0,
      clock: { now: () => now },
    });
    await store.write(ENTRY);
    now += 10;
    await store.write(ENTRY);
    await store.close();
    expect(readdirSync(dir).filter((name) => /\.ndjson(\.gz)?$/.test(name))).toHaveLength(2);
  });

  it('a burst in one turn schedules one flush callback', async () => {
    const store = new FileAuditStore({ dataDir: dir });
    const spy = vi.spyOn(globalThis, 'setImmediate');
    try {
      const writes = [store.write(ENTRY), store.write(ENTRY), store.write(ENTRY)];
      expect(spy).toHaveBeenCalledTimes(1);
      await Promise.all(writes);
      await store.close();
    } finally {
      spy.mockRestore();
    }
  });
});
