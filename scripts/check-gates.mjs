#!/usr/bin/env node
/**
 * check-gates — every gate must be wired to something that runs it.
 *
 * This repository has been bitten twice by the same failure mode, and both times
 * the artefact looked like a gate:
 *
 *   - a `coverage:merge` script pointed at a file that did not exist, so the
 *     "merge" step it guarded could never run;
 *   - each product package carried a `tsconfig.test.json` that no script, no
 *     turbo task and no workflow referenced. Under it sat 1192 type errors in
 *     three test trees, including tests that configured options the product
 *     never reads. An orphan configuration is documentation, not a gate.
 *
 * Both are structural, both are invisible to the tests themselves, and both are
 * detectable by reading the manifests. That is what this script does:
 *
 *   1. every `tsconfig*.json` in a workspace package is referenced by at least
 *      one script in that package (no orphan configurations);
 *   2. every file path a script mentions exists (no scripts pointing at air);
 *   3. every `tsc -p <config>` target exists;
 *   4. every `turbo run <task>` names a task declared in `turbo.json`;
 *   5. every task `turbo run <task>` asks for is defined by at least one package
 *      (otherwise turbo exits 0 having run nothing — a green gate over no work);
 *   6. every `pnpm run <script>` and `pnpm --filter <pkg> run <script>` in the
 *      workflows names a script that exists, in the package it names;
 *   7. mutation testing is one instrument per package, and every instrument is
 *      pulled: a `test:mutation` script must have a Stryker config whose `mutate`
 *      list and test set both resolve to real files, must carry a `break`
 *      threshold, and must be invoked by a workflow. The operations package
 *      shipped three separate hand-rolled mutation engines, none of which any
 *      workflow ran, while its README quoted the score of one of them;
 *   8. a dependency patch is still applied, not just named in the manifest;
 *   9. every directory holding JavaScript has a lint target that names it.
 *      `pnpm lint` is `turbo run lint` — four packages each running `eslint .` in
 *      their own directory — so the root `scripts/` sat outside all four for
 *      dozens of iterations while a `prefer-const` shipped to CI. A gate that
 *      checks the files a lint command *would* see has to ask which directories
 *      no lint command sees at all.
 *  10. an export a package declares in `novadb.moduleScopeState` is not imported by
 *      another workspace package. Two copies of a package are a legal install and
 *      two module scopes, so importing such an export hands the caller a second set
 *      of state the host believes is single — and says nothing about it.
 *  11. every `test:*` script is named by a workflow step that runs it, because a
 *      suite nobody runs is a green that proves nothing.
 *  12. every package that ships code declares the contract it implements, with a
 *      semver version, a closed compatibility level, an owner and a scope. A
 *      manifest the gate cannot read is a failure, not "declares none".
 *  13. contract comparison has exactly one owner. Outside the adjudicator no file
 *      compares `contractVersion` or `contractEpoch`, because a second owner is how
 *      two engines end up with two tie-breaks and one of them wins in production.
 *  14. the import guard is asked in both directions. Every guard fixture states whether
 *      it must be refused or admitted, and the suite reads that list; a guard that is
 *      only ever asked about refusals can only get stricter, which is exactly how one
 *      release managed to refuse data and admit an assembled name at the same time.
 *  15. a harness that implements an ordering or adoption port is spawned by a suite. The
 *      ports exist because the same question asked twice drifts — `compareAndSet` and
 *      `adopt` — and a harness nobody runs is the cheapest way to have both.
 *  16. a unit test does not assert that a workspace package loads. The unit job builds
 *      nothing, so a specifier equal to a package's name resolves to a `dist` the run
 *      never produced: the case then asserts the artefact, and its verdict depends on
 *      whether somebody built in the same tree.
 *  17. the reach guard is asked about one target in three spellings — the name, a path that
 *      resolves to it, and a `..` that walks to it — and the suite names every case the
 *      fixture list declares. Issue #5 is the reason: a predicate on the *request* and a
 *      predicate on the *resolution* are indistinguishable to a suite that only ever spells
 *      the name, and the string-deciding version passed every case it had.
 *  18. an error class is exported by one package and no more. A refusal is the one class a
 *      caller discriminates by `instanceof` and by `name`, so two packages shipping one name
 *      means the error a caller catches is not the error it was checking for — which is how
 *      `leaderId` came to live one level down on a `cause` of the same name (issue #5, G4).
 *      Classes that are not errors are out of scope: a duplicated helper costs nothing at the
 *      call site, and this rule is not a duplication report.
 *
 * Usage: node scripts/check-gates.mjs [--verbose]
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve, dirname, join, relative } from "node:path";

import ts from "typescript";

import { findContractComparisons } from "./lib/contract-owner.mjs";

const ROOT = resolve(import.meta.dirname, "..");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const readText = (path) => readFileSync(path, "utf8");

/**
 * The quoted strings of a config's `include: [...]`, read from code.
 *
 * The first version ran `/'([^']+)'|"([^"]+)"/g` over everything between the first
 * `[` and the first `]`. That is a regex over prose, and prose is where it broke:
 * a comment inside the array saying "the detector's remaining suites" opened a
 * string at the apostrophe and closed it at the next one, and the words between
 * them were reported as a test pattern matching no file. The check then failed a
 * config that was correct — a gate that punishes documentation teaches its reader
 * to stop writing it.
 *
 * This walks the array the way the parser does: a quote opens a string, `//` and
 * block comments outside a string are skipped, and the array ends at the bracket
 * that closes the one `include:` opened. Returns `null` when there is no array at
 * all, which is a different failure from an array with nothing in it.
 */
export function readIncludePatterns(text) {
  const open = /include:\s*\[/.exec(text);
  if (!open) return null;

  const patterns = [];
  let index = open.index + open[0].length;
  let brackets = 1;

  while (index < text.length) {
    const char = text[index];

    if (char === "'" || char === '"') {
      // The value is what the module would see, not the bytes between the quotes:
      // an escaped quote is one character of the pattern, not the end of it and
      // not a backslash the test path would then have to contain.
      let cursor = index + 1;
      let value = "";
      while (cursor < text.length) {
        const current = text[cursor];
        if (current === "\\") {
          value += text[cursor + 1] ?? "";
          cursor += 2;
          continue;
        }
        if (current === char) break;
        value += current;
        cursor += 1;
      }
      patterns.push(value);
      index = cursor + 1;
      continue;
    }

    if (char === "/" && text[index + 1] === "/") {
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline;
      continue;
    }

    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }

    if (char === "[") brackets += 1;
    if (char === "]") {
      brackets -= 1;
      if (brackets === 0) return patterns;
    }
    index += 1;
  }

  return patterns;
}

/**
 * Assertions that a workspace package *loads*, which no unit run can promise.
 *
 * The unit job builds nothing, so a specifier equal to a package's name resolves through
 * that package's `exports` to a `dist` the run never produced. A case that asserts the
 * load succeeds therefore asserts the artefact rather than the code, and its verdict
 * depends on whether somebody ran `pnpm build` in the same tree — which is how IT-274
 * passed where the build had run and failed on the runner with `MODULE_NOT_FOUND`.
 *
 * The question is narrow on purpose: a `createRequire` binding, called with a workspace
 * package's name, inside an assertion that it does not throw. Asserting what the code
 * *decided* about a resolution (`not CoreReachError`) is a different claim and is not
 * reported. The file is parsed rather than matched: an extension's own source inside a
 * template literal contains exactly the shape this looks for, and IT-268 is that file.
 */
export function findArtefactAssertions({ source, fileName, workspaceNames }) {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const loaders = new Set();
  const findings = [];

  const isCreateRequire = (node) => {
    if (!ts.isCallExpression(node)) return false;
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return callee.text === "createRequire";
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "createRequire"
    );
  };

  /** The workspace package a callback loads, or `null` when it loads something else. */
  const loadedPackage = (node) => {
    let found = null;
    const search = (child) => {
      if (found !== null) return;
      if (
        ts.isCallExpression(child) &&
        ts.isIdentifier(child.expression) &&
        loaders.has(child.expression.text)
      ) {
        const argument = child.arguments[0];
        if (argument !== undefined && ts.isStringLiteralLike(argument)) {
          const value = argument.text;
          const match = workspaceNames.find(
            (name) => value === name || value.startsWith(`${name}/`),
          );
          if (match !== undefined) {
            found = match;
            return;
          }
        }
      }
      ts.forEachChild(child, search);
    };
    search(node);
    return found;
  };

  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      isCreateRequire(node.initializer) &&
      ts.isIdentifier(node.name)
    ) {
      loaders.add(node.name.text);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "toThrow" &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === "not"
    ) {
      // `expect(subject).not.toThrow()` — the subject is the argument of `expect`, and
      // `toThrow` carries only its matcher. Reading this call's own arguments was the
      // first version of the rule, and it reported nothing on the case it was written
      // for: a matcher list is empty exactly when the assertion is the strong one.
      const asserted = node.expression.expression.expression;
      const subject = ts.isCallExpression(asserted)
        ? asserted.arguments[0]
        : undefined;
      const packageName = subject === undefined ? null : loadedPackage(subject);
      if (packageName !== null) {
        findings.push({
          line:
            file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
          packageName,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return findings;
}

function walk(dir, predicate) {
  /** @type {string[]} */
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "coverage" ||
      entry.name === ".git" ||
      entry.name === ".stryker-tmp" ||
      entry.name === "reports"
    )
      continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full, predicate));
    else if (predicate(full)) found.push(full);
  }
  return found;
}

/**
 * The path arguments of a `vitest run` command, as candidate repository paths.
 *
 * Only `vitest run` is read, and only because of one blind spot: the rule beside this
 * one checks arguments that carry a file extension, so a *directory* filter was the one
 * path a script could name that nothing verified. Flags are dropped, a trailing slash is
 * dropped, and a glob is left to vitest — this function can answer "the directory is not
 * there", which is the failure that exits 1 with nothing to report; it cannot answer
 * "this pattern matches a file".
 */
export function vitestFilterPaths(command) {
  const run = command.match(/\bvitest\s+run\b([^|;&]*)/);
  if (!run) return [];
  const tokens = run[1].match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return tokens
    .map((token) => token.replace(/^["']|["']$/g, ""))
    .filter((token) => token.length > 0 && !token.startsWith("-"))
    .filter((token) => token.includes("/"))
    .filter((token) => !/[*?{}[\]]/.test(token))
    .map((token) => token.replace(/\/+$/, ""))
    .filter((token) => token.length > 0);
}

/**
 * The values a matrix block gives each key.
 *
 * A matrix is how this repository runs one step over three targets. A rule that read
 * `pnpm run test:mutation:${{ matrix.target }}` literally would report a script named
 * `test:mutation:`; a rule that skipped the line would report nothing at all. The
 * values are in the same file, so expanding them is reading, not guessing.
 *
 * Three forms are in use here and each was added by a job that needed it: an inline
 * list (`target: [cluster, federation, node]`), a flow list wrapped onto the next line
 * (`criterion:\n  [A1, …]`), and an `include:` list of `- key: value` entries, some
 * with a trailing comment. A key with no values is left out rather than expanded to
 * `undefined`.
 *
 * The block stops at the first line that is not indented under `matrix:`.
 */
function matrixBlock(lines, index) {
  const indent = lines[index].search(/\S/);
  const block = [];
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    const body = lines[cursor];
    if (body.trim() === "") continue;
    if (body.search(/\S/) <= indent) break;
    block.push(body);
  }

  const values = new Map();
  const add = (key, value) => {
    if (!values.has(key)) values.set(key, []);
    const list = values.get(key);
    if (!list.includes(value)) list.push(value);
  };

  // Inline and wrapped flow lists read the same once the block is joined: `key: [a, b]`
  // and `key:` followed by the list on the next line differ only in whitespace.
  for (const match of block.join("\n").matchAll(/([\w.-]+):\s*\[([^\]]*)\]/g)) {
    for (const entry of match[2].split(",")) {
      const value = entry.trim().replace(/^["']|["']$/g, "");
      if (value.length > 0) add(match[1], value);
    }
  }

  // `include:` entries are one key per line. A key indented under an entry — the
  // `filter:` below `- package: …` — is not an entry, and a trailing comment is not
  // part of the value.
  for (const body of block) {
    const entry = body.match(/^\s*-\s*([\w.-]+):\s*([\w./-]+)\s*(?:#.*)?$/);
    if (entry) add(entry[1], entry[2]);
  }

  return values;
}

/**
 * The matrix a line expands over: the one declared in its own job, or none.
 *
 * Scoping is the whole point. Every job in this repository declares its own `matrix:`,
 * and three of them use the same key name for different lists — the unit job's
 * `package` is three libraries, the typecheck job's is four directories including the
 * e2e harness. Pooling the values of the file into one map expands the unit step over
 * a package that has no `test:unit`, which is a finding about the checker rather than
 * about the workflow.
 *
 * The walk stops at a job header (`  name:`) before it reaches a `matrix:` block: a job
 * that declares none takes no values, and inheriting the previous job's would be the
 * same mistake in a smaller window.
 */
export function matrixFor(lines, index) {
  for (let cursor = index; cursor >= 0; cursor -= 1) {
    if (/^ {2}[\w-]+:\s*$/.test(lines[cursor])) return new Map();
    if (/^\s*matrix:\s*$/.test(lines[cursor]))
      return matrixBlock(lines, cursor);
  }
  return new Map();
}

/**
 * Every command a line stands for, once its `${{ matrix.<key> }}` holes are filled.
 *
 * A line with no hole is returned as itself, so a caller can map every line through
 * this without asking whether it needed to. A hole whose key has no values is left in
 * place: expanding it to nothing would silently delete the line, and a deleted line is
 * a green.
 */
export function expandMatrix(line, values) {
  let expanded = [line];
  for (const [key, list] of values) {
    const hole = new RegExp(`\\$\\{\\{\\s*matrix\\.${key}\\s*\\}\\}`, "g");
    if (!hole.test(line)) continue;
    expanded = expanded.flatMap((candidate) =>
      list.map((value) => candidate.replace(hole, value)),
    );
  }
  return expanded;
}

/**
 * A workflow's lines with every matrix hole filled, line numbers preserved.
 *
 * Returning a string rather than a list keeps the callers that grep the whole file
 * (rule 7's "is this target invoked anywhere") reading the same shape they read
 * before, with the difference that `test:mutation:${{ matrix.target }}` now appears as
 * the three scripts it runs.
 */
export function expandWorkflow(text) {
  const lines = text.split("\n");
  return lines
    .flatMap((line, index) => expandMatrix(line, matrixFor(lines, index)))
    .join("\n");
}

/**
 * Every rule, as a function of the tree it reads.
 *
 * The rules used to run at module scope, which made the file its own only caller:
 * nothing could hand it a fixture, so every rule was asserted by pointing it at this
 * repository and reading the output. A gate that can only be run against the one tree
 * it was written for cannot say what it would do to a wrong one.
 */
export async function audit(root, options = {}) {
  const verbose = Boolean(options.verbose);
  /** @type {string[]} */
  const failures = [];
  /** @type {string[]} */
  const notes = [];

  // ── Workspace discovery ─────────────────────────────────────────────

  const workspaceYaml = readText(resolve(root, "pnpm-workspace.yaml"));
  const patterns = [
    ...workspaceYaml.matchAll(/^\s*-\s*['"]?([^'"\n#]+?)['"]?\s*$/gm),
  ].map((m) => m[1].trim());

  /** Expand the small subset of glob syntax the workspace file uses. */
  function expand(pattern) {
    const parts = pattern.split("/");
    let current = [root];
    for (const part of parts) {
      const next = [];
      for (const base of current) {
        if (part === "*" || part === "**") {
          if (!existsSync(base)) continue;
          for (const entry of readdirSync(base, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name !== "node_modules")
              next.push(join(base, entry.name));
          }
        } else {
          const candidate = join(base, part);
          if (existsSync(candidate) && statSync(candidate).isDirectory())
            next.push(candidate);
        }
      }
      current = next;
    }
    return current;
  }

  /** @type {{dir: string, name: string, scripts: Record<string,string>, manifest: any}[]} */
  const packages = [];
  for (const pattern of patterns) {
    for (const dir of expand(pattern)) {
      const manifest = resolve(dir, "package.json");
      if (!existsSync(manifest)) continue;
      const json = readJson(manifest);
      packages.push({
        dir,
        name: json.name ?? relative(root, dir),
        scripts: json.scripts ?? {},
        // Rule 10 reads `novadb.moduleScopeState`; keeping the whole manifest here
        // is the difference between a rule that can see the declaration and one
        // that has to re-open the file to find it.
        manifest: json,
      });
    }
  }
  if (packages.length === 0)
    failures.push("workspace discovery found no packages");

  for (const pkg of packages) {
    if (
      pkg.manifest?.stack !== undefined &&
      pkg.manifest?.novadb !== undefined
    ) {
      if (
        JSON.stringify(pkg.manifest.stack) !==
        JSON.stringify(pkg.manifest.novadb)
      ) {
        failures.push(
          `${pkg.name}: the stack block and its legacy novadb alias differ — keep one declaration`,
        );
      }
    }
  }

  const turbo = readJson(resolve(root, "turbo.json"));
  const turboTasks = new Set(Object.keys(turbo.tasks ?? {}));

  const rootManifest = readJson(join(root, "package.json"));

  /**
   * Rules 2–4 read the root manifest as well as the packages.
   *
   * The root is not a workspace package — `pnpm-workspace.yaml` names no `.` — and that
   * is exactly why it went unread: a root script that pointed at a file nobody had was
   * the shape of the `coverage:merge` failure this gate exists for, one layer up from
   * where the gate was looking. Rule 1 keeps its package scope, because a root tsconfig
   * is wired by being extended rather than by being run.
   */
  const scriptOwners = [
    {
      dir: root,
      name: rootManifest.name ?? "root",
      scripts: rootManifest.scripts ?? {},
    },
    ...packages,
  ];

  // ── 1. no orphan tsconfig ───────────────────────────────────────────

  for (const pkg of packages) {
    const configs = readdirSync(pkg.dir).filter((f) =>
      /^tsconfig(\..+)?\.json$/.test(f),
    );
    const references = [Object.values(pkg.scripts).join("\n")];
    // A configuration is also wired when another configuration extends it: the
    // base config of a package is imported, not executed.
    for (const config of configs) {
      try {
        const parsed = readJson(resolve(pkg.dir, config));
        if (typeof parsed.extends === "string") references.push(parsed.extends);
      } catch {
        /* a config that does not parse is reported by tsc, not here */
      }
    }
    const referenceText = references.join("\n");
    for (const config of configs) {
      if (!referenceText.includes(config)) {
        failures.push(
          `${pkg.name}: ${config} exists but no script references it — an orphan configuration is not a gate`,
        );
      } else if (verbose) {
        notes.push(`${pkg.name}: ${config} is wired`);
      }
    }
  }

  // ── 2/3. script arguments that are paths must exist ─────────────────

  const PATH_ARG =
    /(?:^|\s)(?:\.\/)?([\w@./-]+\.(?:json|mjs|cjs|mts|cts|tsx|ts|jsx|js))/g;

  for (const pkg of scriptOwners) {
    for (const [name, command] of Object.entries(pkg.scripts)) {
      for (const match of command.matchAll(PATH_ARG)) {
        const candidate = match[1];
        // Skip anything that is clearly not a repository path: version-ish tokens
        // and GitHub Actions expressions such as `${{ matrix.package }}`.
        if (/^\d/.test(candidate) || candidate.includes("${{")) continue;
        const absolute = resolve(pkg.dir, candidate);
        if (!existsSync(absolute)) {
          failures.push(
            `${pkg.name}: script "${name}" references ${candidate}, which does not exist`,
          );
        }
      }
      // `tsc -p <config>` must point at a real config even when it omits the extension.
      for (const match of command.matchAll(/tsc\s+-p\s+([\w@./-]+)/g)) {
        const absolute = resolve(pkg.dir, match[1]);
        if (!existsSync(absolute)) {
          failures.push(
            `${pkg.name}: script "${name}" runs tsc -p ${match[1]}, which does not exist`,
          );
        }
      }
      // `turbo run <task>` must name a declared task.
      for (const match of command.matchAll(/turbo\s+run\s+([\w:.-]+)/g)) {
        if (!turboTasks.has(match[1])) {
          failures.push(
            `${pkg.name}: script "${name}" runs turbo task "${match[1]}", not declared in turbo.json`,
          );
        }
      }
    }
  }

  // ── 4. a vitest filter that matches no file is a gate over no work ──
  //
  // `vitest run <dir>` exits 1 with "No test files found" when the directory is gone,
  // and rule 2 cannot see it: that rule reads arguments with a file extension, and a
  // directory filter has none. This is how `operations`' `test:integration` came out of
  // the three-package split still naming `packages/core/src/__tests__/e2e`: every local
  // gate was green, and the first thing to run that script was CI.
  for (const pkg of scriptOwners) {
    for (const [name, command] of Object.entries(pkg.scripts)) {
      for (const candidate of vitestFilterPaths(command)) {
        if (!existsSync(resolve(pkg.dir, candidate))) {
          failures.push(
            `${pkg.name}: script "${name}" runs vitest over ${candidate}, which does not exist — the filter matches no file, and vitest exits 1 on that`,
          );
        }
      }
    }
  }

  // ── 5. a turbo task with no implementer is a green gate over no work ─

  const declaredTasks = new Set();
  for (const pkg of packages)
    for (const name of Object.keys(pkg.scripts)) declaredTasks.add(name);

  for (const [name, definition] of Object.entries(turbo.tasks ?? {})) {
    if (definition.persistent || definition.extends) continue;
    if (!declaredTasks.has(name)) {
      failures.push(
        `turbo.json declares task "${name}" that no package implements — it would run nothing and pass`,
      );
    }
  }

  // ── 6. workflows may only call scripts that exist ──────────────────

  const workflowDir = resolve(root, ".github/workflows");
  if (existsSync(workflowDir)) {
    const byName = new Map(packages.map((p) => [p.name, p]));
    const dirToName = new Map(
      packages.map((p) => [
        relative(root, p.dir).replaceAll("\\", "/"),
        p.name,
      ]),
    );

    for (const file of readdirSync(workflowDir).filter((f) =>
      /\.ya?ml$/.test(f),
    )) {
      const text = readText(resolve(workflowDir, file));
      const lines = text.split("\n");

      for (const [index, rawLine] of lines.entries()) {
        // Prose about a command is not a command: the workflow explains itself in
        // comments, and one of them quotes `pnpm --filter ... run build`.
        if (rawLine.trimStart().startsWith("#")) continue;
        // A line with a matrix hole is one command per value. Reading the literal
        // would report a script called `test:mutation:` and pass over the three that
        // exist -- a rule that fails loudly on the correct file and says nothing about
        // a wrong one.
        for (const line of expandMatrix(rawLine, matrixFor(lines, index))) {
          // `pnpm --filter <target> run <script>` sets the target for this line only.
          const filtered = line.match(
            /pnpm\s+--filter\s+(?:'([^']+)'|"([^"]+)"|(\S+))\s+run\s+([\w:.-]+)/,
          );
          if (filtered) {
            const filter = filtered[1] ?? filtered[2] ?? filtered[3];
            const script = filtered[4];
            const targets = resolveFilter(filter, packages, dirToName, byName);
            for (const target of targets) {
              if (!(script in target.scripts)) {
                failures.push(
                  `${file}:${index + 1} runs "${script}" in ${target.name}, which does not define it`,
                );
              }
            }
            continue;
          }
          // A bare `pnpm run <script>` in a step inherits the step's working-directory,
          // which is either absent (root) or a package path; check the root and the
          // root of every package that the file's steps set as working-directory.
          const bare = line.match(/(?<!-)(?<![\w-])pnpm\s+run\s+([\w:.-]+)/);
          if (bare) {
            const script = bare[1];
            const rootScripts =
              readJson(resolve(root, "package.json")).scripts ?? {};
            if (!(script in rootScripts)) {
              failures.push(
                `${file}:${index + 1} runs "pnpm run ${script}" but the root package does not define it`,
              );
            }
            continue;
          }
          const turboRun = line.match(
            /pnpm\s+--filter=(?:'([^']+)'|"([^"]+)"|(\S+))\s+turbo\s+run\s+([\w:.-]+)/,
          );
          if (turboRun) {
            const task = turboRun[4];
            if (!turboTasks.has(task))
              failures.push(
                `${file}:${index + 1} runs turbo task "${task}", not declared`,
              );
            else if (!declaredTasks.has(task)) {
              failures.push(
                `${file}:${index + 1} runs turbo task "${task}" that no package implements`,
              );
            }
          }
        }
      }
    }
  }

  function resolveFilter(filter, all, dirToName, byName) {
    // A matrix expression is resolved per job instance at run time; the checker
    // cannot and should not guess which package it names.
    if (filter.includes("${{")) return [];
    if (byName.has(filter)) return [byName.get(filter)];
    const cleaned = filter.replace(/^\.\//, "").replace(/\/$/, "");
    const byDir = all.filter(
      (p) => relative(root, p.dir).replaceAll("\\", "/") === cleaned,
    );
    if (byDir.length) return byDir;
    // `--filter "./cluster..."` (turbo dependency syntax) names a package directory.
    const trimmed = cleaned.replace(/\.\.\.$/, "").replace(/\/$/, "");
    const loose = all.filter(
      (p) => relative(root, p.dir).replaceAll("\\", "/") === trimmed,
    );
    if (loose.length) return loose;
    // A brace-set or glob the checker cannot resolve is reported, not ignored.
    failures.push(
      `workflow filter "${filter}" does not name a workspace package`,
    );
    return [];
  }

  /** Convert the small glob vocabulary the configs use to a RegExp. */
  function globToRegExp(pattern) {
    let out = "";
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i];
      if (ch === "*" && pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else if (ch === "*") out += "[^/]*";
      else if (ch === "?") out += "[^/]";
      else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${out}$`);
  }

  /** Every file under `dir` whose path relative to it matches `pattern`. */
  function filesMatching(dir, pattern) {
    const re = globToRegExp(pattern);
    return walk(dir, () => true)
      .map((file) => relative(dir, file).replaceAll("\\", "/"))
      .filter((file) => re.test(file));
  }

  // ── 7. mutation testing: one instrument, one sandbox, every target pulled ─
  //
  // The instrument used to be one Stryker config per package, run with `--inPlace`.
  // In place is not a sandbox: four workers read the sources a fifth was rewriting, and
  // the whole reason for the flag was that a per-package sandbox has no parent — so
  // neither `tsconfig.base.json` (which every `operations` tsconfig extends, and which
  // Vite reads while transforming) nor `scripts/test-tmpdir.mjs` (which every
  // `vitest.setup.ts` imports) exists inside it.
  //
  // Both of those files are at the repository root, so the sandbox that contains them is
  // a copy of the repository — which means the run has to start at the root. That is now
  // the shape, and the checks below hold it: one config, one entry point, no in-place,
  // and every target still honest about the files it mutates and the suite behind them.

  const rootGitignore = readText(resolve(root, ".gitignore"));
  const workflowText = existsSync(workflowDir)
    ? readdirSync(workflowDir)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => readText(resolve(workflowDir, f)))
        .join("\n")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n")
    : "";
  const expandedWorkflowText = expandWorkflow(workflowText);

  // A summary job that waits for a job but does not fail on its result is a gate
  // with a hole: branch protection on the summary merges a run in which that job
  // failed. The failure-enforcement loop must name every job in `needs`.
  {
    const summaryMatch = workflowText.match(/^[ ]{2}ci-summary:\s*$/m);
    if (summaryMatch) {
      const start = summaryMatch.index;
      const nextJob = workflowText
        .slice(start + 1)
        .search(/^[ ]{2}[a-zA-Z][\w-]*:\s*$/m);
      const end = nextJob === -1 ? workflowText.length : start + 1 + nextJob;
      const block = workflowText.slice(start, end);

      const needsList = block.match(/needs:\s*\[([\s\S]*?)\]/);
      if (needsList) {
        const needed = new Set(
          needsList[1]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        );
        const loop = block.match(/for\s+\w+\s+in([\s\S]*?);\s*do/);
        const enforced = new Set(
          loop
            ? [...loop[1].matchAll(/needs\.([\w-]+)\.result/g)].map((m) => m[1])
            : [],
        );
        for (const job of needed) {
          if (!enforced.has(job)) {
            failures.push(
              `ci-summary waits for "${job}" but its failure-enforcement loop never reads needs.${job}.result — a failing "${job}" still lets the summary pass`,
            );
          }
        }

        // The other direction, and the one that had no gate: a job the summary
        // does not wait for cannot fail it, however red it is. `control-plane`,
        // `projection-contract` and `e2e-federation-control` each ran on every
        // push and each was invisible to the required check, which is the shape of
        // a gate that exists and does not gate.
        // Only ci.yml, and only its `jobs:` section: a two-space key before it is an
        // event name, and the other workflow files have jobs of their own that this
        // summary is not the gate for.
        const ciPath = resolve(workflowDir, "ci.yml");
        for (const job of existsSync(ciPath)
          ? declaredJobs(readText(ciPath))
          : []) {
          if (!needed.has(job)) {
            failures.push(
              `ci-summary never waits for "${job}", so a failing "${job}" leaves the required check green`,
            );
          }
        }
      }
    }
  }

  // A suite nobody runs is not a gate. The end-to-end package declares one script per
  // suite and the workflows name them one at a time, so a new suite used to mean a new
  // file and a green run that measured nothing — the same shape as a job the summary
  // does not wait for. The rule reads the scripts and the workflow text rather than a
  // list of its own, so it cannot fall behind either.
  {
    const e2e = packages.find(
      (candidate) => candidate.name === "@agentix-e/db-e2e",
    );
    // A tree without the package is a tree this rule has nothing to say about: the
    // fixture in `check-gates.test.mjs` is one, and a rule that failed there would be
    // asserting the shape of this repository rather than the property under test.
    if (e2e) {
      for (const script of unrunSuites(e2e.scripts, expandedWorkflowText)) {
        failures.push(
          `the E2E suite "${script}" is declared by ${relative(root, e2e.dir)}/package.json but no workflow runs it — a suite nobody runs cannot fail`,
        );
      }
    }
  }

  const mutationConfigPath = resolve(root, "stryker.config.mjs");
  if (!existsSync(mutationConfigPath)) {
    failures.push(
      "stryker.config.mjs is missing from the root — the mutation gate has no instrument",
    );
  } else {
    // The config's default export throws without a target (running the wrong package
    // silently is worse than not running), so the table is imported directly.
    let targets;
    let shared;
    try {
      ({ TARGETS: targets, SHARED: shared } = await import(
        pathToFileURL(resolve(root, "mutation/targets.mjs")).href
      ));
    } catch (error) {
      failures.push(
        `mutation/targets.mjs cannot be imported: ${error.message}`,
      );
    }

    // Suites that import a mutated file and are deliberately outside the per-mutant
    // budget. Each entry carries its reason, because "we chose not to run it" is a
    // decision and a bare list is a decision nobody can review.
    const exclusionsPath = resolve(root, "mutation/exclusions.json");
    let exclusions = {};
    if (existsSync(exclusionsPath)) {
      try {
        exclusions = readJson(exclusionsPath).targets ?? {};
      } catch (error) {
        failures.push(
          `mutation/exclusions.json cannot be read: ${error.message}`,
        );
      }
    }

    const configText = readText(mutationConfigPath);
    if (!/IN_PLACE_FLAG/.test(configText)) {
      failures.push(
        "stryker.config.mjs does not refuse --inPlace — an in-place run is not a sandbox, and its verdicts cannot be trusted",
      );
    }

    const runnerPath = resolve(root, "scripts/mutation.mjs");
    const runnerText = existsSync(runnerPath) ? readText(runnerPath) : "";
    if (!runnerText) {
      failures.push(
        "scripts/mutation.mjs is missing — nothing anchors the run to the repository root",
      );
    }
    // The working-directory refusal used to be matched here as the literal text
    // `resolve(process.cwd()) !== repositoryRoot`. It was a proxy, and it rotted the
    // moment the runner grew an injected `cwd` so that the refusal could be tested at
    // all: the behaviour was intact, the string was not. A rule that fails when the
    // code improves is a rule nobody keeps, so the behaviour is proven by a real case
    // in `mutation.test.mjs` — a package directory is refused, the exit code is 2, and
    // the injected runner records that nothing ran.

    for (const ignored of ["reports/mutation/", ".stryker-tmp/"]) {
      if (!rootGitignore.includes(ignored)) {
        failures.push(
          `.gitignore does not ignore ${ignored} — a mutation run would stage its own output`,
        );
      }
    }

    const rootScripts = readJson(resolve(root, "package.json")).scripts ?? {};
    const seen = new Set();

    for (const [target, entry] of Object.entries(targets ?? {})) {
      seen.add(target);

      if (typeof entry.thresholds?.break !== "number") {
        failures.push(
          `mutation target "${target}": no numeric thresholds.break — a score nobody fails on is a report, not a gate`,
        );
      } else if (entry.thresholds.break <= 0) {
        // A floor of zero (or a negative one) never fails a run: Stryker accepts
        // every score, so the target reports a number nobody is held to. The
        // check above only proved the value was a number; this proves it is a
        // gate.
        failures.push(
          `mutation target "${target}": thresholds.break is ${entry.thresholds.break} — a floor that never fails is a report, not a gate`,
        );
      }

      // Root-relative, because the root is where the run starts and where the sandbox
      // copies from. A pattern that matches nothing would silently mutate nothing and
      // report a perfect score over no mutants.
      const mutate = Array.isArray(entry.mutate) ? entry.mutate : [];
      if (mutate.length === 0)
        failures.push(`mutation target "${target}": mutates nothing`);
      for (const pattern of mutate) {
        const matches = filesMatching(root, pattern);
        if (matches.length === 0) {
          failures.push(
            `mutation target "${target}": mutate pattern "${pattern}" matches no file`,
          );
        } else if (verbose) {
          notes.push(
            `mutation target "${target}": ${matches.length} file(s) for ${pattern}`,
          );
        }
      }

      const testConfig = entry.testConfig;
      const testConfigPath =
        typeof testConfig === "string" ? resolve(root, testConfig) : "";
      if (!testConfigPath || !existsSync(testConfigPath)) {
        failures.push(
          `mutation target "${target}": testConfig "${testConfig}" does not exist`,
        );
      } else {
        const text = readText(testConfigPath);
        const parsedIncludes = readIncludePatterns(text);
        const includePatterns = parsedIncludes ?? [];
        if (includePatterns.length === 0) {
          failures.push(
            `mutation target "${target}": ${testConfig} declares no include list — the verdict would come from the whole suite`,
          );
        }
        // Includes are relative to the package the config lives in, so a pattern has to
        // resolve there, not at the root.
        const packageDir = dirname(testConfigPath);
        for (const pattern of includePatterns) {
          if (filesMatching(packageDir, pattern).length === 0) {
            failures.push(
              `mutation target "${target}": ${testConfig} includes "${pattern}", which matches no test file`,
            );
          }
        }

        // ── a suite that imports a mutated file judges it, or it is declared ──
        //
        // The include list was curated by hand, and it drifted exactly the way a
        // hand-kept list does: `applyFilter` in `RaftTcpTransport` has a suite
        // (`RaftTcpTransport.partition.test.ts`) and `algorithm: 'none'` has one
        // (`IT172-compression-algorithm-none.test.ts`), and neither was in the list.
        // Every mutant in those methods was therefore reported `NoCoverage` — which
        // reads as "a test disagreed" and means "no test was asked" — and the file's
        // score fell from ~94 % to 82.95 % without a single test changing.
        //
        // The relation is the import graph, not a judgement: a test file under the
        // package that imports a mutated module is a file whose mutants it could
        // notice. Suites that boot a real cluster or a child process are out by
        // directory (`__tests__/integration/`, `__tests__/boundary/`, `__tests__/e2e/`),
        // because the per-mutant budget is a unit-level budget. Everything else is
        // either judged or declared in `mutation/exclusions.json`, in both directions:
        // a stale declaration — one whose file no longer imports a mutated module, or
        // that is in the include list anyway — fails too, so the table cannot rot into
        // a pile of comments.
        const judged = new Set(
          includePatterns.flatMap((pattern) =>
            filesMatching(packageDir, pattern),
          ),
        );
        const declared = exclusions[target] ?? {};
        const stems = [];
        for (const pattern of mutate) {
          for (const file of filesMatching(root, pattern)) {
            const name = file.split("/").pop() ?? file;
            stems.push(name.replace(/\.ts$/, ""));
          }
        }
        const bootingDirectories = [
          "__tests__/integration/",
          "__tests__/boundary/",
          "__tests__/e2e/",
        ];
        const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const judgedByImport = (file) => {
          const source = readText(resolve(packageDir, file));
          return stems.filter((stem) =>
            new RegExp(`from\\s+['"][^'"]*${escaped(stem)}(?:\\.js)?['"]`).test(
              source,
            ),
          );
        };

        for (const file of filesMatching(packageDir, "src/**/*.test.ts")) {
          if (bootingDirectories.some((directory) => file.includes(directory)))
            continue;
          const imported = judgedByImport(file);
          if (imported.length === 0) continue;
          if (judged.has(file)) continue;
          // Declared at all is a decision; whether it carries a usable reason is the
          // other loop's finding. Reporting both would say the same thing twice.
          if (Object.hasOwn(declared, file)) continue;
          failures.push(
            `mutation target "${target}": ${file} imports ${imported.join(", ")} and is not in ${testConfig} — its mutants are reported as NoCoverage ("no test was asked"), not as survivors; add it to the include list, or declare it in mutation/exclusions.json with a reason`,
          );
        }

        for (const [file, reason] of Object.entries(declared)) {
          const where = `mutation/exclusions.json: "${target}" declares "${file}"`;
          if (!existsSync(resolve(packageDir, file))) {
            failures.push(`${where}, which does not exist`);
            continue;
          }
          if (judged.has(file)) {
            failures.push(
              `${where}, which is in ${testConfig} anyway — a stale exclusion`,
            );
            continue;
          }
          if (judgedByImport(file).length === 0) {
            failures.push(
              `${where}, which imports no mutated module — a stale exclusion`,
            );
            continue;
          }
          if (typeof reason !== "string" || reason.trim().length < 24) {
            failures.push(
              `${where} without a reason — an omission is a decision and has to say so`,
            );
          }
        }

        // A test timeout above the runner's own cap cannot be the thing that reports a
        // hang: Stryker abandons the mutant first, and the verdict becomes `Timeout` —
        // "the runner gave up" — which is a verdict nobody made. The comparison is
        // static, so it cannot rot with the machine it runs on; the *derivation* of the
        // number is a measurement, recorded where the number is.
        // Anchored to the start of a line, because the value is usually explained in a
        // comment that quotes the number it replaced — and a gate that reads prose is a
        // gate that argues with documentation.
        // Read from the code on a line rather than from the start of a line. The
        // original anchored at `^\s*` to avoid arguing with a comment that quotes the
        // number it replaced, which also made a config that writes two settings on one
        // line look like a config that declares neither. Stripping the comment reads the
        // code and not the prose, wherever the code sits.
        const setting = (name) => {
          for (const line of text.split("\n")) {
            const code = line.split("//")[0];
            const match = new RegExp(`\\b${name}:\\s*([\\d_]+)`).exec(code);
            if (match) return Number(match[1].replaceAll("_", ""));
          }
          return undefined;
        };
        const testTimeout = setting("testTimeout");
        const hookTimeout = setting("hookTimeout");
        const cap = shared?.timeoutMS;
        if (typeof cap === "number") {
          // Inheriting is how the operations target ended up with a 60 s test timeout
          // under a 30 s cap: the value came from the unit suite, where it is chosen for
          // a different job, so nothing could ever expire before the runner gave up.
          for (const [name, value] of [
            ["testTimeout", testTimeout],
            ["hookTimeout", hookTimeout],
          ]) {
            if (value === undefined) {
              failures.push(
                `mutation target "${target}": ${testConfig} does not declare ${name} — it would inherit the unit suite's, which is above the runner's ${cap}ms cap and therefore never fires`,
              );
              continue;
            }
            if (value >= cap) {
              failures.push(
                `mutation target "${target}": ${testConfig} sets ${name} ${value}ms, at or above the runner's ${cap}ms cap — a hang would be recorded as an abandoned mutant rather than as a failing test`,
              );
            }
          }
        }
      }

      // The owner of a target is the package whose directory it names, and its
      // `test:mutation` has to reach the root: `pnpm -w` is the only way a script can
      // start a run where the sandbox can see `tsconfig.base.json` and `scripts/`.
      const owner = packages.find(
        (p) =>
          relative(root, p.dir).replaceAll("\\", "/") === target ||
          relative(root, p.dir).replaceAll("\\", "/").split("/").at(-1) ===
            target,
      );
      if (!owner) {
        failures.push(
          `mutation target "${target}" names no workspace package — the target and its package directory are the same word by convention`,
        );
      } else {
        const body = owner.scripts["test:mutation"];
        if (!body) {
          failures.push(
            `${owner.name}: no "test:mutation" script — the gate is not runnable from its own package`,
          );
        } else if (!body.includes(`-w run test:mutation:${target}`)) {
          failures.push(
            `${owner.name}: "test:mutation" does not delegate to "test:mutation:${target}" — a run started in the package directory gets a sandbox with no parent`,
          );
        }
      }

      const script = `test:mutation:${target}`;
      const invoked = new RegExp(
        `pnpm\\s+(?:-w\\s+|--workspace-root\\s+)?run\\s+${script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
      );
      if (!invoked.test(expandedWorkflowText)) {
        failures.push(
          `nothing in .github/workflows runs "${script}" — a gate no workflow executes is a claim nobody checks`,
        );
      } else if (verbose) {
        notes.push(`mutation target "${target}" is invoked by a workflow`);
      }
    }

    // A package script that runs Stryker itself would put the sandbox back where it
    // cannot work. Delegation is the only shape allowed.
    for (const pkg of packages) {
      const body = pkg.scripts["test:mutation"];
      if (body && !/(-w|--workspace-root)\s+run\s+test:mutation:/.test(body)) {
        failures.push(
          `${pkg.name}: "test:mutation" runs something other than a root target ("${body}") — the sandbox is a copy of the working directory`,
        );
      }
    }

    // A target nobody can name is not a target: the table and the scripts have to agree
    // in both directions.
    for (const name of Object.keys(rootScripts)) {
      if (!name.startsWith("test:mutation:")) continue;
      const target = name.slice("test:mutation:".length);
      if (!seen.has(target)) {
        failures.push(
          `package.json defines "${name}" for a target that stryker.config.mjs does not declare`,
        );
      }
    }
  }

  // ── 8. a dependency patch is a gate only if it is still applied ─────

  /*
   * `pnpm.patchedDependencies` in the root manifest points at a file. If that file is
   * renamed, emptied or dropped from the lockfile, every install quietly reverts to
   * the upstream behaviour the patch exists to correct — and the only thing that
   * noticed would be the acceptance case that depends on it, on whichever runner runs
   * it first. This is the same failure the orphan-tsconfig check exists for, one layer
   * out: a configuration that promises something no longer true.
   */
  for (const [dependency, patchPath] of Object.entries(
    rootManifest.pnpm?.patchedDependencies ?? {},
  )) {
    if (!existsSync(join(root, patchPath))) {
      failures.push(
        `patchedDependencies names "${dependency}" but ${patchPath} does not exist`,
      );
      continue;
    }
    const body = readText(join(root, patchPath));
    if (!body.includes("PATCH(db-stack)")) {
      failures.push(
        `${patchPath} carries no PATCH(db-stack) marker, so it does not say why it exists`,
      );
    }
    const lock = readText(join(root, "pnpm-lock.yaml"));
    if (!lock.includes(patchPath)) {
      failures.push(
        `${patchPath} is not referenced by pnpm-lock.yaml, so --frozen-lockfile would not apply it`,
      );
    }
    notes.push(`patch ${dependency} -> ${patchPath}`);
  }

  // ── 9. every directory holding JavaScript has a lint target ────────
  //
  // `pnpm lint` is `turbo run lint`: each package runs `eslint .` from its own
  // directory. Everything at the root is outside all of them. Checking what a lint
  // command *would* find cannot see that hole — it is the absence of a command, not
  // a finding inside one — so this rule reads the directory names from the manifests
  // and compares them with the directories that actually hold script files.
  //
  // Only a trailing slash (or `.`) counts as a directory target: `--config
  // eslint.shared.mjs` is a file argument to the same command and must not make the
  // directory it lives in look linted.
  /** @type {Set<string>} */
  const linted = new Set();
  for (const owner of scriptOwners) {
    for (const [name, command] of Object.entries(owner.scripts)) {
      if (!/^lint(?::|$)/.test(name)) continue;
      const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      for (const token of tokens.slice(1)) {
        const clean = token.replace(/^["']|["']$/g, "");
        if (clean === ".") {
          linted.add(relative(root, owner.dir).replaceAll("\\", "/") || ".");
        } else if (clean.endsWith("/")) {
          linted.add(
            relative(root, resolve(owner.dir, clean)).replaceAll("\\", "/"),
          );
        }
      }
    }
  }

  /** @type {Map<string, number>} */
  const scriptCounts = new Map();
  for (const file of walk(root, (path) => /\.(?:mjs|cjs|js)$/.test(path))) {
    const rel = relative(root, file).replaceAll("\\", "/");
    // A script at the root is a file, not a directory, and the rule is about the
    // directories that fall between packages and the files they lint.
    if (!rel.includes("/")) continue;
    const dir = rel.split("/")[0];
    scriptCounts.set(dir, (scriptCounts.get(dir) ?? 0) + 1);
  }
  for (const [dir, count] of [...scriptCounts].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (linted.has(dir)) {
      if (verbose) notes.push(`${dir}/ is covered by a lint script`);
      continue;
    }
    failures.push(
      `${dir}/: ${count} script file(s) but no lint script names the directory — ` +
        "the files in it have never been linted",
    );
  }
  // A local target that CI does not run is still a claim nobody checks. The same
  // rule is already applied to mutation targets; the lint target over the root is
  // no different, and this is the line that was absent for the whole time the
  // directory went unlinted.
  if (!/pnpm\s+lint:root\b/.test(workflowText)) {
    failures.push(
      'nothing in .github/workflows runs "pnpm lint:root" — a lint target no workflow executes is a claim nobody checks',
    );
  }

  // ── 10. a shared package's declared module-scope export is not imported ──
  //
  // Two copies of a package are a legal install: two consumers may declare disjoint
  // ranges, and the installer nests the second copy. Two copies are also two module
  // scopes, so an export that reads state held in that scope hands its importer a
  // second set of that state — a second pool, a second logger, a second map — with
  // nothing anywhere reporting the difference.
  //
  // A package can now say which of its exports those are: `novadb.moduleScopeState`
  // in its manifest. This rule is the reader, and it is the only place where the
  // declaration becomes a refusal. It reads the two shapes an import takes in this
  // repository — a named import and a re-export — and names the file, the export and
  // the package whose declaration it violated; a gate that says "somewhere, something"
  // sends its reader looking.
  //
  // The owning package may use its own state: that is one module scope and one copy,
  // which is exactly what the declaration is about not being true of a consumer.
  /** @type {Map<string, string[]>} */
  const moduleScopeDeclarations = new Map();
  for (const pkg of packages) {
    const declared = declarationBlock(pkg.manifest).moduleScopeState;
    if (!Array.isArray(declared) || declared.length === 0) continue;
    moduleScopeDeclarations.set(pkg.name, declared.map(String));
  }
  for (const [owner, declaredExports] of [...moduleScopeDeclarations].sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    const escapedOwner = owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const from = `['"]${escapedOwner}(?:/[^'"]*)?['"]`;
    for (const pkg of packages) {
      if (pkg.name === owner) continue;
      for (const file of walk(
        pkg.dir,
        (path) => !path.endsWith(".d.ts") && /\.(?:m?ts|m?js)$/u.test(path),
      )) {
        const text = readText(file);
        const where = relative(root, file).replaceAll("\\", "/");
        const findings = new Set();

        for (const exported of declaredExports) {
          // The named form, in both module systems: `import { x } from` and
          // `const { x } = require()` take one binding out of a package, and that
          // binding is what a second copy would make a second of.
          if (
            new RegExp(
              `(?:import|export)\\s+(?:type\\s+)?\\{[^}]*\\b${exported}\\b[^}]*\\}\\s*from\\s*${from}|` +
                `(?:const|let|var)\\s*\\{[^}]*\\b${exported}\\b[^}]*\\}\\s*=\\s*require\\(\\s*${from}\\s*\\)`,
            ).test(text)
          ) {
            findings.add(`imports "${exported}" from ${owner}`);
          }
        }

        // The whole-object forms, which a named-import rule cannot see and which are
        // the idiomatic way to reach several exports at once: `import * as ns` and
        // `const ns = require()`. Both hand the caller the module namespace, so any
        // declared export can be reached through it — and the fix is to name the
        // symbols, which is also what makes the import checkable.
        const namespaces = [
          ...text.matchAll(
            new RegExp(
              `import\\s*\\*\\s*as\\s+([A-Za-z_$][\\w$]*)\\s*from\\s*${from}`,
              "gu",
            ),
          ),
        ].map((match) => match[1]);
        const required = [
          ...text.matchAll(
            new RegExp(
              `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*${from}\\s*\\)`,
              "gu",
            ),
          ),
        ].map((match) => match[1]);
        for (const binding of [...namespaces, ...required]) {
          if (
            namespaces.includes(binding) ||
            new RegExp(`\\b${binding}\\s*\\.\\s*\\w`, "u").test(text)
          ) {
            findings.add(`imports the whole of ${owner} as \`${binding}\``);
          }
        }

        for (const finding of findings) {
          failures.push(
            `${where} ${finding}, which declares module-scope state in novadb.moduleScopeState ` +
              `(${declaredExports.join(", ")}) — a second copy of that package would give this caller a ` +
              "second set of that state, and nothing would report it",
          );
        }
      }
    }
  }
  if (moduleScopeDeclarations.size > 0) {
    notes.push(
      "module-scope declarations: " +
        [...moduleScopeDeclarations]
          .map(
            ([name, declaredExports]) =>
              `${name}(${declaredExports.join(",")})`,
          )
          .join(" "),
    );
  }

  // ── 11. a test script is pulled by something that runs ──────────────
  //
  // Rule 7 learned this the hard way for the mutation instrument: a suite nobody
  // runs is a green that proves nothing. A `test:*` script is a claim that a suite
  // exists, so each one has to be named by a workflow step — through the package
  // name, the package directory, or a `matrix.package` the job expands over. The
  // matrix is the shape this repository actually uses, and a rule that only looked
  // for the literal package name would report every suite in the repository while
  // pretending to check them.
  //
  // A passthrough (`pnpm -w run …`) is not a suite: it is a second name for a root
  // script, and rule 7 decides whether that root target is pulled.
  const matrixPackages = new Set(
    [...workflowText.matchAll(/package:\s*\[([^\]]*)\]/g)].flatMap((match) =>
      match[1]
        .split(",")
        .map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean),
    ),
  );
  const directoryOf = new Map(
    packages.map((pkg) => [
      pkg.name,
      relative(root, pkg.dir).replaceAll("\\", "/"),
    ]),
  );
  const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const pkg of packages) {
    const directory = directoryOf.get(pkg.name);
    for (const [name, command] of Object.entries(pkg.scripts)) {
      if (!name.startsWith("test:")) continue;
      if (/^pnpm\s+(?:-w|--workspace-root)\s+run\s+/.test(command.trim()))
        continue;

      const called = escapeRegex(name);
      const filters = [
        `--filter\\s+["']?\\.?/?${escapeRegex(pkg.name)}["']?`,
        directory
          ? `--filter\\s+["']?\\.?/?${escapeRegex(directory)}["']?`
          : null,
        directory && matrixPackages.has(directory)
          ? `--filter\\s+["']?\\.?/?\\$\\{\\{\\s*matrix\\.package\\s*\\}\\}["']?`
          : null,
      ].filter(Boolean);
      const pulled = filters.some((filter) =>
        new RegExp(`${filter}\\s+(?:run\\s+)?${called}`).test(workflowText),
      );
      if (pulled) continue;
      failures.push(
        `${pkg.name} defines "${name}" but no workflow step runs it — a suite nobody runs is a green that proves nothing`,
      );
    }
  }

  // ── 12. a published package declares the contract it implements ─────
  //
  // The same defect as rule 10's, one layer out. Rule 10 catches an import that
  // gives the caller a second copy of state; this catches a package that ships code
  // and says nothing about what a host is loading. A host can default that answer,
  // and a default is indistinguishable from a declaration until the day two versions
  // disagree — which is exactly how a split install booted green while printing
  // "declare none" about a package that had declared `singleton`.
  //
  // The shape is closed on purpose: four compatibility levels, two scopes, an owner
  // that must be the declaring package. A self-reported contract with an owner
  // somewhere else is a package describing behaviour it will not be held to.
  const SEMVER =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][0-9A-Za-z.-]+)?$/;
  const COMPATIBILITY_LEVELS = new Set([
    "exact",
    "backward",
    "forward",
    "none",
  ]);
  const CONTRACT_SCOPES = new Set(["process", "shared"]);
  for (const pkg of packages) {
    const novadb = declarationBlock(pkg.manifest);
    const contract = novadb.contract;
    if (novadb.typeOnly === true) {
      if (contract !== undefined)
        failures.push(
          `${pkg.name}: novadb.typeOnly says it ships no code, and novadb.contract says it implements one`,
        );
      continue;
    }
    if (contract === undefined) {
      // `version` is the publishability signal rather than a second field to keep in
      // sync: npm refuses to publish a manifest without one, so a package that has no
      // version cannot reach a host through the registry, and a gate that demanded a
      // contract from it would be asking a fixture to describe behaviour it does not
      // ship.
      const publishable =
        pkg.manifest.private !== true &&
        typeof pkg.manifest.version === "string";
      if (publishable)
        failures.push(
          `${pkg.name}: ships code and declares no novadb.contract — a host that defaults the contract calls that compatibility`,
        );
      continue;
    }
    if (
      typeof contract.contractId !== "string" ||
      contract.contractId.trim() === ""
    )
      failures.push(`${pkg.name}: novadb.contract.contractId is empty`);
    // The name, not the name and a version: an id of `owner.name@2.0.0` carries a
    // second copy of `contractVersion`, and the compatibility levels are decided on
    // the field. An id that embeds a version makes every `backward`/`forward` pair
    // look like two different contracts, which is the failure mode this rule exists
    // to keep out of the runtime.
    else if (/[@\s]/.test(contract.contractId))
      failures.push(
        `${pkg.name}: novadb.contract.contractId is ${String(contract.contractId)} — an id is a name, and the version is contractVersion`,
      );
    if (!SEMVER.test(String(contract.contractVersion ?? "")))
      failures.push(
        `${pkg.name}: novadb.contract.contractVersion is not semver (${String(contract.contractVersion)})`,
      );
    if (!COMPATIBILITY_LEVELS.has(contract.compatibilityLevel))
      failures.push(
        `${pkg.name}: novadb.contract.compatibilityLevel must be one of ${[...COMPATIBILITY_LEVELS].join("/")}`,
      );
    if (!CONTRACT_SCOPES.has(contract.scope))
      failures.push(
        `${pkg.name}: novadb.contract.scope must be one of ${[...CONTRACT_SCOPES].join("/")}`,
      );
    if (contract.ownedBy !== pkg.name)
      failures.push(
        `${pkg.name}: novadb.contract.ownedBy is ${String(contract.ownedBy)} — a contract has to be owned by the package that declares it`,
      );
  }

  // ── 13. contract comparison has exactly one owner ───────────────────
  //
  // `ProviderRegistry.get()` returns `entries[0]` after sorting by priority, which
  // resolves a tie by registration order — a property of the process, not of the
  // deployment. Two hosts then serve two implementations and neither can tell. The
  // fix is one adjudicator (`packages/node/src/contract/adjudicator.ts`), and a
  // fix with one owner is only a fix while nothing else compares the same fields.
  //
  // The rule reads `packages/*/src` and `scripts/`, skipping tests (a negative case
  // has to be allowed to write the defect it refuses) and declaration files. Its
  // blind spots are documented in `scripts/lib/contract-owner.mjs`; the answer to
  // them is the same as rule 10's — one exported comparison, imported by name.
  const CONTRACT_EXEMPT = new Set([
    "packages/node/src/contract/adjudicator.ts",
    "scripts/lib/contract-owner.mjs",
  ]);
  const toPosix = (file) => relative(root, file).replaceAll("\\", "/");
  const contractFiles = [
    ...packages.flatMap((pkg) => {
      const src = join(pkg.dir, "src");
      if (!existsSync(src)) return [];
      return walk(src, (file) => {
        if (!/\.(?:ts|mts|js|mjs)$/.test(file) || file.endsWith(".d.ts"))
          return false;
        return !toPosix(file).includes("/__tests__/");
      });
    }),
    // A gate's own self-test writes the defect it refuses, exactly as a unit test
    // does; `__tests__` is skipped for that reason and this is the same reason one
    // directory up. A non-test script is code, and code is what the rule is about.
    ...walk(
      resolve(root, "scripts"),
      (file) => file.endsWith(".mjs") && !file.endsWith(".test.mjs"),
    ),
  ];
  for (const finding of findContractComparisons({
    files: contractFiles,
    readText,
    isExempt: (file) => CONTRACT_EXEMPT.has(toPosix(file)),
  })) {
    failures.push(
      `${toPosix(finding.file)}:${finding.line}: compares contract identity — move it into packages/node/src/contract/adjudicator.ts; a second comparison is a second tie-break`,
    );
  }

  // ── 14. the import guard is asked in both directions ───────────────
  //
  // Issue #4 found one release doing both halves of the same mistake: refusing an
  // extension that only *returned* the core package's name, and admitting one that
  // assembled it. A guard that is only ever asked about refusals can only get stricter,
  // and nothing in the tree would have noticed the second half. The fixture list states
  // the expectation for each shape, so the gate reads the list rather than the suite's
  // prose: both directions have to be declared, and the suite has to consult it.
  //
  // The rule is driven by either half existing, not by the fixtures alone: a renamed
  // fixture file used to switch the whole rule off, which is the same defect rule 15 was
  // fixed for — a check that disappears with the thing it checks.
  const guardFixtures = resolve(root, "e2e/harness/extension-fixtures.mjs");
  const guardSuite = resolve(root, "e2e/tests/extension-guard-reach.test.ts");
  if (existsSync(guardFixtures) || existsSync(guardSuite)) {
    const suite = guardSuite;
    if (!existsSync(guardFixtures)) {
      failures.push(
        "e2e/harness/extension-fixtures.mjs is missing: the guard suite reads GUARD_FIXTURES from it, so the guard is being asked about nothing",
      );
    } else {
      const declared = [
        ...readText(guardFixtures).matchAll(
          /\{\s*name:\s*'([^']+)',\s*expect:\s*'(refused|admitted)'/g,
        ),
      ].map((match) => ({ name: match[1], expect: match[2] }));
      if (declared.length === 0) {
        failures.push(
          "e2e/harness/extension-fixtures.mjs declares no guard fixture with an expectation — the suite cannot be asked in both directions",
        );
      } else {
        for (const direction of ["refused", "admitted"]) {
          if (!declared.some((entry) => entry.expect === direction))
            failures.push(
              `no guard fixture is declared '${direction}' — a guard that is only asked one way can only get stricter`,
            );
        }
        if (!existsSync(suite)) {
          failures.push(
            "e2e/tests/extension-guard-reach.test.ts is missing: nothing asks the guard about the fixtures it declares",
          );
        } else if (!readText(suite).includes("GUARD_FIXTURES")) {
          failures.push(
            "e2e/tests/extension-guard-reach.test.ts does not read GUARD_FIXTURES — a declared expectation nobody asserts is a comment",
          );
        }
        if (verbose) notes.push(`guard fixtures: ${declared.length} declared`);
      }
    }
  }

  // ── 15. a harness that implements a port is spawned by a suite ─────
  //
  // The two authorisation-adjacent ports exist because the same question asked twice
  // drifts: `compareAndSet` orders a decision, `adopt` applies a peer's belief, and each
  // has a harness that implements it across a process boundary. A harness nobody spawns is
  // the cheapest way to have both — it type-checks, it reads like evidence, and nothing
  // ever runs it.
  const harnessDir = resolve(root, "e2e/harness");
  const testsDir = resolve(root, "e2e/tests");
  if (existsSync(harnessDir)) {
    // No tests directory is not an exemption: it is the state in which every harness is
    // spawned by nothing, which is the finding this rule exists to make.
    const suites = existsSync(testsDir)
      ? readdirSync(testsDir)
          .filter((name) => name.endsWith(".test.ts"))
          .map((name) => ({ name, text: readText(join(testsDir, name)) }))
      : [];
    const harnessFiles = readdirSync(harnessDir);
    // A harness spawned through a helper is spawned. `raft-node.mjs` is started by
    // `spawnRaftNode` in `support.ts`, which every cluster suite calls; reading only the
    // suites would call that harness unrun while a dozen suites were running it.
    const spawnHelpersFor = (harness) =>
      harnessFiles
        .filter((name) => /\.(ts|mjs)$/.test(name) && name !== harness)
        .flatMap((name) =>
          [
            ...readText(join(harnessDir, name)).matchAll(
              /export function (\w+)\(([\s\S]*?)\n\}/g,
            ),
          ]
            .filter(
              (match) =>
                match[0].includes(harness) && /\bspawn\s*\(/.test(match[0]),
            )
            .map((match) => match[1]),
        );

    for (const harness of harnessFiles.filter((name) =>
      name.endsWith(".mjs"),
    )) {
      const body = readText(join(harnessDir, harness));
      if (!/compareAndSet\s*[:(]|\.adopt\(/.test(body)) continue;
      const helpers = spawnHelpersFor(harness);
      const spawned = suites.some(
        (suite) =>
          (suite.text.includes(harness) && /\bspawn\(/.test(suite.text)) ||
          helpers.some((helper) =>
            new RegExp(`\\b${helper}\\s*\\(`).test(suite.text),
          ),
      );
      if (!spawned) {
        failures.push(
          `e2e/harness/${harness} implements an ordering or adoption port and no suite spawns it — a harness nobody runs is not evidence`,
        );
      }
    }
  }

  // ── 16. a unit test does not assert that a workspace package loads ──
  //
  // The unit job builds nothing: it runs `vitest` over `src`, so a specifier equal to a
  // workspace package resolves through that package's `exports` to a `dist` the run never
  // produced. IT-274 shipped one such case — `expect(() => load('@agentix-e/db-node/
  // extension')).not.toThrow()` — which passed on the machine where `pnpm build` had run
  // and failed on the runner with `MODULE_NOT_FOUND`, a red that named the test rather
  // than the assumption. What a unit case can honestly assert about a loader is the
  // decision (this refusal is not the guard's), never the artefact.
  const workspaceNames = [...new Set(packages.map((pkg) => pkg.name))];
  for (const pkg of packages) {
    const src = join(pkg.dir, "src");
    if (!existsSync(src)) continue;
    for (const file of walk(
      src,
      (entry) => entry.endsWith(".ts") && entry.includes("/__tests__/"),
    )) {
      const findings = findArtefactAssertions({
        source: readText(file),
        fileName: file,
        workspaceNames,
      });
      for (const finding of findings) {
        failures.push(
          `${toPosix(file)}:${finding.line}: asserts that workspace package '${finding.packageName}' loads — the unit job builds nothing, so this reads a dist that may not exist; assert what the code decided instead`,
        );
      }
    }
  }

  // ── 17. the reach guard is asked in three spellings ────────────────
  //
  // One target, three ways to name it: the package's name, an absolute path that resolves to
  // it, and a `..` that walks to it. The three are not redundant — a guard that reads the
  // request cannot see the path, and a guard that reads the resolution can — and issue #5's
  // whole content is that the suite could not tell them apart because it only ever spelled
  // the name. The fixture list declares the spelling and the suite has to name every case, so
  // a declaration nobody asserts is a failure rather than a comment.
  if (existsSync(guardSuite) && existsSync(guardFixtures)) {
    const suiteText = readText(guardSuite);
    const declaredSpellings = [
      ...readText(guardFixtures).matchAll(
        /name:\s*'([^']+)',\s*expect:\s*'(refused|admitted)'[^}]*spelling:\s*'(\w+)'/g,
      ),
    ].map((match) => ({
      name: match[1],
      expect: match[2],
      spelling: match[3],
    }));
    for (const spelling of ["name", "absolute", "relative"]) {
      const matching = declaredSpellings.filter(
        (entry) => entry.spelling === spelling && entry.expect === "refused",
      );
      if (matching.length === 0) {
        failures.push(
          `guard rule: no fixture declares a reach by '${spelling}' — one target has three spellings, and a suite that only names it cannot tell a request predicate from a resolution predicate`,
        );
      }
      for (const entry of matching) {
        if (!suiteText.includes(entry.name)) {
          failures.push(
            `e2e/tests/extension-guard-reach.test.ts does not name '${entry.name}' — a declared '${spelling}' spelling no case asserts is a comment`,
          );
        }
      }
    }
    if (verbose)
      notes.push(`guard spellings: ${declaredSpellings.length} declared`);
  }

  // ── 18. an error class belongs to one package ─────────────────────
  //
  // A caller discriminates a refusal by `instanceof` and by `name`, and neither works across
  // two packages that ship the same one. This is not hypothetical: `@agentix-e/db-cluster` and
  // `@agentix-e/db-node` each exported a `DecisionNotOrderedError`, so the store's wrapper held
  // the cluster's refusal on `cause` and `error.leaderId` was `null` on every member — issue
  // #5's fourth finding, found by reading a stack trace rather than by a failing test.
  const errorOwners = new Map();
  for (const pkg of packages) {
    const src = join(pkg.dir, "src");
    if (!existsSync(src)) continue;
    for (const file of walk(
      src,
      (entry) => entry.endsWith(".ts") && !entry.includes("/__tests__/"),
    )) {
      for (const match of readText(file).matchAll(
        /export class (\w*Error)\b/g,
      )) {
        const owners = errorOwners.get(match[1]) ?? new Set();
        owners.add(pkg.name);
        errorOwners.set(match[1], owners);
      }
    }
  }
  for (const [name, owners] of errorOwners) {
    if (owners.size > 1) {
      failures.push(
        `error class '${name}' is exported by ${[...owners].join(", ")} — a caller cannot discriminate it by instanceof or by name; rename one, and forward the fields a caller retries on`,
      );
    }
  }
  if (verbose) notes.push(`error classes: ${errorOwners.size} unique names`);

  return { failures, notes, packages, turboTasks };
}

/**
 * What the gate has to say, and the exit code that says it.
 *
 * The sinks are parameters for the same reason they are in `check-script-coverage`:
 * a default of `console.log` is a branch only the command line reaches, and it is the
 * branch a reader is most likely to change.
 */
export function report({ failures, notes, packages, turboTasks }, options) {
  const { log, error } = options;

  if (options.verbose) for (const note of notes) log(`ok   ${note}`);

  if (failures.length) {
    error(`check-gates: ${failures.length} structural problem(s)`);
    for (const failure of failures) error(`  ✗ ${failure}`);
    return 1;
  }

  log(
    `check-gates: ${packages.length} packages, ${turboTasks.size} turbo tasks — every gate is wired`,
  );
  return 0;
}

/**
 * The package declaration block a manifest carries.
 *
 * `stack` is the host-neutral field; `novadb` remains accepted as a legacy alias so
 * existing manifests and consumers keep working. A manifest that carries both must
 * carry the same block twice (checked where packages are read).
 */
export function declarationBlock(manifest) {
  const stack = manifest?.stack;
  if (stack !== undefined && stack !== null && typeof stack === "object")
    return stack;
  const novadb = manifest?.novadb;
  if (novadb !== undefined && novadb !== null && typeof novadb === "object")
    return novadb;
  return {};
}

export async function run(root = ROOT, options) {
  return report(await audit(root, options), options);
}

/** Whether this module was started as the program. */
/**
 * The jobs `ci.yml` declares, in the order they appear.
 *
 * Only the `jobs:` section counts: a two-space key before it is an event name, and
 * a two-space key inside a job is a field of that job. Exported because the rule it
 * serves — every job must be in the summary's `needs` — is only as good as this
 * reading, and a reading is a thing to test rather than to trust.
 */
export function declaredJobs(workflowText) {
  const text = String(workflowText)
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const jobs = text.match(/^jobs:\s*$/m);
  if (!jobs) return [];
  return [...text.slice(jobs.index).matchAll(/^ {2}([a-zA-Z][\w-]*):\s*$/gm)]
    .map((match) => match[1])
    .filter((name) => name !== "ci-summary");
}

/**
 * Which `test:*` scripts no workflow names.
 *
 * The commands are `pnpm --filter … run test:<name>`, so the match is on
 * `run <name>` followed by whitespace or the end of the line — a prefix match
 * would let `run test:cluster` stand in for `test:cluster-control-plane`, which
 * is exactly the false pass this rule exists to remove.
 *
 * @param {Record<string, string>} scripts
 * @param {string} workflowText
 * @returns {string[]}
 */
export function unrunSuites(scripts, workflowText) {
  const text = String(workflowText);
  return Object.keys(scripts ?? {})
    .filter((name) => name.startsWith("test:"))
    .filter((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return !new RegExp(`run ${escaped}(?=\\s|$)`).test(text);
    });
}

export function isEntryPoint(entry, moduleUrl = import.meta.url) {
  return entry ? moduleUrl === pathToFileURL(entry).href : false;
}

if (isEntryPoint(process.argv[1])) {
  // `audit` awaits a dynamic import, so the exit code has to be awaited too.
  run(ROOT, {
    log: console.log,
    error: console.error,
    verbose: process.argv.includes("--verbose"),
  }).then((code) => process.exit(code));
}
