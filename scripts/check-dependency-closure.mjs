#!/usr/bin/env node
/**
 * check-dependency-closure — cloud SDKs belong to the host extension, not the base stack.
 *
 * The base packages are host-neutral: a deployment that installs `@agentix-e/db-node`
 * must not inherit one cloud vendor's SDK in its dependency contract. Cloud-backed
 * implementations and their SDKs live in the host extension that owns credentials,
 * regions and vendor versions. This gate scans every package manifest for a declared
 * cloud-vendor dependency and every product or e2e source file for an import or
 * require of one, and fails on any hit.
 *
 * Refused vendors: `@aws-sdk/*`, `@google-cloud/*`, `@smithy/*`, `google-auth-library`.
 *
 * Usage: node scripts/check-dependency-closure.mjs [--verbose]
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import ts from "typescript";

const ROOT = resolve(import.meta.dirname, "..");

/** Vendor specifiers that belong to host extensions. */
export const CLOUD_VENDOR_PATTERNS = [
  /^@aws-sdk\//,
  /^@google-cloud\//,
  /^@smithy\//,
  /^google-auth-library$/,
];

const DEPENDENCY_FAMILIES = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
];
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".turbo",
  ".tmp",
]);

/** True when a specifier names a refused cloud vendor. */
export function isCloudVendor(specifier) {
  return CLOUD_VENDOR_PATTERNS.some((pattern) => pattern.test(specifier));
}

/** Findings for one manifest's dependency blocks. */
export function scanManifest(file, manifest) {
  const findings = [];
  for (const family of DEPENDENCY_FAMILIES) {
    const block = manifest[family];
    if (block === null || typeof block !== "object" || Array.isArray(block))
      continue;
    for (const name of Object.keys(block)) {
      if (isCloudVendor(name))
        findings.push({ file, line: 0, specifier: name, detail: family });
    }
  }
  return findings;
}

/**
 * Extract module specifiers with the TypeScript parser, so comments and string
 * literals that merely contain the word `from` are not imports.
 */
export function importSpecifiers(text, fileName = "sample.ts") {
  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const specifiers = [];
  const record = (literal) => {
    if (literal !== undefined && ts.isStringLiteral(literal)) {
      specifiers.push({
        specifier: literal.text,
        index: literal.getStart(sourceFile),
      });
    }
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      if ((isDynamicImport || isRequire) && node.arguments.length > 0) {
        record(node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers.sort((left, right) => left.index - right.index);
}

/** Findings for one source file's cloud-vendor imports. */
export function scanImports(text, file) {
  const findings = [];
  const lineOf = (index) => text.slice(0, index).split("\n").length;
  for (const { specifier, index } of importSpecifiers(text, file)) {
    if (isCloudVendor(specifier)) {
      findings.push({ file, line: lineOf(index), specifier, detail: "import" });
    }
  }
  return findings;
}

/** Source files scanned for imports: product sources and the e2e suites. */
function sourceFiles(root) {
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
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (
        !SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))
      )
        continue;
      const rel = relative(root, full).split("\\").join("/");
      const parts = rel.split("/");
      const inProductSource = rel.startsWith("packages/") && parts[2] === "src";
      const inE2e =
        rel.startsWith("e2e/tests/") || rel.startsWith("e2e/harness/");
      if (inProductSource || inE2e) files.push(full);
    }
  };
  walk(join(root, "packages"));
  walk(join(root, "e2e"));
  return files.sort();
}

/** Every manifest scanned: root and every package. */
export function manifestFiles(root) {
  const files = [join(root, "package.json")];
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return files;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = join(packagesDir, entry.name, "package.json");
    if (existsSync(manifest)) files.push(manifest);
  }
  return files.sort();
}

/** Scan a repository root for cloud-vendor declarations and imports. */
export function scanTree(root) {
  const findings = [];
  for (const file of manifestFiles(root)) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    findings.push(
      ...scanManifest(relative(root, file).split("\\").join("/"), manifest),
    );
  }
  for (const file of sourceFiles(root)) {
    findings.push(
      ...scanImports(
        readFileSync(file, "utf8"),
        relative(root, file).split("\\").join("/"),
      ),
    );
  }
  return findings.sort((left, right) =>
    left.file === right.file
      ? left.line - right.line
      : left.file < right.file
        ? -1
        : 1,
  );
}

/** Print findings and return the exit code. */
export function report(findings, { verbose = false } = {}) {
  for (const finding of findings) {
    console.error(
      `${finding.file}:${finding.line}: ${finding.detail} ${finding.specifier}`,
    );
  }
  if (findings.length === 0) {
    if (verbose)
      console.log(
        "check-dependency-closure: no cloud-vendor declaration or import in the base stack",
      );
    return 0;
  }
  console.error(
    `check-dependency-closure: ${findings.length} cloud-vendor hit(s)`,
  );
  return 1;
}

export function run(argv = process.argv.slice(2)) {
  return report(scanTree(ROOT), { verbose: argv.includes("--verbose") });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = run();
}
