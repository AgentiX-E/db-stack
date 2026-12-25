/**
 * E2E — the external consumer checklist, verified against the tree and a plain Node process.
 *
 * Acceptance criteria covered:
 *   CC-1  every declared entry point of every published package imports by name in a
 *         child process with no test transform
 *   CC-2  the consumer checklist names every published package and every entry point,
 *         so adding an export without documenting it fails this suite
 *   CC-3  published packages keep the dependency direction one-way and stay free of
 *         required database drivers outside the documented SQLite log store
 *   CC-4  every published package declares ESM, a Node floor (>=20.11), MIT and
 *         ships its README, CHANGELOG and docs tree in its files list
 *   CC-5  the checklist keeps the upgrade, tenancy and sign-off sections a consumer
 *         is expected to sign, and carries no bundled deployment packaging
 *   CC-6  the repository ships no Dockerfile, container image, chart or deployment manifest
 *
 * CC-1 is deliberately not a unit test: it runs in the E2E job after `pnpm build`,
 * and imports each specifier from the `e2e` package by name — the same path a
 * downstream repository uses. A specifier that resolves through the workspace alias
 * but not through the exports map is the defect this catches.
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const E2E_DIR = resolve(import.meta.dirname, '..');
const CHECKLIST = join(ROOT, 'docs/user-guide/consumer-checklist.md');

interface Manifest {
  name: string;
  private?: boolean;
  type?: string;
  license?: string;
  engines?: { node?: string };
  files?: string[];
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function publishedManifests(): Array<{ dir: string; manifest: Manifest }> {
  const packagesDir = join(ROOT, 'packages');
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const manifest = JSON.parse(readFileSync(join(packagesDir, entry.name, 'package.json'), 'utf8')) as Manifest;
      return { dir: entry.name, manifest };
    })
    .filter(({ manifest }) => manifest.private !== true)
    .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
}

function entrySpecifiers(manifest: Manifest): string[] {
  return Object.keys(manifest.exports ?? {})
    .filter((key) => key !== './package.json')
    .map((key) => (key === '.' ? manifest.name : `${manifest.name}/${key.replace(/^\.\//, '')}`));
}

function dependencyNames(manifest: Manifest): string[] {
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ];
}

describe('external consumer checklist', () => {
  const published = publishedManifests();

  it('CC-1: every declared entry point imports by package name in a plain Node process', () => {
    const specifiers = published.flatMap(({ manifest }) => entrySpecifiers(manifest));
    expect(specifiers.length).toBeGreaterThan(30);

    const program = `
      const specifiers = ${JSON.stringify(specifiers)};
      const failures = [];
      for (const specifier of specifiers) {
        try {
          const loaded = await import(specifier);
          if (loaded === null && specifier !== '@agentix-e/db-extension') {
            failures.push(specifier + ': module namespace is null');
          }
        } catch (error) {
          failures.push(specifier + ': ' + (error instanceof Error ? error.message : String(error)));
        }
      }
      if (failures.length > 0) {
        console.error('unreachable entry points:\\n' + failures.join('\\n'));
        process.exit(1);
      }
      console.log('ok ' + specifiers.length + ' entry points');
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
      cwd: E2E_DIR,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`ok ${specifiers.length} entry points`);
  }, 120_000);

  it('CC-2: the consumer checklist names every published package and entry point', () => {
    const text = readFileSync(CHECKLIST, 'utf8');
    const missing: string[] = [];
    for (const { manifest } of published) {
      if (!text.includes(manifest.name)) missing.push(manifest.name);
      for (const specifier of entrySpecifiers(manifest)) {
        if (!text.includes(specifier)) missing.push(specifier);
      }
    }
    expect(missing, `checklist is missing: ${missing.join(', ')}`).toEqual([]);
  });

  it('CC-3: published packages keep dependency direction one-way and carry no external database driver', () => {
    const byDir = new Map(published.map(({ dir, manifest }) => [dir, manifest]));

    expect(dependencyNames(byDir.get('node')!)).not.toContain('@agentix-e/db-cluster');
    expect(dependencyNames(byDir.get('node')!)).not.toContain('@agentix-e/db-federation');
    expect(dependencyNames(byDir.get('cluster')!)).not.toContain('@agentix-e/db-federation');
    expect(Object.keys(byDir.get('extension')!.dependencies ?? {})).toEqual([]);

    const drivers = ['pg', 'mysql', 'mysql2', 'mongodb', 'redis', 'ioredis', 'better-sqlite3'];
    for (const dir of ['node', 'federation']) {
      const manifest = byDir.get(dir)!;
      const found = Object.keys(manifest.dependencies ?? {}).filter((name) => drivers.includes(name));
      expect(found, `${manifest.name} must not require a database driver`).toEqual([]);
    }
    const cluster = byDir.get('cluster')!;
    const clusterDrivers = Object.keys(cluster.dependencies ?? {}).filter((name) => drivers.includes(name));
    expect(clusterDrivers).toEqual(['better-sqlite3']);
    const clusterOptionalDrivers = Object.keys(cluster.optionalDependencies ?? {}).filter((name) =>
      drivers.includes(name),
    );
    expect(
      clusterOptionalDrivers,
      'db-cluster must not carry a database driver, optional or required; engine I/O runs through callbacks',
    ).toEqual([]);
    expect(
      published.map(({ dir }) => dir),
      'published packages are the three engine-agnostic layers plus the type-only extension; vendor adapters stay in the private e2e fixture',
    ).toEqual(['cluster', 'extension', 'federation', 'node']);
  });

  it('CC-4: published packages declare ESM, Node floor, MIT and ship docs in the files list', () => {
    for (const { dir, manifest } of published) {
      expect(manifest.type, `${manifest.name} must be ESM`).toBe('module');
      expect(manifest.engines?.node, `${manifest.name} must pin the supported Node floor`).toBe('>=20.11');
      expect(manifest.license, `${manifest.name} must declare its licence`).toBe('MIT');
      expect(manifest.files, `${manifest.name} must list its shipped files`).toEqual(
        expect.arrayContaining(['dist', 'README.md', 'CHANGELOG.md', 'docs']),
      );
      for (const file of ['README.md', 'CHANGELOG.md', join('docs')]) {
        expect(existsSync(join(ROOT, 'packages', dir, file)), `${manifest.name} is missing ${file}`).toBe(true);
      }
    }
  });

  it('CC-5: the checklist keeps the upgrade, tenancy and sign-off sections', () => {
    const text = readFileSync(CHECKLIST, 'utf8');
    for (const heading of [
      '## 1. Resolve every published entry point by name',
      '## 2. Engine-agnostic seams',
      '## 3. Cluster and upgrade contract',
      '## 4. Federation contract',
      '## 5. Multi-tenant observability',
      '## 6. Packaging and supply chain',
      '## 7. Sign-off record',
    ]) {
      expect(text).toContain(heading);
    }
    expect(text).toContain('UPG.1..UPG.6');
    expect(text).toContain('No published export names a database engine');
    expect(text).toMatch(/\|\s*Item\s*\|\s*Evidence\s*\|\s*Owner\s*\|\s*Date\s*\|/);
    expect(text).not.toMatch(/deployment \(helm\)|helm (lint|template|upgrade|rollback)/i);
  });

  it('CC-6: the repository ships no Dockerfile, container image, chart or deployment manifest', () => {
    expect(existsSync(join(ROOT, 'deploy'))).toBe(false);
    for (const file of ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'Chart.yaml']) {
      expect(existsSync(join(ROOT, file)), `${file} must not be shipped`).toBe(false);
    }
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(Object.keys(manifest.scripts ?? {}).filter((name) => /helm|docker/i.test(name))).toEqual([]);
  });
});
