/**
 * The `IStorageBackend` conformance suite every backend can run.
 *
 * `@agentix-e/db-node` ships the port, a local filesystem backend, and this
 * suite. A host that supplies its own backend — an object store in a cloud
 * extension, a remote filesystem, an in-memory test double — runs the same
 * checks against its implementation and gets one deterministic report. The
 * suite is framework-agnostic: it returns a report rather than registering test
 * cases, so a host test file can call it from any runner.
 *
 * The contract it checks is the six methods of `IStorageBackend`:
 *   name, upload, download, list, delete, health and getUsageBytes.
 * A key is an opaque string; `list(prefix)` returns only keys starting with the
 * prefix and reports each object's size and last modification; `download` of an
 * absent key rejects; `delete` is idempotent; `upload` over an existing key
 * replaces the object whole; `getUsageBytes` answers a finite non-negative
 * number.
 *
 * @module @agentix-e/db-node/backup
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { IStorageBackend } from '../interfaces/index.js';

/** One named check in a conformance report. */
export interface StorageBackendConformanceCheck {
  readonly name: string;
  readonly ok: boolean;
  /** Why the check failed; absent when `ok` is true. */
  readonly detail?: string;
}

/** The result of running the conformance suite against one backend. */
export interface StorageBackendConformanceReport {
  /** True when every check passed. */
  readonly ok: boolean;
  readonly checks: readonly StorageBackendConformanceCheck[];
}

async function attempt(
  checks: StorageBackendConformanceCheck[],
  name: string,
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run();
    checks.push({ name, ok: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    checks.push({ name, ok: false, detail });
  }
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/**
 * Run every conformance check against `backend`.
 *
 * The suite creates a temporary directory for upload/download staging files and
 * removes it and the objects it wrote before returning. It never reads a clock
 * for a verdict: `lastModified` is checked to be a string, not to be a
 * particular date.
 */
export async function runStorageBackendConformance(backend: IStorageBackend): Promise<StorageBackendConformanceReport> {
  const checks: StorageBackendConformanceCheck[] = [];
  const stage = await mkdtemp(join(tmpdir(), 'dbstack-storage-conformance-'));
  const token = randomUUID();
  const base = `conformance/${token}`;
  const keyA = `${base}/a/one`;
  const keyB = `${base}/b/two`;
  const missingKey = `${base}/missing`;
  const sourceOne = join(stage, 'one.bin');
  const sourceTwo = join(stage, 'two.bin');
  const sourceOther = join(stage, 'other.bin');
  const downloaded = join(stage, 'downloaded.bin');
  const bodyOne = Buffer.from('db-stack storage conformance payload one\n', 'utf8');
  const bodyTwo = Buffer.from('db-stack storage conformance payload two, replaced\n', 'utf8');
  const bodyOther = Buffer.from('db-stack storage conformance payload under another prefix\n', 'utf8');

  try {
    await writeFile(sourceOne, bodyOne);
    await writeFile(sourceTwo, bodyTwo);
    await writeFile(sourceOther, bodyOther);

    await attempt(checks, 'identity', async () => {
      expect(typeof backend.name === 'string' && backend.name.length > 0, 'backend.name must be a non-empty string');
    });

    await attempt(checks, 'health', async () => {
      const health = await backend.health();
      expect(health !== null && typeof health === 'object', 'health() must answer an object');
      expect(typeof health.ok === 'boolean', 'health().ok must be a boolean');
    });

    await attempt(checks, 'upload-list-download', async () => {
      await backend.upload(sourceOne, keyA);
      const listed = await backend.list(`${base}/a/`);
      const entry = listed.find((item) => item.key === keyA);
      expect(entry !== undefined, `list() did not return uploaded key ${keyA}`);
      expect(entry!.size === bodyOne.length, `list() reported size ${String(entry!.size)}, expected ${bodyOne.length}`);
      expect(typeof entry!.lastModified === 'string', 'list() lastModified must be a string');
      await backend.download(keyA, downloaded);
      const bytes = await readFile(downloaded);
      expect(bytes.equals(bodyOne), 'downloaded bytes differ from uploaded bytes');
    });

    await attempt(checks, 'prefix-filter', async () => {
      await backend.upload(sourceOther, keyB);
      const onlyA = await backend.list(`${base}/a/`);
      expect(
        onlyA.every((item) => item.key.startsWith(`${base}/a/`)),
        'list() returned a key outside the prefix',
      );
      expect(!onlyA.some((item) => item.key === keyB), 'list() returned a key from another prefix');
      const everything = await backend.list(base);
      expect(
        everything.some((item) => item.key === keyA),
        'list() omitted keyA',
      );
      expect(
        everything.some((item) => item.key === keyB),
        'list() omitted keyB',
      );
    });

    await attempt(checks, 'overwrite', async () => {
      await backend.upload(sourceTwo, keyA);
      await backend.download(keyA, downloaded);
      const bytes = await readFile(downloaded);
      expect(bytes.equals(bodyTwo), 'overwrite did not replace the stored bytes');
    });

    await attempt(checks, 'missing-download-refused', async () => {
      let refused = false;
      try {
        await backend.download(missingKey, downloaded);
      } catch {
        refused = true;
      }
      expect(refused, 'download() of an absent key resolved instead of rejecting');
    });

    await attempt(checks, 'delete-idempotent', async () => {
      await backend.delete(keyB);
      const remaining = await backend.list(base);
      expect(!remaining.some((item) => item.key === keyB), 'delete() left the key listed');
      await backend.delete(keyB);
    });

    await attempt(checks, 'usage-bytes', async () => {
      const usage = await backend.getUsageBytes();
      expect(
        typeof usage === 'number' && Number.isFinite(usage) && usage >= 0,
        'getUsageBytes() must be finite and non-negative',
      );
    });
  } finally {
    await backend.delete(keyA).catch(() => undefined);
    await backend.delete(keyB).catch(() => undefined);
    await rm(stage, { recursive: true, force: true });
  }

  return { ok: checks.every((check) => check.ok), checks };
}
