/**
 * IT-338 — the directory artefact's residuals.
 *
 * `backupArtifact.ts` decides what a backup contains, what it refuses to contain,
 * and how a restore replaces a directory. Its original suite proved the round-trip
 * and the named refusals; these cases pin the arms those refusals do not reach when
 * the filesystem is friendly: a directory read out of order, a manifest at the
 * exact size ceiling, a destination whose parents do not exist, nested manifest
 * directories whose parents the manifest forgot to list, an empty first line, the
 * truncated magic in the error text, every opened handle being closed, and a third
 * restore arriving while the second is still writing.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const control = vi.hoisted(() => ({
  reverseReaddir: false,
  trackOpens: false,
  opened: [] as { path: string; closed: number }[],
  openAttempts: [] as string[],
  gate: null as null | {
    match: (path: string) => boolean;
    reached?: () => void;
    wait: Promise<void>;
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      const result = await (actual.readdir as (...inner: unknown[]) => Promise<unknown>)(...args);
      return control.reverseReaddir && Array.isArray(result) ? [...result].reverse() : result;
    }) as typeof actual.readdir,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0]);
      control.openAttempts.push(path);
      if (control.gate && control.gate.match(path)) {
        control.gate.reached?.();
        await control.gate.wait;
      }
      const handle = await (actual.open as (...inner: unknown[]) => Promise<Awaited<ReturnType<typeof actual.open>>>)(
        ...args,
      );
      if (!control.trackOpens) return handle;
      const record = { path, closed: 0 };
      control.opened.push(record);
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === 'close') {
            return async () => {
              record.closed += 1;
              return target.close();
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof actual.open,
  };
});

import {
  ARTIFACT_MAGIC,
  ARTIFACT_VERSION,
  readDirectoryArtifact,
  restoreQueueDepth,
  writeDirectoryArtifact,
} from '../impl/backupArtifact';

const roots: string[] = [];

function scratch(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `artifact-it338-${label}-`));
  roots.push(root);
  return root;
}

beforeEach(() => {
  control.reverseReaddir = false;
  control.trackOpens = false;
  control.opened = [];
  control.openAttempts = [];
  control.gate = null;
});

afterEach(() => {
  control.gate = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('IT-338 — ordering, paths and handles', () => {
  it('sorts entries regardless of the order readdir returns them', async () => {
    const root = join(scratch('order'), 'data');
    mkdirSync(join(root, 'zeta', 'child'), { recursive: true });
    mkdirSync(join(root, 'alpha'), { recursive: true });
    writeFileSync(join(root, 'c.txt'), 'c');
    writeFileSync(join(root, 'a.txt'), 'a');
    writeFileSync(join(root, 'b.bin'), 'b');
    writeFileSync(join(root, 'alpha', 'b.txt'), 'ab');
    writeFileSync(join(root, 'zeta', 'c.txt'), 'zc');
    writeFileSync(join(root, 'zeta', 'child', 'd.txt'), 'zcd');

    control.reverseReaddir = true;
    const destination = join(scratch('order-out'), 'a.artifact');
    const capture = await writeDirectoryArtifact(root, destination);

    expect(capture.manifest.files.map((file) => file.path)).toEqual([
      'a.txt',
      'alpha/b.txt',
      'b.bin',
      'c.txt',
      'zeta/c.txt',
      'zeta/child/d.txt',
    ]);
    expect(capture.manifest.dirs).toEqual(['alpha', 'zeta', 'zeta/child']);
  });

  it('keeps a literal backslash in a file name when the platform separator is /', async () => {
    if (sep !== '/') return;
    const root = join(scratch('backslash'), 'data');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'back\\slash.txt'), 'literal');

    const destination = join(scratch('backslash-out'), 'a.artifact');
    const capture = await writeDirectoryArtifact(root, destination);
    expect(capture.manifest.files.map((file) => file.path)).toEqual(['back\\slash.txt']);

    const out = join(scratch('backslash-restore'), 'restored');
    await readDirectoryArtifact(destination, out);
    expect(readFileSync(join(out, 'back\\slash.txt'), 'utf8')).toBe('literal');
  });

  it('closes every handle it opens in both directions', async () => {
    const root = join(scratch('handles'), 'data');
    mkdirSync(join(root, 'nested'), { recursive: true });
    writeFileSync(join(root, 'one.txt'), 'one');
    writeFileSync(join(root, 'nested', 'two.txt'), 'two');

    const destination = join(scratch('handles-out'), 'a.artifact');
    control.trackOpens = true;
    await writeDirectoryArtifact(root, destination);
    const out = join(scratch('handles-restore'), 'restored');
    await readDirectoryArtifact(destination, out);

    expect(control.opened).toHaveLength(4);
    expect(control.opened.filter((entry) => entry.closed === 0)).toEqual([]);
    expect(restoreQueueDepth()).toBe(0);
  });
});

describe('IT-338 — manifest and error edges', () => {
  it('refuses an artefact whose first line is empty without calling it truncated', async () => {
    const source = join(scratch('empty-first'), 'bad.artifact');
    writeFileSync(source, `\n${JSON.stringify({ version: ARTIFACT_VERSION })}`);

    await expect(readDirectoryArtifact(source, join(scratch('empty-first-out'), 'out'))).rejects.toThrow(
      /not a directory artefact \(expected DBDIR1, found \)/,
    );
  });

  it('refuses a manifest whose line exceeds the ceiling at the exact boundary', async () => {
    const artifact = join(scratch('ceiling-out'), 'a.artifact');
    mkdirSync(join(scratch('ceiling-out')), { recursive: true });
    const manifest = { version: ARTIFACT_VERSION, dirs: [], files: [], totalBytes: 0 };
    writeFileSync(artifact, `${ARTIFACT_MAGIC}\n${JSON.stringify(manifest)}\n`);

    await expect(
      readDirectoryArtifact(artifact, join(scratch('ceiling-restore'), 'out'), { maxManifestBytes: 32 }),
    ).rejects.toThrow(/manifest is larger than 32 bytes/);
  });

  it('truncates a mismatching first line to sixteen characters in the error', async () => {
    const source = join(scratch('truncate'), 'bad.artifact');
    writeFileSync(source, `${'X'.repeat(40)}\n`);

    await expect(readDirectoryArtifact(source, join(scratch('truncate-out'), 'out'))).rejects.toThrow(
      new RegExp(`found ${'X'.repeat(16)}\\)`),
    );
    expect(restoreQueueDepth()).toBe(0);
  });

  it('creates a destination whose parents do not exist', async () => {
    const root = join(scratch('parents-src'), 'data');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'f.txt'), 'value');
    const artifact = join(scratch('parents-art'), 'a.artifact');
    await writeDirectoryArtifact(root, artifact);

    const destination = join(scratch('parents-out'), 'missing', 'parent', 'restored');
    expect(existsSync(join(scratch('parents-out'), 'missing'))).toBe(false);
    const outcome = await readDirectoryArtifact(artifact, destination);
    expect(outcome).toMatchObject({ files: 1, bytes: 5, dirs: 0 });
    expect(readFileSync(join(destination, 'f.txt'), 'utf8')).toBe('value');
  });

  it('creates nested manifest directories whose parents the manifest did not list', async () => {
    const artifact = join(scratch('nested-dirs-art'), 'a.artifact');
    mkdirSync(join(scratch('nested-dirs-art')), { recursive: true });
    const manifest = { version: ARTIFACT_VERSION, dirs: ['deep/leaf'], files: [], totalBytes: 0 };
    writeFileSync(artifact, `${ARTIFACT_MAGIC}\n${JSON.stringify(manifest)}\n`);

    const destination = join(scratch('nested-dirs-out'), 'restored');
    const outcome = await readDirectoryArtifact(artifact, destination);
    expect(outcome).toEqual({ files: 0, bytes: 0, dirs: 1 });
    expect(existsSync(join(destination, 'deep', 'leaf'))).toBe(true);
    expect(readdirSync(join(destination, 'deep'))).toEqual(['leaf']);
  });
});

describe('IT-338 — one restore at a time, third caller excluded', () => {
  it('queues a third restore behind a paused second and leaves only the last snapshot', async () => {
    const make = (label: string): string => {
      const root = join(scratch(`race-${label}`), 'data');
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, `${label}.txt`), label);
      return root;
    };
    const artifactOf = async (label: string): Promise<string> => {
      const artifact = join(scratch(`race-${label}-art`), `${label}.artifact`);
      await writeDirectoryArtifact(make(label), artifact);
      return artifact;
    };
    const firstArtifact = await artifactOf('a');
    const secondArtifact = await artifactOf('b');
    const thirdArtifact = await artifactOf('c');

    const destination = join(scratch('race-dest'), 'restored');
    let release = (): void => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => {};
    const reachedSecond = new Promise<void>((resolve) => {
      reached = resolve;
    });
    control.gate = {
      match: (path) => path === join(destination, 'b.txt'),
      reached,
      wait,
    };

    const first = readDirectoryArtifact(firstArtifact, destination);
    const second = readDirectoryArtifact(secondArtifact, destination);
    try {
      await first;
      await reachedSecond;
      const third = readDirectoryArtifact(thirdArtifact, destination);
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The second extraction is paused before it creates b.txt. The third must be
      // queued behind it rather than starting its own rm on the same directory.
      expect(control.openAttempts.filter((path) => path.endsWith(`${sep}c.txt`))).toEqual([]);
      expect(restoreQueueDepth()).toBe(1);
      release();
      await Promise.all([second, third]);
    } finally {
      release();
    }

    expect(readdirSync(destination)).toEqual(['c.txt']);
    expect(readFileSync(join(destination, 'c.txt'), 'utf8')).toBe('c');
    expect(restoreQueueDepth()).toBe(0);
  });
});
