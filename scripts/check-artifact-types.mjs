#!/usr/bin/env node
/**
 * check-artifact-types — the published packages, judged by the tools that read them the
 * way a consumer's compiler does.
 *
 * `check-package.mjs` answers "does every declared entry point exist, import, and export
 * what the docs promise". It cannot answer the two questions that only appear on the
 * other side of `npm install`:
 *
 *   - **Are the types reachable?** A package can ship `dist/index.d.ts`, declare it in
 *     `types`, and still be unresolvable under the module setting a consumer uses — the
 *     classic shape being an ESM-only package whose `exports` has no `require`
 *     condition, which resolves in `bundler` and fails in `node16-cjs`. `attw` walks
 *     every entry point under every resolution kind and says which combinations disagree.
 *   - **Is the manifest coherent?** A `files` list that omits the file `main` names, an
 *     `exports` map with a target that does not exist, a `main` without `types` beside
 *     it: `publint` reads them the way the registry and the installer will.
 *
 * Both were run by hand and were green, which is exactly why nothing noticed when they
 * stop being: a tool nobody invokes reports nothing. This gate is that invocation, in
 * the one job that has a `dist/` to point them at.
 *
 * The verdict is the tool's exit code, not this file's opinion of the tool's output —
 * both tools encode their own policy (including which resolution kinds a package's
 * intended surface excludes), and a second implementation of that policy here would be
 * a second thing to be wrong. What this file adds is the two things the tools cannot
 * know: which packages are actually published (derived from the tree, not listed), and
 * one sentence per failure with the package it belongs to.
 *
 * Usage: node scripts/check-artifact-types.mjs [--root <dir>] [--quiet]
 *
 * `--root` exists for the gate's own test: a throwaway tree with a `package.json` and no
 * tools installed is a tree where both binaries are missing, which is the one failure shape
 * a fake `exec` cannot produce — and the shape that matters most, because "the tool was not
 * there" must never read as "the artefact was fine".
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");

/** The tools this gate runs, in the order it runs them. */
export const TOOLS = [
  {
    name: "attw",
    binary: "attw",
    // `--profile esm-only` is the package's declared intent, not a relaxation: nothing
    // here ships CommonJS, so a `require` resolution that fails is the intended answer
    // and not a defect. `--format json` keeps the report parseable, since the human
    // format prints traces of every candidate file.
    args: (dir) => ["--pack", dir, "--profile", "esm-only", "--format", "json"],
  },
  {
    name: "publint",
    binary: "publint",
    args: (dir) => [dir, "--strict"],
  },
];

/**
 * The packages that are published, derived from the tree.
 *
 * A hand-kept list is how a fourth package would ship unmeasured: the gate would keep
 * passing, and the sentence "every published package is judged" would be true of a
 * smaller set than the repository has.
 */
export function publishedPackages(root = ROOT) {
  const found = [];
  // `packages/` holds the product packages; `vendor/` holds packages whose
  // build output is carried into this repository rather than compiled here.
  // Both publish to the registry, so both are judged by the consumer's tools.
  for (const base of ["packages", "vendor"]) {
    const baseDir = join(root, base);
    if (!existsSync(baseDir)) continue;
    for (const name of readdirSync(baseDir).sort()) {
      const manifestPath = join(baseDir, name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest.private === true) continue;
      found.push({ name: manifest.name, dir: `${base}/${name}` });
    }
  }
  return found.sort((a, b) => a.dir.localeCompare(b.dir));
}

/**
 * What `attw` said, as the counts an operator needs.
 *
 * The JSON carries a `problems` object keyed by kind. When the tool fails without one —
 * a crash, an unreadable package — the caller gets `null` and reports the tool's own
 * output rather than a summary invented from nothing.
 */
export function summariseAttw(stdout) {
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return null;
  }
  const problems = payload?.problems;
  if (problems === undefined || problems === null)
    return { kinds: [], entrypoints: [] };
  const kinds = Object.keys(problems);
  const entrypoints = [
    ...new Set(
      kinds.flatMap((kind) => problems[kind].map((row) => row.entrypoint)),
    ),
  ];
  return { kinds, entrypoints };
}

/** The tree to judge: `--root` when given, the repository otherwise. */
export function rootOf(argv, fallback = ROOT) {
  const at = argv.indexOf("--root");
  return at === -1 || argv[at + 1] === undefined
    ? fallback
    : resolve(argv[at + 1]);
}

/** One line per failure, with the package and the tool that objected. */
export function judge({ packages, exec }) {
  const checked = [];
  const failures = [];

  for (const pkg of packages) {
    for (const tool of TOOLS) {
      const result = exec(tool.binary, tool.args(pkg.dir));
      if (result.status === 0) {
        checked.push(`${pkg.name}:${tool.name}`);
        continue;
      }
      if (tool.name === "attw") {
        const summary = summariseAttw(result.stdout);
        // `status === null` is `spawnSync` saying the binary is not there, which is a
        // finding about the runner rather than about the package — and it must not read as
        // a pass, which is what a check on `status !== 0` alone would do if the comparison
        // were ever written the other way round.
        const why =
          result.error === undefined
            ? `exited ${String(result.status)}`
            : result.error.message;
        const detail =
          summary === null || summary.kinds.length === 0
            ? `${why} without a readable report`
            : `${summary.kinds.join(", ")} on ${summary.entrypoints.join(", ")}`;
        failures.push(`${pkg.name}: attw — ${detail}`);
        continue;
      }
      // `spawnSync` leaves `stdout` undefined when the binary is missing, and
      // `String(undefined)` is the word "undefined" — a finding about a package that no
      // tool ever read. The output is treated as text only when it is text.
      const firstLine = String(
        typeof result.stdout === "string" ? result.stdout : "",
      )
        .split("\n")
        .map((line) => line.trim())
        .filter(
          (line) =>
            line.length > 0 &&
            !line.startsWith("Running publint") &&
            !line.startsWith("Packing files") &&
            line !== "Linting...",
        );
      failures.push(
        `${pkg.name}: publint — ${firstLine[0] ?? (result.error === undefined ? `exited ${String(result.status)}` : result.error.message)}`,
      );
    }
  }

  return { checked, failures };
}

/**
 * One pass of the gate: run both tools over every published package, say what is wrong,
 * answer with the exit code. The exec function is a parameter so the failing shapes can
 * be observed without installing a broken package.
 */
export function run(
  argv,
  { root = rootOf(argv), log = console.log, write = console.error, exec } = {},
) {
  const resolved =
    exec ??
    ((binary, args) =>
      spawnSync(join(root, "node_modules", ".bin", binary), args, {
        cwd: root,
        encoding: "utf8",
      }));

  const packages = publishedPackages(root);
  if (packages.length === 0) {
    write(
      "check-artifact-types: no published package found under packages/, so nothing was judged",
    );
    return 1;
  }

  const { checked, failures } = judge({
    packages: packages.map((pkg) => ({ ...pkg, dir: resolve(root, pkg.dir) })),
    exec: resolved,
  });

  if (failures.length > 0) {
    for (const failure of failures) write(`✗ ${failure}`);
    return 1;
  }
  if (!argv.includes("--quiet")) {
    log(
      `✓ artifact-types: ${String(checked.length)} tool runs over ${String(packages.length)} published ` +
        `packages (${packages.map((pkg) => pkg.name).join(", ")}) — every entry point resolves under the ` +
        "module settings a consumer uses, and every manifest is coherent",
    );
  }
  return 0;
}

function main() {
  // `exitCode` rather than `exit`: the report is on stdout and has to be flushed.
  process.exitCode = run(process.argv);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main();
