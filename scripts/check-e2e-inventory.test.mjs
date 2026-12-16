/**
 * Tests for the e2e inventory gate.
 *
 * Each rule is exercised on a tree built for the purpose: a clean miniature, a
 * file with no script, a script pointing at a deleted suite, a script naming no
 * file at all, and a script the root `e2e` chain forgot. The last case audits
 * this repository, which is the shape that drifting wiring would actually take.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  audit,
  isEntryPoint,
  referencedFiles,
  report,
  run,
  testFiles,
} from "./check-e2e-inventory.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * A miniature workspace that satisfies every rule.
 *
 * `files` are the suites on disk, `suiteScripts` the e2e test:* commands, and
 * `rootE2e` the root chain. Each case mutates exactly one of them.
 */
function tree({
  files = ["alpha.test.ts", "beta.test.ts"],
  suiteScripts = {
    "test:alpha": "vitest run tests/alpha.test.ts",
    "test:beta": "vitest run tests/beta.test.ts",
  },
  rootE2e = "pnpm --filter @agentix-e/db-e2e run test:alpha && pnpm --filter @agentix-e/db-e2e run test:beta",
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-inventory-"));
  mkdirSync(join(dir, "e2e", "tests"), { recursive: true });
  for (const file of files) writeFileSync(join(dir, "e2e", "tests", file), "");
  writeFileSync(
    join(dir, "e2e", "package.json"),
    JSON.stringify({ scripts: suiteScripts }, null, 2),
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ scripts: { e2e: rootE2e } }, null, 2),
  );
  return dir;
}

test("testFiles lists every suite recursively and in sorted order", () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-inventory-list-"));
  try {
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "b.test.ts"), "");
    writeFileSync(join(dir, "a.test.ts"), "");
    writeFileSync(join(dir, "notes.md"), "");
    writeFileSync(join(dir, "nested", "c.test.ts"), "");

    assert.deepEqual(testFiles(dir), [
      "a.test.ts",
      "b.test.ts",
      "nested/c.test.ts",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("referencedFiles reads every test path a command names", () => {
  assert.deepEqual(
    referencedFiles(
      "vitest run tests/cdc-stream.test.ts tests/cdc-ack.test.ts",
    ),
    ["tests/cdc-stream.test.ts", "tests/cdc-ack.test.ts"],
  );
  assert.deepEqual(referencedFiles(undefined), []);
});

test("a clean tree passes with every suite wired", () => {
  const dir = tree();
  try {
    const result = audit(dir);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.files, ["alpha.test.ts", "beta.test.ts"]);
    assert.deepEqual(result.scripts, ["test:alpha", "test:beta"]);
    assert.match(
      result.notes[0],
      /2 test file\(s\), 2 test:\* script\(s\), 2 in the root/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a suite named by no script is refused by name", () => {
  const dir = tree({
    files: ["alpha.test.ts", "orphan.test.ts"],
    suiteScripts: { "test:alpha": "vitest run tests/alpha.test.ts" },
    rootE2e: "pnpm --filter @agentix-e/db-e2e run test:alpha",
  });
  try {
    const result = audit(dir);
    assert.deepEqual(result.failures, [
      "e2e/tests/orphan.test.ts is named by no test:* script in e2e/package.json — add a script and a workflow step so it has a gate of its own",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a script naming a missing suite is refused with the path", () => {
  const dir = tree({ files: ["alpha.test.ts"] });
  try {
    const result = audit(dir);
    assert.ok(
      result.failures.some((line) =>
        /script 'test:beta' names 'tests\/beta\.test\.ts', which does not exist/.test(
          line,
        ),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a test script that names no file is refused", () => {
  const dir = tree({
    files: ["alpha.test.ts"],
    suiteScripts: {
      "test:alpha": "vitest run tests/alpha.test.ts",
      "test:empty": "echo nothing",
    },
  });
  try {
    const result = audit(dir);
    assert.ok(
      result.failures.some((line) =>
        /script 'test:empty' names no test file/.test(line),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a suite missing from the root e2e chain is refused", () => {
  const dir = tree({
    rootE2e: "pnpm --filter @agentix-e/db-e2e run test:alpha",
  });
  try {
    const result = audit(dir);
    assert.deepEqual(result.failures, [
      "root package.json 'e2e' script does not run 'test:beta' — pnpm e2e must run every test:* suite, as CI does",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tree with no tests directory reports only the dangling script references", () => {
  const dir = tree({ files: [] });
  try {
    rmSync(join(dir, "e2e", "tests"), { recursive: true, force: true });
    const result = audit(dir);
    assert.deepEqual(result.files, []);
    assert.ok(result.failures.every((line) => /does not exist/.test(line)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manifests with no scripts fall back to an empty surface without throwing", () => {
  const dir = tree({ files: [], suiteScripts: {}, rootE2e: "" });
  try {
    writeFileSync(join(dir, "e2e", "package.json"), JSON.stringify({}));
    writeFileSync(join(dir, "package.json"), JSON.stringify({}));
    const result = audit(dir);
    assert.deepEqual(result.scripts, []);
    assert.deepEqual(result.failures, []);
    assert.match(
      result.notes[0],
      /0 test file\(s\), 0 test:\* script\(s\), 0 in the root/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("report prints notes only when verbose, and the verdict either way", async () => {
  const notes = [];
  const errors = [];
  const options = {
    log: (line) => notes.push(line),
    error: (line) => errors.push(line),
    verbose: true,
  };

  const clean = {
    failures: [],
    notes: [
      "e2e inventory: 2 test file(s), 2 test:* script(s), 2 in the root e2e chain",
    ],
  };
  assert.equal(report(clean, options), 0);
  assert.match(notes[0], /^ok {3}e2e inventory: /);
  assert.match(
    notes[1],
    /^check-e2e-inventory: 2 test file\(s\).* every suite is wired$/,
  );
  assert.deepEqual(errors, []);

  const quiet = [];
  assert.equal(
    report(clean, {
      log: (line) => quiet.push(line),
      error: (line) => errors.push(line),
    }),
    0,
  );
  assert.equal(quiet.length, 1);
  assert.match(quiet[0], /^check-e2e-inventory: /);

  assert.equal(report({ failures: ["broken"], notes: ["note"] }, options), 1);
  assert.ok(errors.includes("check-e2e-inventory: 1 wiring problem(s)"));
  assert.ok(errors.includes("  ✗ broken"));
});

test("run reports over a real tree, and the repository itself passes", async () => {
  const dir = tree({
    rootE2e: "pnpm --filter @agentix-e/db-e2e run test:alpha",
  });
  try {
    const errors = [];
    const code = await run(dir, {
      log: () => undefined,
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.equal(errors[0], "check-e2e-inventory: 1 wiring problem(s)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const logs = [];
  const errors = [];
  const code = await run(ROOT, {
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    verbose: true,
  });
  assert.equal(code, 0, errors.join("\n"));
  assert.match(logs[0] ?? "", /^ok {3}e2e inventory: /);
});

test("isEntryPoint compares the real module URL and treats a missing path as false", () => {
  assert.equal(isEntryPoint(undefined), false);
  assert.equal(isEntryPoint("/not/this/script.mjs"), false);
  assert.equal(
    isEntryPoint(join(ROOT, "scripts", "check-e2e-inventory.mjs")),
    true,
  );
});
