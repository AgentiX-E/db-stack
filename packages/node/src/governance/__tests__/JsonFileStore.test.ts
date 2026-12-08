/**
 * The file store, against a real file system.
 *
 * No fake: the properties this store claims are properties of `rename`, of
 * `fsync` and of what `readFile` does when the file is absent, and a fake would
 * only assert what this file already believes. Every case below leaves a real
 * file in a temporary directory and reads it back.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { JsonFileStore } from '../impl/JsonFileStore.js';

const root = mkdtempSync(join(tmpdir(), 'governance-store-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
function pathFor(name: string): string {
  counter += 1;
  return join(root, `${counter}-${name}`);
}

describe('a set of declarations on disk', () => {
  it('AC-G1: an absent file is null, not an empty set', async () => {
    const store = new JsonFileStore<{ scope: string }>(pathFor('absent.json'));
    // `null` and `[]` are different answers: a fresh node versus an operator who
    // removed every declaration. A store that conflated them would let a lost
    // file read as "nothing is declared", which is the wrong way to be wrong.
    expect(await store.load()).toBeNull();
  });

  it('AC-G2: what was saved is what comes back, byte for byte', async () => {
    const path = pathFor('round-trip.json');
    const store = new JsonFileStore<{ scope: string; limits: { rows: number } }>(path);
    const rows = [
      { scope: 'tenant-a', limits: { rows: 10 } },
      { scope: 'tenant-a/b', limits: { rows: 4 } },
    ];

    await store.save(rows);

    expect(await store.load()).toEqual(rows);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(rows);
  });

  it('AC-G3: a save replaces the previous set and leaves no temporary file behind', async () => {
    const path = pathFor('replace.json');
    const store = new JsonFileStore<{ name: string }>(path);

    await store.save([{ name: 'first' }]);
    await store.save([{ name: 'second' }, { name: 'third' }]);

    expect(await store.load()).toEqual([{ name: 'second' }, { name: 'third' }]);
    expect(readdirSync(dirname(path)).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('AC-G4: a save creates the directory it was pointed at', async () => {
    const path = join(pathFor('deep'), 'a', 'b', 'declarations.json');
    const store = new JsonFileStore<string>(path);

    await store.save(['one']);

    expect(await store.load()).toEqual(['one']);
  });

  it('AC-G5: a file that is not JSON is refused, naming the file', async () => {
    const path = pathFor('broken.json');
    writeFileSync(path, '{not json');
    const store = new JsonFileStore<string>(path);

    // An empty set would be the quiet failure: the node would start with no
    // policies and serve reads the operator believed were filtered.
    await expect(store.load()).rejects.toThrow(path);
  });

  it('AC-G6: JSON that is not an array is refused rather than read as one row', async () => {
    const path = pathFor('object.json');
    writeFileSync(path, '{"scope":"tenant-a"}');
    const store = new JsonFileStore<string>(path);

    await expect(store.load()).rejects.toThrow(/JSON array/);
  });

  it('AC-G7: a payload that cannot be written leaves the previous set whole', async () => {
    const path = pathFor('unserialisable.json');
    const store = new JsonFileStore<Record<string, unknown>>(path);
    await store.save([{ name: 'kept' }]);

    // `JSON.stringify` throws on a BigInt. Written in place, the file would be
    // truncated to whatever had been flushed at that point; written through a
    // temporary and a rename, the previous set is still the one on disk.
    await expect(store.save([{ name: 'kept' }, { name: 1n }])).rejects.toThrow(/BigInt/);

    expect(await store.load()).toEqual([{ name: 'kept' }]);
    expect(readdirSync(dirname(path)).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('AC-G8: a target that cannot be replaced is refused and leaves no temporary file', async () => {
    const path = pathFor('target-is-a-directory.json');
    mkdirSync(path);
    writeFileSync(join(path, 'occupied'), 'x');
    const store = new JsonFileStore<string>(path);

    // `rename` onto a non-empty directory fails. The failure is the point: the
    // caller must learn that the declaration did not land, and the process must
    // not accumulate a `.tmp` file every time it happens.
    await expect(store.save(['unreachable'])).rejects.toThrow();
    expect(readdirSync(dirname(path)).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('AC-G8b: a path that cannot be read is an error, not an empty set', async () => {
    const path = pathFor('a-directory.json');
    mkdirSync(path);
    const store = new JsonFileStore<string>(path);

    // Only `ENOENT` means "nothing was ever stored". A path that is a directory
    // is a deployment mistake, and answering it with an empty set would start a
    // node with no policies and never mention why.
    await expect(store.load()).rejects.toThrow();
  });

  it('AC-G9: an empty path is refused at construction', () => {
    expect(() => new JsonFileStore('')).toThrow(/file path/);
  });
});
