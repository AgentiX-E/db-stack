#!/usr/bin/env node
/**
 * check-e2e-inventory — every acceptance suite is wired to something that runs it.
 *
 * The repository already checks that every `test:*` script is named by a workflow
 * step (rule 11 of `check-gates`). That rule says nothing about the other half of
 * the wiring, and both halves had drifted:
 *
 *   - seven files under `e2e/tests/` were named by no `test:*` script at all, so
 *     they ran only inside the whole-suite coverage job and had no dedicated CI
 *     step an operator could read or rerun;
 *   - fourteen `test:*` scripts were missing from the root `pnpm e2e` chain, so a
 *     contributor who ran `pnpm e2e` locally ran a different acceptance surface
 *     from the one CI ran.
 *
 * Both are structural and cheap to read. This gate reads them:
 *
 *   1. every `e2e/tests/**\/*.test.ts` file is named by at least one `test:*`
 *      script in `e2e/package.json`;
 *   2. every test path a `test:*` script names exists on disk (no script pointing
 *      at a deleted suite);
 *   3. every `test:*` script runs at least one test file;
 *   4. every `test:*` script is invoked by the root `e2e` script, so
 *      `pnpm e2e` and CI describe the same surface.
 *
 * Usage: node scripts/check-e2e-inventory.mjs [--verbose]
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");

/** A test path as a script spells it: `tests/<name>.test.ts`. */
const TEST_REFERENCE = /\btests\/[\w./-]+\.test\.ts\b/g;

/** One `pnpm --filter @agentix-e/db-e2e run test:<name>` invocation. */
const E2E_INVOCATION = /pnpm --filter @agentix-e\/db-e2e run (test:[\w-]+)/g;

/**
 * Every test file under a directory, relative to it and with forward slashes.
 *
 * Sorted so two runs over the same tree report findings in the same order, and
 * recursive because a suite may live in a subdirectory later without the gate
 * silently forgetting about it.
 */
export function testFiles(directory, prefix = "") {
  const found = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      found.push(
        ...testFiles(join(directory, entry.name), `${prefix}${entry.name}/`),
      );
    } else if (entry.name.endsWith(".test.ts")) {
      found.push(`${prefix}${entry.name}`);
    }
  }
  return found;
}

/** The test paths a script command names, in the order they appear. */
export function referencedFiles(command) {
  return [...String(command ?? "").matchAll(TEST_REFERENCE)].map(
    (match) => match[0],
  );
}

/**
 * Audit a tree.
 *
 * The tree is a pair of manifests and a test directory, so a test can build the
 * broken shape of each rule without copying this repository.
 *
 * @param {string} root
 * @returns {{failures: string[], notes: string[], files: string[], scripts: string[]}}
 */
export function audit(root = ROOT) {
  const e2eManifest = JSON.parse(
    readFileSync(join(root, "e2e/package.json"), "utf8"),
  );
  const rootManifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const scripts = e2eManifest.scripts ?? {};
  const suiteScripts = Object.keys(scripts)
    .filter((name) => name.startsWith("test:"))
    .sort();

  const testsDirectory = join(root, "e2e/tests");
  const files = existsSync(testsDirectory) ? testFiles(testsDirectory) : [];

  const failures = [];
  const referenced = new Set();

  for (const name of suiteScripts) {
    const paths = referencedFiles(scripts[name]);
    if (paths.length === 0) {
      failures.push(
        `e2e/package.json script '${name}' names no test file — a test:* script must run at least one suite under e2e/tests/`,
      );
      continue;
    }
    for (const path of paths) {
      if (!existsSync(join(root, "e2e", path))) {
        failures.push(
          `e2e/package.json script '${name}' names '${path}', which does not exist`,
        );
      }
      referenced.add(path.replace(/^tests\//, ""));
    }
  }

  for (const file of files) {
    if (!referenced.has(file)) {
      failures.push(
        `e2e/tests/${file} is named by no test:* script in e2e/package.json — add a script and a workflow step so it has a gate of its own`,
      );
    }
  }

  const rootE2e = rootManifest.scripts?.e2e ?? "";
  const invoked = new Set(
    [...rootE2e.matchAll(E2E_INVOCATION)].map((match) => match[1]),
  );
  for (const name of suiteScripts) {
    if (!invoked.has(name)) {
      failures.push(
        `root package.json 'e2e' script does not run '${name}' — pnpm e2e must run every test:* suite, as CI does`,
      );
    }
  }

  return {
    failures,
    notes: [
      `e2e inventory: ${files.length} test file(s), ${suiteScripts.length} test:* script(s), ${invoked.size} in the root e2e chain`,
    ],
    files,
    scripts: suiteScripts,
  };
}

/**
 * What the gate has to say, and the exit code that says it.
 *
 * The sinks are parameters so a test can drive both outcomes without intercepting
 * console output.
 *
 * @param {{failures: string[], notes: string[]}} result
 * @param {{log: (line: string) => void, error: (line: string) => void, verbose?: boolean}} options
 */
export function report(result, options) {
  const { log, error } = options;
  if (options.verbose) for (const note of result.notes) log(`ok   ${note}`);

  if (result.failures.length) {
    error(`check-e2e-inventory: ${result.failures.length} wiring problem(s)`);
    for (const failure of result.failures) error(`  ✗ ${failure}`);
    return 1;
  }

  log(
    `check-e2e-inventory: ${result.notes[0].replace(/^e2e inventory: /, "")} — every suite is wired`,
  );
  return 0;
}

export async function run(root = ROOT, options) {
  return report(audit(root), options);
}

export function isEntryPoint(entry, moduleUrl = import.meta.url) {
  return entry ? moduleUrl === pathToFileURL(entry).href : false;
}

if (isEntryPoint(process.argv[1])) {
  process.exitCode = await run(ROOT, {
    log: console.log,
    error: console.error,
    verbose: process.argv.includes("--verbose"),
  });
}
