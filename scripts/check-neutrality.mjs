#!/usr/bin/env node
/**
 * check-neutrality — the product speaks its own vocabulary, not a consumer's.
 *
 * A general-purpose database middleware must not name one host's domain concepts.
 * The published consumer lexicon had leaked into product tests and product docs,
 * and a rename in one consumer would otherwise become a change to this repository.
 * This gate scans the product trees, the end-to-end suites and the product docs for
 * that lexicon and fails on every hit. There is no allowlist: a hit is a sentence
 * or fixture that has to be rewritten in neutral terms.
 *
 * Scanned trees: packages/<name>/src, e2e, packages/<name>/docs.
 *
 * Usage: node scripts/check-neutrality.mjs [--verbose]
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");

const TEXT_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".md",
  ".markdown",
  ".json",
  ".yml",
  ".yaml",
];
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".turbo",
  ".tmp",
]);

/** The published consumer lexicon and lifecycle markers, as one closed list. */
export const LEXICON = [
  { name: "operon", pattern: /operon/i },
  { name: "OaK", pattern: /\boak(?:_[a-z0-9_]+)?\b/i },
  { name: "OCK", pattern: /\bOCK\b/ },
  {
    name: "E_AGENT_OPTIMIZATION_FORBIDDEN",
    pattern: /E_AGENT_OPTIMIZATION_FORBIDDEN/,
  },
  {
    name: "kernel lifecycle",
    pattern: /kernel\.(?:freeze|thaw|execute|replan|approve)\b/,
  },
  { name: "frozen OaK bytes", pattern: /frozen OaK bytes/i },
  {
    name: "engine-branded federation consumer",
    pattern: /SqlVecFederationConsumer|GraphVecFederationConsumer/,
  },
  { name: "engine-branded error name", pattern: /SqlVecError/ },
  {
    name: "closed engine-type union",
    pattern: /'sqlvec'\s*\|\s*'graphvec'/,
  },
  {
    name: "legacy PG forwarding API",
    pattern:
      /\b(?:setPgPorts|getLocalPgPort|getPeerPgPorts|pgClientPool|autoForwardEnabled)\b/,
  },
  {
    name: "legacy PG forwarding seam",
    pattern: /\b(?:loadPgClientConstructor|pgClient)\b|-- @raft_forward/,
  },
];

/** True when a path is inside one of the scanned product trees. */
export function isScannedPath(relativePath) {
  const parts = relativePath.split(/[\\/]/);
  if (parts.some((part) => SKIPPED_DIRECTORIES.has(part))) return false;
  const extension = parts.at(-1)?.includes(".")
    ? `.${parts.at(-1).split(".").pop()}`
    : "";
  if (!TEXT_EXTENSIONS.includes(extension)) return false;
  if (parts[0] === "e2e") return true;
  return (
    parts[0] === "packages" &&
    parts.length >= 4 &&
    (parts[2] === "src" || parts[2] === "docs")
  );
}

/** Every scanned file under a root, sorted for a stable report. */
export function targetFiles(root) {
  const files = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(directory, entry.name);
      const rel = relative(root, full).split("\\").join("/");
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile() && isScannedPath(rel)) {
        files.push(full);
      }
    }
  };
  walk(join(root, "packages"));
  walk(join(root, "e2e"));
  return files.sort();
}

/** Findings in one text, with one-based line numbers. */
export function scanText(text, file) {
  const findings = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const entry of LEXICON) {
      if (entry.pattern.test(line)) {
        findings.push({
          file,
          line: index + 1,
          lexeme: entry.name,
          text: line.trim(),
        });
      }
    }
  }
  return findings;
}

/** Scan a repository root and return every finding. */
export function scanTree(root) {
  const findings = [];
  for (const file of targetFiles(root)) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    findings.push(
      ...scanText(text, relative(root, file).split("\\").join("/")),
    );
  }
  return findings;
}

/** Format and print findings; returns the process exit code. */
export function report(findings, { verbose = false } = {}) {
  for (const finding of findings) {
    console.error(
      `${finding.file}:${finding.line}: ${finding.lexeme}: ${finding.text.slice(0, 160)}`,
    );
  }
  if (findings.length === 0) {
    if (verbose)
      console.log(
        "check-neutrality: no consumer lexicon in product sources, tests or docs",
      );
    return 0;
  }
  console.error(`check-neutrality: ${findings.length} consumer-lexicon hit(s)`);
  return 1;
}

export function run(argv = process.argv.slice(2)) {
  const verbose = argv.includes("--verbose");
  return report(scanTree(ROOT), { verbose });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = run();
}
