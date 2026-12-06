/**
 * The access layer's import closure, checked rather than promised.
 *
 * The whole value of a separate face process is that it depends on nothing the
 * state owner depends on: it can be built, shipped and restarted on its own
 * schedule, and a fault in the consensus implementation cannot arrive in its
 * process. A convention in a README does not hold that line — a single
 * convenience import does. So the closure is asserted here, from the source.
 *
 * The allowed set for the face is exactly: Node built-ins, files inside this
 * directory, and `src/limits.ts` — a module with no imports whose entire content
 * is a number both layers must agree on.
 *
 * The command port that *does* front a Raft group is held to a different, equally
 * executable rule: its non-type imports may reach only `./errors` and the two
 * `multiraft` value objects, and those two files are asserted to import nothing
 * themselves. That is what makes "a host depends on consensus, a face does not"
 * a property of the build rather than a claim in a design note.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const EDGE_DIR = resolve(import.meta.dirname, '..');
const SRC_DIR = resolve(EDGE_DIR, '..');

/** Modules that make up the face's runtime closure. */
const FACE_MODULES = ['framing.ts', 'errors.ts', 'config.ts', 'client.ts', 'face.ts'];

/** Modules an edge barrel may ship: the face, plus the two host-side adapters. */
const EDGE_MODULES = [...FACE_MODULES, 'host.ts', 'raftGroupPort.ts', 'index.ts'];

/** Files the port is allowed to import at runtime, beyond its own directory. */
const PORT_RUNTIME_ALLOWLIST = ['../limits', '../multiraft/GroupPosition'];

/** Pure value objects the allowlist rests on; each must import nothing. */
const PURE_MODULES = ['limits.ts', 'multiraft/GroupPosition.ts'];

function importsOf(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  return ts.preProcessFile(source, true, true).importedFiles.map((entry) => entry.fileName);
}

/**
 * Imports that survive compilation.
 *
 * `ts.preProcessFile` reports every specifier, including `import type`, which is
 * erased. A closure check built on it would reject the exact pattern that keeps
 * the closure small, so the AST is read instead and type-only declarations are
 * dropped: they cost nothing at runtime and are the mechanism this file is
 * protecting.
 */
function runtimeImportsOf(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specifiers: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (statement.importClause?.isTypeOnly === true) continue;
    const { moduleSpecifier } = statement;
    if (ts.isStringLiteral(moduleSpecifier)) specifiers.push(moduleSpecifier.text);
  }
  return specifiers;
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

  it('keeps the command port off the consensus implementation at runtime', () => {
    // The port talks to a group through a structural interface and to the engine
    // through a codec, so the only runtime module it needs is the error type it
    // throws. Everything else it names is erased by the compiler.
    const offenders = runtimeImportsOf(join(EDGE_DIR, 'raftGroupPort.ts')).filter(
      (specifier) =>
        !specifier.startsWith('node:') && !specifier.startsWith('./') && !PORT_RUNTIME_ALLOWLIST.includes(specifier),
    );
    expect(offenders).toEqual([]);
  });

  it('keeps the shared pure modules free of imports', () => {
    for (const name of PURE_MODULES) {
      expect({ name, imports: importsOf(join(SRC_DIR, name)) }).toEqual({ name, imports: [] });
    }
  });

  it('ships every module of the closure through the edge barrel', () => {
    const barrel = readFileSync(join(EDGE_DIR, 'index.ts'), 'utf8');
    for (const name of ['framing', 'errors', 'config', 'client', 'face', 'host', 'raftGroupPort']) {
      expect(barrel).toContain(`'./${name}'`);
    }
  });

  it('has no stray source files outside the declared closure', () => {
    const files = readdirSync(EDGE_DIR).filter((name) => name.endsWith('.ts'));
    expect(files.sort()).toEqual([...EDGE_MODULES].sort());
  });
});
