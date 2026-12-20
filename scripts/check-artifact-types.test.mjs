/**
 * Tests for the published-artefact gate.
 *
 * The gate has one job — run `attw` and `publint` over every published package — and it
 * is the kind of gate that is trivially green when it measures nothing: a hand-kept
 * package list, a tool run in the wrong directory, or a non-zero exit absorbed by a
 * `catch` all produce "nothing to report". These cases pin the four shapes that matter:
 * the package set is derived from the tree and skips private packages, a tool that fails
 * fails the gate with the package named, a report the gate cannot parse is reported as
 * the tool's own failure rather than as a pass, and a tree with no published package is a
 * finding instead of an empty success.
 *
 * The last case runs the gate over the real repository's package set — not the tools,
 * which need a build — so a package added without wiring is caught here rather than on
 * the runner.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  judge,
  publishedPackages,
  rootOf,
  run,
  summariseAttw,
} from "./check-artifact-types.mjs";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "check-artifact-types.mjs",
);

/** A throwaway tree with the given packages and manifests. */
function tree(packages) {
  const root = mkdtempSync(join(tmpdir(), "artifact-types-"));
  mkdirSync(join(root, "packages"), { recursive: true });
  for (const [name, manifest] of Object.entries(packages)) {
    mkdirSync(join(root, "packages", name), { recursive: true });
    writeFileSync(
      join(root, "packages", name, "package.json"),
      JSON.stringify(manifest),
    );
  }
  return root;
}

/** An `exec` that answers from a table keyed by `<binary>:<dir>` and records every call. */
function fakeExec(table) {
  const calls = [];
  const exec = (binary, args) => {
    const dir = args.find((arg) => arg.startsWith("/"));
    calls.push(
      `${binary}:${dir === undefined ? "" : dir.slice(dir.lastIndexOf("/") + 1)}`,
    );
    return table[`${binary}:${dir}`] ?? { status: 0, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

test("the published set is derived from the tree, and a private package is not published", () => {
  const root = tree({
    one: { name: "@acme/one", version: "1.0.0" },
    two: { name: "@acme/two", version: "1.0.0", private: true },
    three: { name: "@acme/three", version: "2.0.0" },
  });
  try {
    assert.deepEqual(publishedPackages(root), [
      { name: "@acme/one", dir: "packages/one" },
      { name: "@acme/three", dir: "packages/three" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a published package under vendor/ is discovered with the product packages", () => {
  const root = tree({ one: { name: "@acme/one", version: "1.0.0" } });
  try {
    mkdirSync(join(root, "vendor", "raft"), { recursive: true });
    writeFileSync(
      join(root, "vendor", "raft", "package.json"),
      JSON.stringify({ name: "@acme/raft", version: "1.0.0" }),
    );
    assert.deepEqual(publishedPackages(root), [
      { name: "@acme/one", dir: "packages/one" },
      { name: "@acme/raft", dir: "vendor/raft" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("both tools run over every published package", () => {
  const root = tree({ one: { name: "@acme/one" }, two: { name: "@acme/two" } });
  const { exec, calls } = fakeExec({});
  try {
    const packages = publishedPackages(root).map((pkg) => ({
      ...pkg,
      dir: join(root, pkg.dir),
    }));
    const { checked, failures } = judge({ packages, exec });

    assert.deepEqual(failures, []);
    assert.equal(checked.length, 4);
    assert.deepEqual(calls, [
      "attw:one",
      "publint:one",
      "attw:two",
      "publint:two",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an attw failure names the kinds and the entry points it objected to", () => {
  const root = tree({ one: { name: "@acme/one" } });
  const dir = join(root, "packages", "one");
  const report = JSON.stringify({
    problems: {
      NoResolution: [
        {
          kind: "NoResolution",
          entrypoint: "./shard",
          resolutionKind: "node16-esm",
        },
      ],
      CJSResolvesToESM: [
        {
          kind: "CJSResolvesToESM",
          entrypoint: ".",
          resolutionKind: "node16-cjs",
        },
      ],
    },
  });
  const { exec } = fakeExec({
    [`attw:${dir}`]: { status: 1, stdout: report, stderr: "" },
  });
  try {
    const { failures } = judge({
      packages: [{ name: "@acme/one", dir }],
      exec,
    });

    assert.deepEqual(failures, [
      "@acme/one: attw — NoResolution, CJSResolvesToESM on ./shard, .",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an attw failure with no readable report is a failure, not a pass", () => {
  // The dangerous shape: the tool crashed, printed nothing parseable, and a gate that
  // read `problems` off an empty object would find none and call it clean.
  const root = tree({ one: { name: "@acme/one" } });
  const dir = join(root, "packages", "one");
  const { exec } = fakeExec({
    [`attw:${dir}`]: { status: 2, stdout: "Segmentation fault", stderr: "" },
  });
  try {
    const { failures } = judge({
      packages: [{ name: "@acme/one", dir }],
      exec,
    });

    assert.deepEqual(failures, [
      "@acme/one: attw — exited 2 without a readable report",
    ]);
    assert.equal(summariseAttw("not json"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a publint failure is reported with the first line that is not its own chatter", () => {
  const root = tree({ one: { name: "@acme/one" } });
  const dir = join(root, "packages", "one");
  const stdout =
    'Running publint v0.3.25 for @acme/one...\nPacking files with `pnpm pack`...\nLinting...\nError: pkg.exports["."].types is not a file\n';
  const { exec } = fakeExec({
    [`publint:${dir}`]: { status: 1, stdout, stderr: "" },
  });
  try {
    const { failures } = judge({
      packages: [{ name: "@acme/one", dir }],
      exec,
    });

    assert.deepEqual(failures, [
      '@acme/one: publint — Error: pkg.exports["."].types is not a file',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a tree with no published package is a finding rather than an empty success", () => {
  const root = tree({ hidden: { name: "@acme/hidden", private: true } });
  const written = [];
  try {
    const code = run([], {
      root,
      log: () => undefined,
      write: (line) => written.push(line),
      exec: () => ({ status: 0, stdout: "" }),
    });

    assert.equal(code, 1);
    assert.match(written.join("\n"), /no published package found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clean run prints one line naming the packages it judged", () => {
  const root = tree({ one: { name: "@acme/one" } });
  const lines = [];
  try {
    const code = run([], {
      root,
      log: (line) => lines.push(line),
      write: () => undefined,
      exec: () => ({ status: 0, stdout: "" }),
    });

    assert.equal(code, 0);
    assert.match(
      lines[0],
      /artifact-types: 2 tool runs over 1 published packages \(@acme\/one\)/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing run says what failed and answers 1, quietly when asked", () => {
  const root = tree({ one: { name: "@acme/one" } });
  const dir = join(root, "packages", "one");
  const written = [];
  try {
    const code = run(["--quiet"], {
      root,
      log: () => assert.fail("--quiet must not print the success line"),
      write: (line) => written.push(line),
      exec: (binary) =>
        binary === "publint"
          ? { status: 1, stdout: "boom\n" }
          : { status: 0, stdout: "" },
    });

    assert.equal(code, 1);
    assert.deepEqual(written, [`✗ @acme/one: publint — boom`]);
    assert.equal(dir, join(root, "packages", "one"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the real repository publishes four packages, and this gate knows all of them", () => {
  // Derived, which is the point: `packages/extension` is a published package that
  // no hand-kept list in this repository's gates had ever named, and the patched
  // Raft core now ships inside `@agentix-e/db-cluster` rather than as a fifth
  // package. The assertion is exact so a fifth package is a decision somebody
  // makes here rather than a gap nobody sees.
  assert.deepEqual(
    publishedPackages().map((pkg) => pkg.name),
    [
      "@agentix-e/db-cluster",
      "@agentix-e/db-extension",
      "@agentix-e/db-federation",
      "@agentix-e/db-node",
    ],
  );
});

test("a report that parses but names no problem is not a summary of problems", () => {
  // `attw` prints `{}` when it dies before analysis. That is not "nothing to report": the
  // exit code is what said it failed, and the summary has no kinds to name.
  const root = tree({ one: { name: "@acme/one" } });
  const dir = join(root, "packages", "one");
  const { exec } = fakeExec({
    [`attw:${dir}`]: { status: 1, stdout: "{}", stderr: "" },
  });
  try {
    const { failures } = judge({
      packages: [{ name: "@acme/one", dir }],
      exec,
    });
    assert.deepEqual(failures, [
      "@acme/one: attw — exited 1 without a readable report",
    ]);
    assert.deepEqual(summariseAttw("{}"), { kinds: [], entrypoints: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a publint failure with nothing on stdout still names the exit code", () => {
  const root = tree({ one: { name: "@acme/one" } });
  const dir = join(root, "packages", "one");
  const { exec } = fakeExec({
    [`publint:${dir}`]: { status: 2, stdout: "\n", stderr: "" },
  });
  try {
    const { failures } = judge({
      packages: [{ name: "@acme/one", dir }],
      exec,
    });
    assert.deepEqual(failures, ["@acme/one: publint — exited 2"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the tree to judge comes from --root when it is given", () => {
  assert.equal(
    rootOf(["node", "script", "--root", "/tmp/x"]),
    resolve("/tmp/x"),
  );
  assert.notEqual(rootOf(["node", "script"]), "/tmp/x");
  assert.notEqual(rootOf(["node", "script", "--root"]), resolve("--root"));
});

test("run as a process, a missing tool is a failure rather than a pass", () => {
  // The one shape a fake `exec` cannot produce: the binary is not installed. A gate that
  // treated "I could not run the tool" as "the tool had nothing to say" would be green on
  // every runner that never installed it.
  const root = tree({ one: { name: "@acme/one" } });
  try {
    const result = spawnSync(
      process.execPath,
      [SCRIPT, "--root", root, "--quiet"],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /@acme\/one: attw — .*ENOENT.* without a readable report/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
