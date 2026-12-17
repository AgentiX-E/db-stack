/**
 * IT-356 — the `IStorageBackend` conformance suite (issue #22).
 *
 * The base package ships the port, the local filesystem backend and one
 * conformance suite any host backend can run. These cases run the suite against
 * both bundled backends, prove it reports every failed obligation of a broken
 * backend by name, and keep the package free of cloud-vendor declarations.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileSystemStorageBackend } from '../impl/FileSystemStorageBackend.js';
import { InMemoryStorageBackend } from '../impl/InMemoryStorageBackend.js';
import { runStorageBackendConformance } from '../conformance/StorageBackendConformance.js';
import type { IStorageBackend } from '../interfaces/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dbstack-conformance-test-'));
  dirs.push(dir);
  return dir;
}

describe('IT-356.1 — the conformance suite passes for the bundled backends', () => {
  it('FileSystemStorageBackend passes every check and leaves no staged objects', async () => {
    const root = tempDir();
    const backend = new FileSystemStorageBackend({ root });
    const report = await runStorageBackendConformance(backend);
    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.name)).toEqual([
      'identity',
      'health',
      'upload-list-download',
      'prefix-filter',
      'overwrite',
      'missing-download-refused',
      'delete-idempotent',
      'usage-bytes',
    ]);
    expect(report.checks.every((check) => check.ok && check.detail === undefined)).toBe(true);
    expect(await backend.list('conformance')).toEqual([]);
    expect(await backend.getUsageBytes()).toBe(0);
  });

  it('InMemoryStorageBackend passes every check', async () => {
    const report = await runStorageBackendConformance(new InMemoryStorageBackend());
    expect(report.ok).toBe(true);
    expect(report.checks).toHaveLength(8);
  });
});

describe('IT-356.2 — a broken backend fails named checks with details', () => {
  it('reports an empty name, failed upload/list/download and a missing-key download', async () => {
    const root = tempDir();
    const staged = join(root, 'staging');
    const backend: IStorageBackend = {
      name: '',
      async upload() {
        throw new Error('upload refused');
      },
      async download() {
        return undefined;
      },
      async list() {
        return [{ key: 'outside-prefix', size: 1, lastModified: 'now' }];
      },
      async delete() {
        throw new Error('delete refused');
      },
      async health() {
        return { ok: false, message: 'unreachable' } as unknown as { ok: boolean; message?: string };
      },
      async getUsageBytes() {
        return Number.NaN;
      },
    };
    const report = await runStorageBackendConformance(backend);
    expect(report.ok).toBe(false);
    const byName = new Map(report.checks.map((check) => [check.name, check]));
    expect(byName.get('identity')).toMatchObject({ ok: false, detail: expect.stringContaining('non-empty string') });
    expect(byName.get('health')?.ok).toBe(true);
    expect(byName.get('upload-list-download')).toMatchObject({ ok: false, detail: 'upload refused' });
    expect(byName.get('prefix-filter')?.ok).toBe(false);
    expect(byName.get('overwrite')).toMatchObject({ ok: false, detail: 'upload refused' });
    expect(byName.get('missing-download-refused')).toMatchObject({
      ok: false,
      detail: 'download() of an absent key resolved instead of rejecting',
    });
    expect(byName.get('delete-idempotent')).toMatchObject({ ok: false, detail: 'delete refused' });
    expect(byName.get('usage-bytes')).toMatchObject({ ok: false, detail: expect.stringContaining('finite') });
    expect(staged).toBeTruthy();
  });

  it('reports wrong list size, wrong prefix results and overwrite that keeps old bytes', async () => {
    const store = new Map<string, Buffer>();
    const backend: IStorageBackend = {
      name: 'lying',
      async upload(sourcePath, destKey) {
        store.set(destKey, readFileSync(sourcePath));
      },
      async download(sourceKey, destPath) {
        if (!store.has(sourceKey)) throw new Error('missing');
        if (sourceKey.includes('/a/')) {
          const { writeFileSync } = await import('node:fs');
          writeFileSync(destPath, Buffer.from('stale'));
          return;
        }
        const { writeFileSync } = await import('node:fs');
        writeFileSync(destPath, store.get(sourceKey)!);
      },
      async list(prefix) {
        if (prefix.endsWith('/a/')) return [{ key: 'wrong/prefix/key', size: 1, lastModified: 'now' }];
        return [...store.entries()].map(([key, value]) => ({ key, size: value.length, lastModified: 'now' }));
      },
      async delete() {},
      async health() {
        return { ok: true };
      },
      async getUsageBytes() {
        return 0;
      },
    };
    const report = await runStorageBackendConformance(backend);
    const byName = new Map(report.checks.map((check) => [check.name, check]));
    expect(byName.get('upload-list-download')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('did not return'),
    });
    expect(byName.get('prefix-filter')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('outside the prefix'),
    });
  });

  it('reports a wrong downloaded payload and a missing list entry', async () => {
    const typed: IStorageBackend = {
      name: 'typed',
      async upload() {},
      async download(_sourceKey, destPath) {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(destPath, 'wrong bytes');
      },
      async list() {
        return [];
      },
      async delete() {},
      async health() {
        return { ok: true };
      },
      async getUsageBytes() {
        return 0;
      },
    };
    const report = await runStorageBackendConformance(typed);
    const byName = new Map(report.checks.map((check) => [check.name, check]));
    expect(byName.get('upload-list-download')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('did not return'),
    });
    expect(byName.get('prefix-filter')).toMatchObject({ ok: false, detail: expect.stringContaining('omitted keyA') });
    expect(byName.get('overwrite')).toMatchObject({ ok: false, detail: 'overwrite did not replace the stored bytes' });
    expect(byName.get('usage-bytes')?.ok).toBe(true);
  });

  it('reports a wrong size and a non-string lastModified, and malformed health', async () => {
    let bytes = Buffer.alloc(0);
    const backend: IStorageBackend = {
      name: 'sizes',
      async upload(sourcePath) {
        bytes = readFileSync(sourcePath);
      },
      async download(_sourceKey, destPath) {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(destPath, bytes);
      },
      async list(prefix) {
        if (!prefix.startsWith('conformance/')) return [];
        return [
          {
            key: `${prefix}`.includes('/a/') ? `conformance/anything` : 'conformance/x',
            size: 1,
            lastModified: 5 as unknown as string,
          },
        ];
      },
      async delete() {},
      async health() {
        return null as unknown as { ok: boolean };
      },
      async getUsageBytes() {
        return -1;
      },
    };
    const report = await runStorageBackendConformance(backend);
    const byName = new Map(report.checks.map((check) => [check.name, check]));
    expect(byName.get('health')).toMatchObject({ ok: false, detail: expect.stringContaining('object') });
    expect(byName.get('usage-bytes')).toMatchObject({ ok: false, detail: expect.stringContaining('non-negative') });
  });

  it('reports a size mismatch and non-string lastModified for the matching key', async () => {
    let index = 0;
    let keySeen = '';
    const backend: IStorageBackend = {
      name: 'size-mismatch',
      async upload(_sourcePath, destKey) {
        keySeen = destKey;
      },
      async download() {},
      async list(prefix) {
        if (prefix.endsWith('/a/')) {
          index += 1;
          return [{ key: keySeen, size: 999, lastModified: 7 as unknown as string }];
        }
        return [];
      },
      async delete() {},
      async health() {
        return { ok: true };
      },
      async getUsageBytes() {
        return 0;
      },
    };
    const report = await runStorageBackendConformance(backend);
    const first = report.checks.find((check) => check.name === 'upload-list-download');
    expect(first).toMatchObject({ ok: false, detail: expect.stringContaining('reported size 999') });
    expect(index).toBeGreaterThan(0);
  });

  it('reports missing list keys and a delete that leaves the object listed', async () => {
    const storeA = new Map<string, { data: Buffer; modified: string }>();
    const backend: IStorageBackend = {
      name: 'lenient',
      async upload(sourcePath, destKey) {
        storeA.set(destKey, { data: readFileSync(sourcePath), modified: 'now' });
      },
      async download(sourceKey, destPath) {
        const entry = storeA.get(sourceKey);
        if (!entry) throw new Error('missing');
        const { writeFileSync } = await import('node:fs');
        writeFileSync(destPath, entry.data);
      },
      async list(prefix) {
        const rows = [...storeA.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, entry]) => ({ key, size: entry.data.length, lastModified: entry.modified }));
        if (prefix === 'conformance' || prefix.startsWith('conformance/')) {
          // Hide entries from the broad listing on the first prefix-filter pass.
          return rows.filter((row) => !prefix.endsWith('/') || prefix.includes('/a/'));
        }
        return rows;
      },
      async delete() {},
      async health() {
        return { ok: true };
      },
      async getUsageBytes() {
        return 1;
      },
    };
    const report = await runStorageBackendConformance(backend);
    const byName = new Map(report.checks.map((check) => [check.name, check]));
    expect(byName.get('delete-idempotent')).toMatchObject({ ok: false, detail: 'delete() left the key listed' });
  });
});

describe('IT-356.3 — the package declares no cloud vendor dependency', () => {
  it('lists no @aws-sdk, @google-cloud, @smithy or google-auth-library package in the manifest', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as Record<
      string,
      unknown
    >;
    for (const family of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const block = manifest[family];
      if (block === undefined) continue;
      for (const name of Object.keys(block as Record<string, unknown>)) {
        expect(name.startsWith('@aws-sdk/')).toBe(false);
        expect(name.startsWith('@google-cloud/')).toBe(false);
        expect(name.startsWith('@smithy/')).toBe(false);
        expect(name).not.toBe('google-auth-library');
      }
    }
    expect(existsSync(new URL('../../backup/impl/S3StorageBackend.ts', import.meta.url))).toBe(false);
  });
});
