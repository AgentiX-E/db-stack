/**
 * Tests for the dependency-closure gate.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  importSpecifiers,
  isCloudVendor,
  manifestFiles,
  report,
  run,
  scanImports,
  scanManifest,
  scanTree,
} from "./check-dependency-closure.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "check-dependency-closure.mjs");

test("every refused vendor family is recognised, including scoped packages", () => {
  for (const specifier of [
    "@aws-sdk/client-s3",
    "@aws-sdk/lib-storage",
    "@google-cloud/storage",
    "@smithy/types",
    "google-auth-library",
  ]) {
    assert.equal(isCloudVendor(specifier), true, specifier);
  }
  for (const specifier of [
    "node:fs",
    "pino",
    "@agentix-e/db-node",
    "aws-sdk",
  ]) {
    assert.equal(isCloudVendor(specifier), false, specifier);
  }
});

test("scanManifest reports cloud vendors in every dependency family", () => {
  const findings = scanManifest("packages/x/package.json", {
    dependencies: { "@aws-sdk/client-s3": "1" },
    devDependencies: { "@smithy/types": "1" },
    peerDependencies: { "@google-cloud/storage": "1" },
    optionalDependencies: { "google-auth-library": "1" },
    other: { "@aws-sdk/ignored": "1" },
  });
  assert.deepEqual(findings.map((finding) => finding.specifier).sort(), [
    "@aws-sdk/client-s3",
    "@google-cloud/storage",
    "@smithy/types",
    "google-auth-library",
  ]);
  assert.equal(scanManifest("m", { dependencies: "not-an-object" }).length, 0);
  assert.equal(scanManifest("m", { dependencies: [] }).length, 0);
});

test("importSpecifiers finds static, side-effect, dynamic and require forms", () => {
  const text = [
    'import { readFileSync } from "node:fs";',
    'import "@aws-sdk/client-s3";',
    'const a = await import("@google-cloud/storage");',
    'const b = require("@smithy/types");',
    'export { x } from "google-auth-library";',
    "const c = 'from \"@aws-sdk/not-an-import\"';",
  ].join("\n");
  const specifiers = importSpecifiers(text).map((entry) => entry.specifier);
  assert.deepEqual(specifiers, [
    "node:fs",
    "@aws-sdk/client-s3",
    "@google-cloud/storage",
    "@smithy/types",
    "google-auth-library",
  ]);
});

test("scanImports returns the one-based line of each vendor import", () => {
  const findings = scanImports(
    'clean\nimport { S3Client } from "@aws-sdk/client-s3";\nconst ok = "plain";\n',
    "a.ts",
  );
  assert.deepEqual(findings, [
    {
      file: "a.ts",
      line: 2,
      specifier: "@aws-sdk/client-s3",
      detail: "import",
    },
  ]);
  assert.deepEqual(scanImports("const x = 1;\n", "b.ts"), []);
});

test("scanTree reads manifests and source trees and skips excluded directories", () => {
  const root = mkdtempSync(join(tmpdir(), "closure-"));
  try {
    const write = (rel, body) => {
      const full = join(root, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body);
    };
    write("package.json", JSON.stringify({ devDependencies: { vitest: "1" } }));
    write(
      "packages/a/package.json",
      JSON.stringify({ dependencies: { pino: "1" } }),
    );
    write("packages/a/src/clean.ts", 'import { join } from "node:path";');
    write("packages/a/src/bad.ts", 'export { x } from "@aws-sdk/client-s3";');
    write(
      "packages/a/src/node_modules/skip.ts",
      'import "@aws-sdk/client-s3";',
    );
    write("packages/a/src/not-source.txt", 'import "@aws-sdk/client-s3";');
    write("packages/a/test/outside.ts", 'import "@aws-sdk/client-s3";');
    write(
      "e2e/tests/bad.test.ts",
      'import { S3 } from "@google-cloud/storage";',
    );
    write("e2e/other/skip.ts", 'import "@aws-sdk/client-s3";');
    write(
      "packages/a/nested/package.json",
      JSON.stringify({ dependencies: { "@aws-sdk/client-s3": "1" } }),
    );
    write(
      "packages/a/src/two.ts",
      'const a = require("@aws-sdk/client-s3");\n// gap\nconst b = require("@google-cloud/storage");\n',
    );
    write(
      "packages/a/package.json",
      JSON.stringify({
        dependencies: { "@aws-sdk/client-s3": "1", "@smithy/types": "1" },
      }),
    );
    write("packages/afile.txt", "not a package directory");
    write("packages/no-manifest/src/clean.ts", 'import "node:fs";');
    symlinkSync(
      join(root, "package.json"),
      join(root, "packages/a/src/link.ts"),
    );
    const files = manifestFiles(root).map((file) =>
      file
        .slice(root.length + 1)
        .split("\\")
        .join("/"),
    );
    assert.deepEqual(files, ["package.json", "packages/a/package.json"]);
    const findings = scanTree(root);
    assert.deepEqual(
      findings.map(
        (finding) => `${finding.file}:${finding.line}:${finding.specifier}`,
      ),
      [
        "e2e/tests/bad.test.ts:1:@google-cloud/storage",
        "packages/a/package.json:0:@aws-sdk/client-s3",
        "packages/a/package.json:0:@smithy/types",
        "packages/a/src/bad.ts:1:@aws-sdk/client-s3",
        "packages/a/src/two.ts:1:@aws-sdk/client-s3",
        "packages/a/src/two.ts:3:@google-cloud/storage",
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanTree tolerates a malformed manifest and a tree without packages", () => {
  const root = mkdtempSync(join(tmpdir(), "closure-empty-"));
  try {
    writeFileSync(join(root, "package.json"), "not json");
    assert.deepEqual(scanTree(root), []);
    const noPackages = mkdtempSync(join(tmpdir(), "closure-nopkg-"));
    try {
      assert.deepEqual(
        manifestFiles(noPackages).map((file) =>
          file.slice(noPackages.length + 1),
        ),
        ["package.json"],
      );
      assert.deepEqual(scanTree(noPackages), []);
    } finally {
      rmSync(noPackages, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("report returns 1 with findings and 0 when clean, verbose prints only when asked", () => {
  const errors = [];
  const logs = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (line) => errors.push(String(line));
  console.log = (line) => logs.push(String(line));
  try {
    assert.equal(report([], {}), 0);
    assert.equal(logs.length, 0);
    assert.equal(report([], { verbose: true }), 0);
    assert.equal(logs.length, 1);
    assert.equal(
      report([
        { file: "a.ts", line: 1, specifier: "@aws-sdk/x", detail: "import" },
      ]),
      1,
    );
    assert.equal(errors.at(-1).includes("1 cloud-vendor hit"), true);
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
});

test("the real tree is free of cloud-vendor declarations and imports", () => {
  assert.equal(run([]), 0);
  const spawned = spawnSync(process.execPath, [SCRIPT, "--verbose"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(spawned.status, 0, spawned.stderr);
  assert.match(spawned.stdout, /no cloud-vendor declaration or import/);
});
