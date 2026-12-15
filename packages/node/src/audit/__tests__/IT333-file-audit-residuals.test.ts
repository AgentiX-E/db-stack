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

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileAuditStore, readSegmentFromDisk, readView } from '../impl/FileAuditStore.js';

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
});
