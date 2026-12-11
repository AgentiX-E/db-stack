/**
 * One restore at a time — the destination that two restores were sharing.
 *
 * IT-264. CI found this, not a review: `Stress (concurrency)` failed
 * `Concurrent restore + prune` on a loaded runner with `expected false to be true`
 * — one of five concurrent `restoreFromSnapshot` calls reporting `success: false`
 * against a destination none of them had been told to share.
 *
 * The cause is in `extractInto`: it `rm`s the destination and then writes it, so
 * two extractions into one directory interleave. The second `rm` deletes files the
 * first is still writing, and the first then fails on a file that was there a
 * millisecond ago — with a plausible message about a missing file, which is the
 * shape of a bug that gets blamed on the disk. The unluckier interleaving leaves a
 * directory holding some of each snapshot and both calls reporting success.
 *
 * These cases assert the property rather than the message: two extractions into one
 * destination both settle, and what is on disk afterwards is exactly one of the two
 * artefacts — never a mixture. The large artefact is what makes the window real
 * without a timer or a stub: it takes long enough to write that an unsynchronized
 * second extraction lands in the middle of it every time.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDirectoryArtifact, writeDirectoryArtifact } from '../impl/backupArtifact';

const roots: string[] = [];

function scratch(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `backup-race-${label}-`));
  roots.push(root);
  return root;
}

/** A directory of `files` files, each `size` bytes, plus a marker. */
function source(label: string, files: number, size: number): string {
  const root = join(scratch(label), 'data');
  mkdirSync(root, { recursive: true });
  for (let index = 0; index < files; index += 1) {
    writeFileSync(join(root, `f-${index}.bin`), Buffer.alloc(size, label.charCodeAt(0)));
  }
  writeFileSync(join(root, 'marker.txt'), label);
  return root;
}

/** Every file under `dir`, relative to it, with its length and first byte. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) {
        out[`${path}/`] = 'dir';
        walk(path);
        continue;
      }
      const bytes = readFileSync(join(dir, path));
      out[path] = `${bytes.length}:${String.fromCharCode(bytes[0] ?? 0)}`;
    }
  };
  walk('');
  return out;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('readDirectoryArtifact — two restores, one destination', () => {
  it('settles both, and leaves one snapshot on disk rather than a mixture', async () => {
    // The big one is the window: 160 files of 64 KB takes long enough to write that
    // an unsynchronized second extraction lands in the middle of it.
    const big = source('A', 160, 64 * 1024);
    const small = source('B', 3, 16);
    const bigArtifact = join(scratch('artifact-a'), 'a.artifact');
    const smallArtifact = join(scratch('artifact-b'), 'b.artifact');
    await writeDirectoryArtifact(big, bigArtifact);
    await writeDirectoryArtifact(small, smallArtifact);

    const destination = join(scratch('destination'), 'restore');
    mkdirSync(destination, { recursive: true });

    // Started together, in this order. The order is the queue's, so the last one
    // started is the one that must be on disk afterwards.
    const first = readDirectoryArtifact(bigArtifact, destination);
    const second = readDirectoryArtifact(smallArtifact, destination);

    await expect(first).resolves.toBeDefined();
    await expect(second).resolves.toBeDefined();

    // Exactly B, file for file — not B's files beside A's, and not A's marker left
    // behind by a `rm` that ran while A was still writing.
    expect(contents(destination)).toEqual(contents(small));
  });

  it('keeps a failed extraction from poisoning the next one', async () => {
    // A destination lock that holds a rejected promise would turn one corrupt
    // artefact into a destination that can never be restored again — a failure that
    // outlives its cause is worse than the failure.
    const good = source('G', 2, 8);
    const goodArtifact = join(scratch('artifact-g'), 'g.artifact');
    await writeDirectoryArtifact(good, goodArtifact);

    const corrupt = join(scratch('artifact-c'), 'c.artifact');
    writeFileSync(corrupt, 'not an artefact at all\n');

    const destination = join(scratch('destination-2'), 'restore');
    mkdirSync(destination, { recursive: true });

    await expect(readDirectoryArtifact(corrupt, destination)).rejects.toThrow(/not a directory artefact/);
    await expect(readDirectoryArtifact(goodArtifact, destination)).resolves.toBeDefined();
    expect(contents(destination)).toEqual(contents(good));
  });
});
