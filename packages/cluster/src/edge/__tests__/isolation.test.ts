/**
 * The access layer's import closure, checked rather than promised.
 *
 * The whole value of a separate face process is that it depends on nothing the
 * state owner depends on: it can be built, shipped and restarted on its own
 * schedule, and a fault in the consensus implementation cannot arrive in its
 * process. A convention in a README does not hold that line — a single
 * convenience import does. So the closure is asserted here, from the source.
 *
 * The allowed set is exactly: Node built-ins, files inside this directory, and
 * `src/limits.ts` — a module with no imports whose entire content is a number
 * both layers must agree on.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const EDGE_DIR = resolve(import.meta.dirname, '..');
const SRC_DIR = resolve(EDGE_DIR, '..');

/** Modules that make up the face's runtime closure. */
const FACE_MODULES = ['framing.ts', 'errors.ts', 'config.ts', 'client.ts', 'face.ts'];

function importsOf(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  return ts.preProcessFile(source, true, true).importedFiles.map((entry) => entry.fileName);
}

describe('access-layer isolation', () => {
  it('depends only on Node built-ins, its own directory, and the shared limits module', () => {
    const offenders: string[] = [];
    for (const name of FACE_MODULES) {
      for (const specifier of importsOf(join(EDGE_DIR, name))) {
        const allowed =
          specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../limits');
        if (!allowed) offenders.push(`${name} → ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('loads nothing dynamically, which would defeat the static closure above', () => {
    const offenders: string[] = [];
    for (const name of FACE_MODULES) {
      const source = readFileSync(join(EDGE_DIR, name), 'utf8');
      // `require(` is the CommonJS escape hatch; `await import(` / `import(` is
      // the ESM one. Either can pull a module a static reader cannot see.
      if (/\brequire\s*\(/.test(source)) offenders.push(`${name} calls require()`);
      if (/\bimport\s*\(/.test(source)) offenders.push(`${name} calls import()`);
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the shared limits module free of imports', () => {
    expect(importsOf(join(SRC_DIR, 'limits.ts'))).toEqual([]);
  });

  it('ships every module of the closure through the edge barrel', () => {
    const barrel = readFileSync(join(EDGE_DIR, 'index.ts'), 'utf8');
    for (const name of ['framing', 'errors', 'config', 'client', 'face', 'host']) {
      expect(barrel).toContain(`'./${name}'`);
    }
  });

  it('has no stray source files outside the declared closure', () => {
    const files = readdirSync(EDGE_DIR).filter((name) => name.endsWith('.ts'));
    expect(files.sort()).toEqual([...FACE_MODULES, 'host.ts', 'index.ts'].sort());
  });
});
