#!/usr/bin/env node
/**
 * check-host-coupling — the tenancy primitive is host-free and explicit.
 *
 * Issue #24 removes the last host-specific tenancy compatibility surface: the
 * host vocabulary module, the host-default wrapper module and their re-export
 * from the auth barrel. This gate makes that state structural rather than a
 * memory, so a host resource literal or a default-vocabulary wrapper cannot
 * land silently again:
 *
 *   R1  primitive identity files contain no host resource literal or host table;
 *   R2  exported validation/decision functions carry no default parameter and
 *       the explicit-vocabulary functions declare `vocabulary: TenancyVocabulary`
 *       first;
 *   R3  neutral primitives import only the neutral condition language;
 *   R4  the removed compatibility modules are absent and unreachable from every
 *       source import/export under packages/;
 *   R5  manifest and neutrality closure: the auth export points at a barrel that
 *       exposes TenancyVocabulary, the manifest names no removed module, and the
 *       neutrality gate's scan set covers the primitive files;
 *   R6  the gate is registered in the root package manifest;
 *   R7  it is wired into `pnpm verify`, `preflight` and CI.
 *
 * Usage: node scripts/check-host-coupling.mjs [--root <dir>] [--verbose]
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

import { isScannedPath as neutralityScans } from "./check-neutrality.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/** The neutral primitive files owned by the tenancy seam. */
export const PRIMITIVE_FILES = [
  "packages/node/src/auth/identity/TenancyVocabulary.ts",
  "packages/node/src/auth/identity/ConditionLanguage.ts",
  "packages/node/src/auth/identity/Catalog.ts",
  "packages/node/src/auth/identity/AccessContext.ts",
];

/** The compatibility modules issue #24 removed. */
export const REMOVED_COMPATIBILITY_FILES = [
  "packages/node/src/auth/identity/LegacyHostVocabulary.ts",
  "packages/node/src/auth/identity/StandardTenancy.ts",
];

/** The validation and decision exports that take an explicit vocabulary first. */
export const EXPLICIT_VOCABULARY_EXPORTS = [
  "validateResourceAttributesWith",
  "validateRoleOperationsWith",
  "validateConditionWith",
  "validateBindingWith",
  "checkTenancyAccessWith",
];

const HOST_LITERAL = /novadb/i;
const HOST_TABLE_EXPORT =
  /\bSTANDARD_(?:VOCABULARY|RESOURCE_TYPES|OPERATIONS|TENANCY)\b/;
const COMPATIBILITY_MODULE =
  /(?:LegacyHostVocabulary|StandardTenancy)(?:\.js)?$/;
const COMPATIBILITY_IMPORT =
  /\b(?:from|import)\s*\(?\s*['"][^'"]*(?:LegacyHostVocabulary|StandardTenancy)(?:\.js)?['"]/;
const SKIPPED = new Set(["node_modules", "dist", "coverage", ".turbo"]);

/** One neutral-primitive finding. */
function finding(rule, file, line, message) {
  return { rule, file, line, message };
}

function readIfPresent(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function hasModifier(node, kind) {
  return (node.modifiers ?? []).some((modifier) => modifier.kind === kind);
}

function isExported(node) {
  return hasModifier(node, ts.SyntaxKind.ExportKeyword);
}

function collectFunctionLike(sourceFile) {
  const functions = [];
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && isExported(node)) {
      functions.push({ name: node.name?.getText(sourceFile), node });
    }
    if (ts.isVariableStatement(node) && isExported(node)) {
      for (const declaration of node.declarationList.declarations) {
        const initializer = declaration.initializer;
        if (
          initializer &&
          (ts.isArrowFunction(initializer) ||
            ts.isFunctionExpression(initializer))
        ) {
          functions.push({
            name: declaration.name.getText(sourceFile),
            node: initializer,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return functions;
}

/**
 * R1 — primitive identity files carry no host literal and no host table export.
 *
 * A comment is scanned too: the primitive's prose is part of what a host reads
 * to learn that no resource type is built in.
 */
export function checkHostFreePrimitives(root) {
  const findings = [];
  for (const file of PRIMITIVE_FILES) {
    const text = readIfPresent(join(root, file));
    if (text === null) {
      findings.push(
        finding("R1", file, 1, "neutral primitive file is missing"),
      );
      continue;
    }
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (HOST_LITERAL.test(line) || HOST_TABLE_EXPORT.test(line)) {
        findings.push(
          finding(
            "R1",
            file,
            index + 1,
            "host resource literal or host table in a neutral primitive",
          ),
        );
      }
    }
  }
  return findings;
}

/**
 * R2 — exported validation/decision functions take an explicit vocabulary.
 *
 * The explicit functions must declare `vocabulary: TenancyVocabulary` first and
 * no exported function may carry a default parameter value.
 */
export function checkExplicitVocabularyExports(root) {
  const findings = [];
  const expected = new Set(EXPLICIT_VOCABULARY_EXPORTS);
  const seen = new Set();
  for (const file of PRIMITIVE_FILES) {
    const text = readIfPresent(join(root, file));
    if (text === null) continue;
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const { name, node } of collectFunctionLike(sourceFile)) {
      for (const parameter of node.parameters) {
        const parameterName = parameter.name.getText(sourceFile);
        const parameterType = parameter.type?.getText(sourceFile) ?? "";
        const initializer = parameter.initializer?.getText(sourceFile) ?? "";
        const hostDefault =
          /vocab/i.test(parameterName) ||
          parameterType.includes("TenancyVocabulary") ||
          HOST_LITERAL.test(initializer) ||
          HOST_TABLE_EXPORT.test(initializer);
        if (parameter.initializer !== undefined && hostDefault) {
          findings.push(
            finding(
              "R2",
              file,
              sourceFile.getLineAndCharacterOfPosition(
                parameter.getStart(sourceFile),
              ).line + 1,
              `export ${name ?? "<anonymous>"} has a default host vocabulary parameter`,
            ),
          );
        }
      }
      if (expected.has(name)) {
        seen.add(name);
        const first = node.parameters[0];
        const typeText = first?.type?.getText(sourceFile) ?? "";
        if (!first || first.name.getText(sourceFile) !== "vocabulary") {
          findings.push(
            finding(
              "R2",
              file,
              1,
              `${name} must declare vocabulary as its first parameter`,
            ),
          );
        } else if (!typeText.includes("TenancyVocabulary")) {
          findings.push(
            finding(
              "R2",
              file,
              1,
              `${name} vocabulary parameter must be typed TenancyVocabulary`,
            ),
          );
        }
      }
    }
  }
  for (const name of EXPLICIT_VOCABULARY_EXPORTS) {
    if (!seen.has(name)) {
      findings.push(
        finding(
          "R2",
          PRIMITIVE_FILES[0],
          1,
          `explicit-vocabulary export ${name} is missing`,
        ),
      );
    }
  }
  return findings;
}

/**
 * R3 — a neutral primitive imports only the neutral condition language.
 *
 * The allowed set is per file: TenancyVocabulary owns the dependency on
 * ConditionLanguage and nothing else; the other primitives import nothing.
 */
export function checkNeutralImports(root) {
  const findings = [];
  for (const file of PRIMITIVE_FILES) {
    const text = readIfPresent(join(root, file));
    if (text === null) continue;
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const allowed =
      file === PRIMITIVE_FILES[0]
        ? new Set(["./ConditionLanguage.js"])
        : new Set();
    const inspect = (specifier) => {
      if (allowed.has(specifier)) return;
      findings.push(
        finding(
          "R3",
          file,
          1,
          `neutral primitive imports ${specifier}${COMPATIBILITY_MODULE.test(specifier) ? " (host compatibility module)" : ""}`,
        ),
      );
    };
    for (const statement of sourceFile.statements) {
      if (
        (ts.isImportDeclaration(statement) ||
          ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        inspect(statement.moduleSpecifier.text);
      }
    }
  }
  return findings;
}

/** Every TypeScript source under a repository's packages tree. */
export function packageSourceFiles(root) {
  const files = [];
  const walk = (directory) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        files.push(full);
      }
    }
  };
  walk(join(root, "packages"));
  return files.sort();
}

/**
 * R4 — compatibility modules are gone and unreachable.
 *
 * Reachability is import/export syntax, not prose: a test naming the removed
 * file in an assertion is not a dependency.
 */
export function checkCompatibilityRemoval(root) {
  const findings = [];
  for (const file of REMOVED_COMPATIBILITY_FILES) {
    if (existsSync(join(root, file))) {
      findings.push(
        finding("R4", file, 1, "removed compatibility module is present"),
      );
    }
  }
  for (const absolute of packageSourceFiles(root)) {
    const file = relative(root, absolute).split("\\").join("/");
    const text = readIfPresent(absolute);
    if (text === null) continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (COMPATIBILITY_IMPORT.test(lines[index])) {
        findings.push(
          finding(
            "R4",
            file,
            index + 1,
            "import or export still reaches a removed compatibility module",
          ),
        );
      }
    }
  }
  return findings;
}

/**
 * R5 — manifest, barrel and neutrality closure.
 *
 * The package export points at the auth barrel; the barrel exposes the
 * primitive and names no compatibility module; and the neutrality gate's scan
 * set includes the primitive file so both gates cover the same ident
 */
export function checkManifestNeutralityClosure(root, deps = {}) {
  const scans = deps.isScannedPath ?? neutralityScans;
  const findings = [];
  const manifestPath = join(root, "packages/node/package.json");
  const manifestText = readIfPresent(manifestPath);
  if (manifestText === null) {
    findings.push(
      finding(
        "R5",
        "packages/node/package.json",
        1,
        "package manifest is missing",
      ),
    );
  } else {
    let manifest;
    try {
      manifest = JSON.parse(manifestText);
    } catch {
      manifest = undefined;
    }
    const authExport = manifest?.exports?.["./auth"];
    const target = authExport?.["import"] ?? authExport?.default ?? authExport;
    if (target !== "./dist/auth/index.js") {
      findings.push(
        finding(
          "R5",
          "packages/node/package.json",
          1,
          "auth export must target ./dist/auth/index.js",
        ),
      );
    }
    for (const removed of REMOVED_COMPATIBILITY_FILES) {
      const base = removed.split("/").at(-1);
      const name = base.replace(/\.ts$/, "");
      if (manifestText.includes(name)) {
        findings.push(
          finding(
            "R5",
            "packages/node/package.json",
            1,
            `manifest names removed compatibility module ${base}`,
          ),
        );
      }
    }
  }
  const barrelFile = "packages/node/src/auth/index.ts";
  const barrel = readIfPresent(join(root, barrelFile));
  if (barrel === null) {
    findings.push(finding("R5", barrelFile, 1, "auth barrel is missing"));
  } else {
    if (
      !/export\s+\*\s+from\s+['"]\.\/identity\/TenancyVocabulary\.js['"]/.test(
        barrel,
      )
    ) {
      findings.push(
        finding(
          "R5",
          barrelFile,
          1,
          "auth barrel must export ./identity/TenancyVocabulary.js",
        ),
      );
    }
    if (/StandardTenancy|LegacyHostVocabulary/.test(barrel)) {
      findings.push(
        finding(
          "R5",
          barrelFile,
          1,
          "auth barrel names a removed compatibility module",
        ),
      );
    }
  }
  if (!scans(PRIMITIVE_FILES[0])) {
    findings.push(
      finding(
        "R5",
        PRIMITIVE_FILES[0],
        1,
        "the neutrality gate does not scan the neutral primitive",
      ),
    );
  }
  return findings;
}

function readRootManifest(root) {
  const text = readIfPresent(join(root, "package.json"));
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** R6 — the gate is a named script in the root manifest. */
export function checkGateRegistration(root) {
  const manifest = readRootManifest(root);
  const script = manifest?.scripts?.["check:host-coupling"];
  if (
    typeof script !== "string" ||
    !script.includes("scripts/check-host-coupling.mjs")
  ) {
    return [
      finding(
        "R6",
        "package.json",
        1,
        "check:host-coupling script must run scripts/check-host-coupling.mjs",
      ),
    ];
  }
  return [];
}

/**
 * R7 — the gate is wired into verify, preflight and CI.
 *
 * A gate on none of those three paths is a script that prints a sentence.
 */
export function checkGateWiring(root) {
  const findings = [];
  const manifest = readRootManifest(root);
  const verify = manifest?.scripts?.verify;
  if (
    typeof verify !== "string" ||
    !verify.includes("pnpm check:host-coupling")
  ) {
    findings.push(
      finding(
        "R7",
        "package.json",
        1,
        "verify must run pnpm check:host-coupling",
      ),
    );
  }
  const preflight = readIfPresent(join(root, "scripts/preflight.mjs"));
  if (
    preflight === null ||
    !/script:\s*["']check:host-coupling["']/.test(preflight)
  ) {
    findings.push(
      finding(
        "R7",
        "scripts/preflight.mjs",
        1,
        "preflight STEPS must include check:host-coupling",
      ),
    );
  }
  const workflow = readIfPresent(join(root, ".github/workflows/ci.yml"));
  if (workflow === null || !workflow.includes("pnpm check:host-coupling")) {
    findings.push(
      finding(
        "R7",
        ".github/workflows/ci.yml",
        1,
        "CI must run pnpm check:host-coupling",
      ),
    );
  }
  return findings;
}

/** Run every structural rule over one repository root. */
export function checkTree(root, deps = {}) {
  return [
    ...checkHostFreePrimitives(root),
    ...checkExplicitVocabularyExports(root),
    ...checkNeutralImports(root),
    ...checkCompatibilityRemoval(root),
    ...checkManifestNeutralityClosure(root, deps),
    ...checkGateRegistration(root),
    ...checkGateWiring(root),
  ].sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.rule.localeCompare(b.rule) ||
      a.message.localeCompare(b.message),
  );
}

/** Print findings and return the exit code. */
export function report(findings, { verbose = false } = {}) {
  for (const item of findings) {
    console.error(`${item.file}:${item.line}: ${item.rule}: ${item.message}`);
  }
  if (findings.length === 0) {
    if (verbose) {
      console.log(
        "check-host-coupling: R1-R7 hold — primitives are host-free, explicit and gated",
      );
    }
    return 0;
  }
  console.error(`check-host-coupling: ${findings.length} finding(s)`);
  return 1;
}

/** CLI entry: parse `--root` and `--verbose`, then judge the tree. */
export function run(argv = process.argv.slice(2)) {
  let root = ROOT;
  const flag = argv.indexOf("--root");
  if (flag !== -1 && argv[flag + 1]) root = resolve(argv[flag + 1]);
  const verbose = argv.includes("--verbose");
  return report(checkTree(root), { verbose });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = run();
}
