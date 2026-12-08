/**
 * A governance store that keeps one JSON file.
 *
 * ## One file, replaced in one step
 *
 * The set is written to a temporary file in the same directory, flushed, and
 * then renamed over the target. `rename` within a directory is atomic: a reader
 * — or a `SIGKILL`ed process restarting — sees either the whole previous set or
 * the whole new one, never a prefix of the new one. That is the whole reason the
 * port saves a *set* rather than a row, and this store is what makes the port's
 * promise cheap to keep.
 *
 * The flush before the rename is about power loss rather than about concurrency:
 * without it the rename can reach the disk before the bytes it names, and the
 * file that comes back is empty. With it, a power cut loses the newest
 * declaration and keeps the previous one, which is the difference between a
 * policy that is *old* and a policy that is *absent*.
 *
 * ## What it refuses
 *
 * A file that is not JSON, or is JSON but not an array, is an error at load
 * rather than an empty set. A node that started with no policies because its
 * policy file had been truncated would serve reads that the operator believed
 * were filtered — the failure would be silent, and silent in the direction of
 * leaking data.
 *
 * @module @agentix-e/db-node/governance
 */

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { GovernanceStore } from '../interfaces/types.js';

export class JsonFileStore<T> implements GovernanceStore<T> {
  private readonly path: string;

  constructor(path: string) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new Error('JsonFileStore needs a file path');
    }
    this.path = path;
  }

  async load(): Promise<readonly T[] | null> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${this.path} is not valid JSON, so the declarations it holds cannot be read`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`${this.path} must hold a JSON array of declarations, found ${typeof parsed}`);
    }
    return parsed as readonly T[];
  }

  async save(rows: readonly T[]): Promise<void> {
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    const handle = await open(temporary, 'w');
    try {
      await handle.writeFile(`${JSON.stringify(rows, null, 2)}\n`, 'utf8');
      await handle.sync();
    } catch (error) {
      await handle.close();
      await discard(temporary);
      throw error;
    }
    await handle.close();
    try {
      await rename(temporary, this.path);
    } catch (error) {
      await discard(temporary);
      throw error;
    }
  }
}

/**
 * Remove a temporary file whose write failed.
 *
 * A failure here is not reported: the caller is already receiving the failure
 * that caused it, and replacing that with "could not delete a temporary file"
 * would hide the reason the save did not happen.
 */
async function discard(path: string): Promise<void> {
  await rm(path, { force: true }).catch(() => undefined);
}
