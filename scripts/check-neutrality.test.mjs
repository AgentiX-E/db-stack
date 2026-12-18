/**
 * Tests for the neutrality gate.
 *
 * The gate fails on a published consumer lexicon in product sources, tests and
 * docs. These cases pin each lexeme, the scanned trees and skipped directories,
 * the one-based line report and the CLI exit code, and assert the real tree is
 * clean.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  LEXICON,
  isScannedPath,
  report,
  run,
  scanText,
  scanTree,
  targetFiles,
} from "./check-neutrality.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "check-neutrality.mjs");

test("every published lexeme is detected on its line", () => {
  const lines = [
    "clean line",
    "// Operon integration is not product vocabulary",
    "const name = 'OaK payload';",
    "const schema = OAK_SCHEMA;",
    "const token = OCK;",
    "const code = 'E_AGENT_OPTIMIZATION_FORBIDDEN';",
    "const operation = 'kernel.freeze';",
    "const operation = 'kernel.thaw';",
    "const operation = 'kernel.execute';",
    "const operation = 'kernel.replan';",
    "const operation = 'kernel.approve';",
    "const payload = Buffer.from('frozen OaK bytes');",
    "export class SqlVecFederationConsumer {}",
    "export class GraphVecFederationConsumer {}",
    "export class SqlVecError extends Error {}",
    "export type EngineType = 'sqlvec' | 'graphvec' | 'custom';",
    "manager.setPgPorts(5432, { 9: 6000 });",
    "const loader = loadPgClientConstructor();",
  ].join("\n");
  const findings = scanText(lines, "sample.ts");
  const found = new Set(findings.map((finding) => finding.lexeme));
  for (const entry of LEXICON)
    assert.equal(found.has(entry.name), true, entry.name);
  assert.equal(
    findings.some((finding) => finding.line === 1),
    false,
  );
  assert.equal(
    findings.find((finding) => finding.text.includes("kernel.freeze"))?.line,
    7,
  );
});

test("neutral words, OS kernel prose and unrelated identifiers are not findings", () => {
  const text = [
    "// the local kernel reached through a MOCK transport",
    "const record = { operation: 'record.store', resource: 'record/1' };",
    "// the blocking lock and the oak-free vocabulary",
  ].join("\n");
  const findings = scanText(text, "clean.ts");
  assert.deepEqual(
    findings.filter((finding) => !finding.text.includes("oak")),
    [],
  );
});

test("scan path rules cover product trees, e2e and docs only", () => {
  assert.equal(isScannedPath("packages/node/src/a.ts"), true);
  assert.equal(isScannedPath("packages/node/docs/api/a.md"), true);
  assert.equal(isScannedPath("e2e/tests/a.ts"), true);
  assert.equal(isScannedPath("e2e/harness/a.mjs"), true);
  assert.equal(isScannedPath("packages/node/dist/a.ts"), false);
  assert.equal(isScannedPath("packages/node/node_modules/a.ts"), false);
  assert.equal(isScannedPath("packages/node/coverage/a.ts"), false);
  assert.equal(isScannedPath("packages/node/README.md"), false);
  assert.equal(isScannedPath("packages/node/src/image.bin"), false);
  assert.equal(isScannedPath("scripts/a.mjs"), false);
  assert.equal(isScannedPath("packages/node/src"), false);
  assert.equal(isScannedPath("packages/node"), false);
});

test("targetFiles walks the scanned trees deterministically and skips excluded directories", () => {
  const root = mkdtempSync(join(tmpdir(), "neutrality-"));
  try {
    const files = [
      "packages/node/src/b.ts",
      "packages/node/src/a.ts",
      "packages/node/docs/page.md",
      "packages/node/src/node_modules/skip.ts",
      "packages/node/src/dist/skip.ts",
      "packages/node/src/coverage/skip.ts",
      "packages/node/other/skip.ts",
      "e2e/tests/c.ts",
      "e2e/assets/skip.bin",
    ];
    for (const rel of files) {
      const full = join(root, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "clean\n");
    }
    const found = targetFiles(root).map((full) =>
      full
        .slice(root.length + 1)
        .split("\\")
        .join("/"),
    );
    assert.deepEqual(found, [
      "e2e/tests/c.ts",
      "packages/node/docs/page.md",
      "packages/node/src/a.ts",
      "packages/node/src/b.ts",
    ]);
    assert.deepEqual(scanTree(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanTree reports the relative file and line for a hit", () => {
  const root = mkdtempSync(join(tmpdir(), "neutrality-hit-"));
  try {
    const full = join(root, "packages", "node", "src", "bad.ts");
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, "clean\n// mentions operon here\n");
    const findings = scanTree(root);
    assert.equal(findings.length, 1);
    assert.deepEqual(
      {
        file: findings[0].file,
        line: findings[0].line,
        lexeme: findings[0].lexeme,
      },
      { file: "packages/node/src/bad.ts", line: 2, lexeme: "operon" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("report returns 1 with findings and 0 when clean, verbose prints only when asked", () => {
  const errors = [];
  const originalError = console.error;
  const logs = [];
  const originalLog = console.log;
  console.error = (line) => errors.push(String(line));
  console.log = (line) => logs.push(String(line));
  try {
    assert.equal(report([], {}), 0);
    assert.equal(logs.length, 0);
    assert.equal(report([], { verbose: true }), 0);
    assert.equal(logs.length, 1);
    const finding = { file: "a.ts", line: 1, lexeme: "operon", text: "operon" };
    assert.equal(report([finding]), 1);
    assert.equal(errors.at(-1).includes("1 consumer-lexicon hit"), true);
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
});

test("the real tree is clean and the CLI exits zero", () => {
  assert.equal(run([]), 0);
  const spawned = spawnSync(process.execPath, [SCRIPT, "--verbose"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(spawned.status, 0, spawned.stderr);
  assert.match(spawned.stdout, /no consumer lexicon/);
});
