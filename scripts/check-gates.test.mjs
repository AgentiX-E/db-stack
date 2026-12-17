/**
 * Tests for the structural gate.
 *
 * Every rule in `check-gates` was previously asserted the same way: point the gate at
 * this repository, read the output, and believe it. That proves the rules hold *here*
 * and says nothing about what they would do to a tree that was wrong — which is the
 * only thing a gate is for.
 *
 * So the gate is a function of the tree it reads, and these cases build trees: one that
 * is clean, and then one per rule, each wrong in exactly one way. A case that expects a
 * failure asserts the sentence it fails with, because a gate whose message does not name
 * the file it is about is a gate that sends its reader looking.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  audit,
  declaredJobs,
  declarationBlock,
  expandMatrix,
  expandWorkflow,
  isEntryPoint,
  matrixFor,
  readIncludePatterns,
  report,
  run,
  unrunSuites,
  vitestFilterPaths,
} from "./check-gates.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * A workspace that satisfies every rule, in miniature.
 *
 * One package, one turbo task per script, one workflow step per script, one mutation
 * target that names its own package and a test config that declares what it covers and
 * how long it may take. Every mutation below removes or corrupts exactly one of these.
 */
const FILES = {
  "package.json": JSON.stringify({
    name: "fixture",
    scripts: {
      build: "tsc -p tsconfig.json",
      "lint:scripts": "eslint scripts/ mutation/ *.mjs",
      "test:mutation:one": "node scripts/mutation.mjs one",
    },
  }),
  "tsconfig.json": "{}\n",
  "pnpm-workspace.yaml": "packages:\n  - one\n",
  "turbo.json": JSON.stringify({ tasks: { build: {}, test: {} } }),
  ".gitignore": "reports/mutation/\n.stryker-tmp/\n",
  "stryker.config.mjs":
    "export const IN_PLACE_FLAG = '--inPlace';\n" +
    "export default () => {\n  throw new Error('a target is required');\n};\n",
  "mutation/targets.mjs":
    "export const TARGETS = {\n" +
    "  one: {\n" +
    "    mutate: ['one/src/**/*.ts'],\n" +
    "    testConfig: 'one/vitest.config.ts',\n" +
    "    thresholds: { break: 70 },\n" +
    "  },\n" +
    "};\n" +
    "export const SHARED = { timeoutMS: 30000 };\n",
  "scripts/mutation.mjs":
    "// the runner, present so the gate finds it\nexport const run = () => {};\n",
  ".github/workflows/ci.yml":
    "jobs:\n  build:\n    steps:\n" +
    "      - run: pnpm run build\n" +
    "      - run: pnpm lint:root\n" +
    "      - run: pnpm -w run test:mutation:one\n",
  "one/package.json": JSON.stringify({
    name: "@scope/one",
    novadb: {
      contract: {
        contractId: "one",
        contractVersion: "1.0.0",
        compatibilityLevel: "exact",
        scope: "process",
        ownedBy: "@scope/one",
      },
    },
    scripts: {
      build: "tsc -p tsconfig.json",
      lint: "eslint .",
      test: "vitest run",
      "test:mutation": "pnpm -w run test:mutation:one",
    },
  }),
  "one/tsconfig.json": "{}\n",
  "one/vitest.config.ts":
    "export default {\n  test: {\n" +
    "    include: ['src/**/*.test.ts'],\n" +
    "    testTimeout: 10000,\n    hookTimeout: 10000,\n" +
    "  },\n};\n",
  "one/src/one.ts": "export const one = 1;\n",
  "one/src/__tests__/one.test.ts": "export const covered = true;\n",
};

/** Write `files` into a fresh directory and hand it to `body`, then remove it. */
async function withTree(files, body) {
  const dir = mkdtempSync(join(tmpdir(), "check-gates-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The clean tree, with one edit applied. */
const auditWith = (edit) =>
  withTree(FILES, async (dir) => {
    if (edit) await edit(dir);
    return audit(dir);
  });

const write = (dir, path, content) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};

const readOf = (path) => JSON.parse(FILES[path]);

test("a clean tree has nothing to report", async () => {
  const { failures, notes, packages, turboTasks } = await auditWith();

  assert.deepEqual(failures, []);
  assert.equal(packages.length, 1);
  assert.equal(packages[0].name, "@scope/one");
  assert.equal(turboTasks.size, 2);
  assert.deepEqual(notes, [], "notes are only collected in verbose mode");
});

test("a clean tree reports its notes in verbose mode, and only then", async () => {
  const quiet = await auditWith();
  assert.deepEqual(quiet.notes, []);

  const loud = await withTree(FILES, (dir) => audit(dir, { verbose: true }));
  assert.ok(loud.notes.some((note) => note.includes("tsconfig.json is wired")));
  assert.ok(
    loud.notes.some((note) => note.includes("is invoked by a workflow")),
  );
  assert.ok(loud.notes.some((note) => note.includes("file(s) for one/src")));
});

test("a workspace with no packages is a finding, not an empty pass", async () => {
  const { failures, packages } = await auditWith((dir) =>
    rmSync(join(dir, "one"), { recursive: true, force: true }),
  );

  assert.deepEqual(packages, []);
  assert.equal(failures[0], "workspace discovery found no packages");
  // Everything that depended on the package goes with it. The point of the case is that
  // an empty workspace is *said* rather than passed, not that it is said quietly.
  assert.ok(failures.length > 1);
});

test("a tsconfig nothing references is an orphan", async () => {
  const { failures } = await auditWith((dir) =>
    write(dir, "one/tsconfig.extra.json", "{}\n"),
  );

  assert.deepEqual(failures, [
    "@scope/one: tsconfig.extra.json exists but no script references it — an orphan configuration is not a gate",
  ]);
});

test("a tsconfig extended by another config is wired, because it is imported rather than executed", async () => {
  const { failures } = await auditWith((dir) => {
    write(dir, "one/tsconfig.base.json", "{}\n");
    write(
      dir,
      "one/tsconfig.json",
      JSON.stringify({ extends: "./tsconfig.base.json" }),
    );
  });

  assert.deepEqual(failures, []);
});

test("a config that does not parse is left to tsc rather than reported twice", async () => {
  const { failures } = await auditWith((dir) => {
    write(dir, "one/tsconfig.base.json", "{ not json");
    write(
      dir,
      "one/tsconfig.json",
      JSON.stringify({ extends: "./tsconfig.base.json" }),
    );
  });

  // The broken file is still cited by the working config, so rule 1 is satisfied;
  // parsing it is tsc's job and the gate stays out of the way.
  assert.deepEqual(failures, []);
});

test("a script that names a file which does not exist points at air", async () => {
  const { failures } = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    manifest.scripts.test = "vitest run --config missing.config.ts";
    write(dir, "one/package.json", JSON.stringify(manifest));
  });

  assert.deepEqual(failures, [
    '@scope/one: script "test" references missing.config.ts, which does not exist',
  ]);
});

test("a tsc target without an extension is checked as a path too", async () => {
  const { failures } = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    manifest.scripts.typecheck = "tsc -p tsconfig.gone";
    write(dir, "one/package.json", JSON.stringify(manifest));
  });

  assert.deepEqual(failures, [
    '@scope/one: script "typecheck" runs tsc -p tsconfig.gone, which does not exist',
  ]);
});

test("a vitest filter that names a directory nobody has is a gate over no work", async () => {
  const { failures } = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    // The shape the three-package split left behind: `test:integration` still named
    // `packages/core/...` after the modules moved under `packages/node/`. The filter has
    // no extension, so the path rule beside this one could not see it, and the first
    // thing to run the script was CI — where vitest exits 1 with "No test files found".
    manifest.scripts["test:integration"] =
      "vitest run packages/core/src/__tests__/e2e";
    write(dir, "one/package.json", JSON.stringify(manifest));
  });

  assert.deepEqual(failures, [
    '@scope/one: script "test:integration" runs vitest over packages/core/src/__tests__/e2e, which does not exist — the filter matches no file, and vitest exits 1 on that',
    // Rule 11 also speaks, and it is right to: nothing in this tree runs it either.
    '@scope/one defines "test:integration" but no workflow step runs it — a suite nobody runs is a green that proves nothing',
  ]);
});

test("a vitest filter that names a directory which is there, or a glob, passes", async () => {
  const { failures } = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    manifest.scripts["test:unit"] =
      'vitest run src --exclude "src/**/*.test.ts"';
    manifest.scripts["test:all"] = "vitest run";
    write(dir, "one/package.json", JSON.stringify(manifest));
    // Rule 11 asks who runs them; this case is about the filter paths, so it says.
    write(
      dir,
      ".github/workflows/ci.yml",
      FILES[".github/workflows/ci.yml"] +
        "      - run: pnpm --filter @scope/one run test:unit\n" +
        "      - run: pnpm --filter @scope/one run test:all\n",
    );
  });

  assert.deepEqual(failures, []);
});

test("the vitest filter paths are the arguments, without flags, quotes or a trailing slash", () => {
  assert.deepEqual(vitestFilterPaths("vitest run"), []);
  assert.deepEqual(vitestFilterPaths("tsc -p tsconfig.json"), []);
  assert.deepEqual(
    vitestFilterPaths('vitest run "packages/node/src/__tests__/e2e/"'),
    ["packages/node/src/__tests__/e2e"],
  );
  assert.deepEqual(
    vitestFilterPaths(
      "vitest run --coverage --reporter=json --outputFile=coverage/x.json tests/",
    ),
    ["tests"],
  );
  assert.deepEqual(
    vitestFilterPaths('vitest run --exclude "src/**/*.test.ts" src'),
    [],
    "a glob is vitest's to resolve, and a bare word is not a path",
  );
});

test("a version-looking argument is not treated as a path", async () => {
  const { failures } = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    manifest.scripts.publish = "npm publish --tag 1.2.3";
    write(dir, "one/package.json", JSON.stringify(manifest));
  });

  assert.deepEqual(failures, []);
});

test("a turbo task that turbo.json does not declare is a finding, in a package and in the root", async () => {
  const inPackage = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    manifest.scripts.all = "turbo run nope";
    write(dir, "one/package.json", JSON.stringify(manifest));
  });
  assert.deepEqual(inPackage.failures, [
    '@scope/one: script "all" runs turbo task "nope", not declared in turbo.json',
  ]);

  // The root manifest is not a workspace package. Leaving it out of this rule was the
  // shape of the `coverage:merge` failure the gate exists for, one layer up.
  const inRoot = await auditWith((dir) => {
    const manifest = readOf("package.json");
    manifest.scripts.all = "turbo run nope";
    write(dir, "package.json", JSON.stringify(manifest));
  });
  assert.deepEqual(inRoot.failures, [
    'fixture: script "all" runs turbo task "nope", not declared in turbo.json',
  ]);
});

test("a turbo task no package implements would run nothing and pass", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      "turbo.json",
      JSON.stringify({ tasks: { build: {}, test: {}, orphan: {} } }),
    ),
  );

  assert.deepEqual(failures, [
    'turbo.json declares task "orphan" that no package implements — it would run nothing and pass',
  ]);
});

test("a turbo task that is persistent or extends another is exempt, because it does not need an implementer", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      "turbo.json",
      JSON.stringify({
        tasks: {
          build: {},
          test: {},
          dev: { persistent: true },
          lint: { extends: ["build"] },
        },
      }),
    ),
  );

  assert.deepEqual(failures, []);
});

test("a workflow that runs a root script which does not exist is a finding", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm run build\n      - run: pnpm run nope\n      - run: pnpm lint:root\n",
    ),
  );

  assert.ok(
    failures.includes(
      'ci.yml:5 runs "pnpm run nope" but the root package does not define it',
    ),
    failures.join("\n"),
  );
});

test("a workflow that runs a script in a package which does not define it is a finding", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm --filter @scope/one run nope\n      - run: pnpm lint:root\n",
    ),
  );

  assert.ok(
    failures.includes(
      'ci.yml:4 runs "nope" in @scope/one, which does not define it',
    ),
    failures.join("\n"),
  );
});

test("a workflow may name a package by directory, and a matrix expression is not guessed at", async () => {
  const byDirectory = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm --filter ./one run build\n" +
        "      - run: pnpm --filter ${{ matrix.package }} run build\n" +
        "      - run: pnpm -w run test:mutation:one\n      - run: pnpm lint:root\n",
    ),
  );
  assert.deepEqual(byDirectory.failures, []);

  // `./one...` is turbo's dependency syntax for the same directory.
  const turboSyntax = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm --filter ./one... run build\n" +
        "      - run: pnpm -w run test:mutation:one\n      - run: pnpm lint:root\n",
    ),
  );
  assert.deepEqual(turboSyntax.failures, []);
});

test("a filter naming no package is reported rather than ignored", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm --filter ghcr.io/nope run build\n      - run: pnpm lint:root\n",
    ),
  );

  assert.ok(
    failures.includes(
      'workflow filter "ghcr.io/nope" does not name a workspace package',
    ),
    failures.join("\n"),
  );
});

test("a workflow turbo step must name a declared task that some package implements", async () => {
  const undeclared = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm --filter=@scope/one turbo run nope\n" +
        "      - run: pnpm -w run test:mutation:one\n      - run: pnpm lint:root\n",
    ),
  );
  assert.deepEqual(undeclared.failures, [
    'ci.yml:4 runs turbo task "nope", not declared',
  ]);

  const unimplemented = await auditWith((dir) => {
    write(
      dir,
      "turbo.json",
      JSON.stringify({
        tasks: { build: {}, test: {}, orphan: { extends: ["build"] } },
      }),
    );
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm --filter=@scope/one turbo run orphan\n" +
        "      - run: pnpm -w run test:mutation:one\n      - run: pnpm lint:root\n",
    );
  });
  assert.deepEqual(unimplemented.failures, [
    'ci.yml:4 runs turbo task "orphan" that no package implements',
  ]);
});

test("a commented-out command is prose, not a command", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      # - run: pnpm run nope\n" +
        "      - run: pnpm run build\n" +
        "      - run: pnpm -w run test:mutation:one\n      - run: pnpm lint:root\n",
    ),
  );

  assert.deepEqual(failures, []);
});

test("a mutation target without a break threshold is a report, not a gate", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      "mutation/targets.mjs",
      "export const TARGETS = {\n" +
        "  one: {\n    mutate: ['one/src/**/*.ts'],\n" +
        "    testConfig: 'one/vitest.config.ts',\n    thresholds: {},\n  },\n};\n" +
        "export const SHARED = { timeoutMS: 30000 };\n",
    ),
  );

  assert.deepEqual(failures, [
    'mutation target "one": no numeric thresholds.break — a score nobody fails on is a report, not a gate',
  ]);
});

test("a mutate pattern that matches nothing would report a perfect score over no mutants", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      "mutation/targets.mjs",
      "export const TARGETS = {\n" +
        "  one: {\n    mutate: [],\n" +
        "    testConfig: 'one/vitest.config.ts',\n    thresholds: { break: 70 },\n  },\n};\n" +
        "export const SHARED = { timeoutMS: 30000 };\n",
    ),
  );

  assert.deepEqual(failures, ['mutation target "one": mutates nothing']);
});

test("a mutate pattern that matches no file names the pattern", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      "mutation/targets.mjs",
      "export const TARGETS = {\n" +
        "  one: {\n    mutate: ['one/src/**/*.gone'],\n" +
        "    testConfig: 'one/vitest.config.ts',\n    thresholds: { break: 70 },\n  },\n};\n" +
        "export const SHARED = { timeoutMS: 30000 };\n",
    ),
  );

  assert.deepEqual(failures, [
    'mutation target "one": mutate pattern "one/src/**/*.gone" matches no file',
  ]);
});

test("the include list is read from code, not from prose", async () => {
  // IT-216: the first parser ran a quoted-string regex over everything between
  // the first `[` and the first `]`. A comment inside the array that said "the
  // detector's remaining suites" opened a string at the apostrophe and closed it
  // at the next one, and the words between them were reported as a pattern that
  // matched no file. This is that config, plus the two other shapes comments
  // take: a bracket in a comment, and a quote in a block comment.
  const source =
    "export default {\n  test: {\n    include: [\n" +
    "      // the detector's remaining suites\n" +
    "      'src/a.test.ts',\n" +
    "      /* a pattern that ends in ] is still a comment */\n" +
    '      "src/b.test.ts",\n' +
    '      // and one that says "no quotes" too\n' +
    "      'src/c.test.ts',\n" +
    "    ],\n" +
    "    testTimeout: 1_000,\n    hookTimeout: 1_000,\n  },\n};\n";

  assert.deepEqual(readIncludePatterns(source), [
    "src/a.test.ts",
    "src/b.test.ts",
    "src/c.test.ts",
  ]);

  assert.equal(readIncludePatterns("export default { test: {} };"), null);
  assert.deepEqual(
    readIncludePatterns("export default { test: { include: [] } };"),
    [],
  );

  // An escaped quote belongs to the string rather than ending it, and an array
  // that is never closed still yields what it declared: the gate then reports
  // "this file names no test", which is a better answer than a crash inside the
  // checker that was supposed to explain the mistake.
  assert.deepEqual(
    readIncludePatterns("export default { include: ['src/a\\'b.test.ts'] };"),
    ["src/a'b.test.ts"],
  );
  assert.deepEqual(
    readIncludePatterns("export default { include: ['src/a.test.ts'"),
    ["src/a.test.ts"],
  );

  // A slash that does not open a comment, and a nested bracket: the reader has
  // to keep walking instead of treating either as the end of the array.
  assert.deepEqual(
    readIncludePatterns(
      "export default { include: [ /x, ['src/a.test.ts'], 'src/b.test.ts' ] }",
    ),
    ["src/a.test.ts", "src/b.test.ts"],
  );

  // Three ways the text can end early, each a branch the reader has to take
  // without a closing token to take it on: an escape as the last character, a
  // line comment with no newline after it, and a block comment that never ends.
  assert.deepEqual(readIncludePatterns("export default { include: ['src/a\\"), [
    "src/a",
  ]);
  assert.deepEqual(
    readIncludePatterns("export default { include: ['src/a.test.ts'] // tail"),
    ["src/a.test.ts"],
  );
  assert.deepEqual(
    readIncludePatterns("export default { include: ['src/a.test.ts'] /* tail"),
    ["src/a.test.ts"],
  );
});

test("a test config that does not exist, declares no include, or covers nothing", async () => {
  const target = (testConfig) =>
    "export const TARGETS = {\n" +
    "  one: {\n    mutate: ['one/src/**/*.ts'],\n" +
    `    testConfig: '${testConfig}',\n    thresholds: { break: 70 },\n  },\n};\n` +
    "export const SHARED = { timeoutMS: 30000 };\n";

  const missing = await auditWith((dir) =>
    write(dir, "mutation/targets.mjs", target("one/gone.config.ts")),
  );
  assert.deepEqual(missing.failures, [
    'mutation target "one": testConfig "one/gone.config.ts" does not exist',
  ]);

  const noInclude = await auditWith((dir) => {
    write(dir, "mutation/targets.mjs", target("one/vitest.config.ts"));
    write(dir, "one/vitest.config.ts", "export default { test: {} };\n");
  });
  assert.ok(
    noInclude.failures.includes(
      'mutation target "one": one/vitest.config.ts declares no include list — the verdict would come from the whole suite',
    ),
    noInclude.failures.join("\n"),
  );

  const emptyInclude = await auditWith((dir) => {
    write(dir, "mutation/targets.mjs", target("one/vitest.config.ts"));
    write(
      dir,
      "one/vitest.config.ts",
      "export default { test: { include: ['src/gone/*.ts'] } };\n",
    );
  });
  assert.ok(
    emptyInclude.failures.includes(
      'mutation target "one": one/vitest.config.ts includes "src/gone/*.ts", which matches no test file',
    ),
    emptyInclude.failures.join("\n"),
  );
});

test("a test timeout at or above the runner's cap would record a hang as an abandoned mutant", async () => {
  const missing = await auditWith((dir) =>
    write(
      dir,
      "one/vitest.config.ts",
      "export default { test: { include: ['src/**/*.test.ts'] } };\n",
    ),
  );
  assert.equal(missing.failures.length, 2);
  assert.match(missing.failures[0], /does not declare testTimeout/);
  assert.match(missing.failures[1], /does not declare hookTimeout/);

  // Two settings on one line are two settings: the check reads the code on a line, so
  // where on the line it sits does not decide whether it is seen.
  const atCap = await auditWith((dir) =>
    write(
      dir,
      "one/vitest.config.ts",
      "export default { test: { include: ['src/**/*.test.ts'], testTimeout: 30000, hookTimeout: 60000 } };\n",
    ),
  );
  assert.match(
    atCap.failures[0],
    /sets testTimeout 30000ms, at or above the runner's 30000ms cap/,
  );
  assert.match(atCap.failures[1], /sets hookTimeout 60000ms/);

  // A number quoted in a comment is prose: the check reads the assignment only.
  const quoted = await auditWith((dir) =>
    write(
      dir,
      "one/vitest.config.ts",
      "// was testTimeout: 60000, now below the cap\nexport default { test: { include: ['src/**/*.test.ts'], testTimeout: 10_000, hookTimeout: 10_000 } };\n",
    ),
  );
  assert.deepEqual(quoted.failures, []);
});

test("a suite that imports a mutated file judges it, or says why it does not", async () => {
  // The relation is the import graph. `RaftTcpTransport.partition.test.ts` imported
  // the transport, was never added to the include list, and every mutant in
  // `applyFilter` was reported `NoCoverage` — a verdict that reads as "a test
  // disagreed" and means "no test was asked".
  const TARGET = "mutation/targets.mjs";
  const target = (mutate) =>
    "export const TARGETS = {\n" +
    "  one: {\n" +
    `    mutate: [${mutate.map((file) => `'${file}'`).join(", ")}],\n` +
    "    testConfig: 'one/vitest.config.ts',\n    thresholds: { break: 70 },\n  },\n};\n" +
    "export const SHARED = { timeoutMS: 30000 };\n";
  const config = (dir, include) =>
    write(
      dir,
      "one/vitest.config.ts",
      `export default { test: { include: ${JSON.stringify(include)}, testTimeout: 10000, hookTimeout: 10000 } };\n`,
    );
  const importsOne = (dir) =>
    write(
      dir,
      "one/src/__tests__/two.test.ts",
      "import { one } from '../one';\nexport const two = one;\n",
    );

  const forgotten = await auditWith((dir) => {
    write(dir, TARGET, target(["one/src/one.ts"]));
    config(dir, ["src/__tests__/one.test.ts"]);
    importsOne(dir);
  });
  assert.deepEqual(forgotten.failures, [
    'mutation target "one": src/__tests__/two.test.ts imports one and is not in one/vitest.config.ts — its mutants are reported as NoCoverage ("no test was asked"), not as survivors; add it to the include list, or declare it in mutation/exclusions.json with a reason',
  ]);

  const declared = (dir, entry) => {
    write(dir, TARGET, target(["one/src/one.ts"]));
    config(dir, ["src/__tests__/one.test.ts"]);
    importsOne(dir);
    write(
      dir,
      "mutation/exclusions.json",
      JSON.stringify({ targets: { one: entry } }, null, 2),
    );
  };

  const withReason = await auditWith((dir) =>
    declared(dir, {
      "src/__tests__/two.test.ts":
        "a process per mutant is outside the per-mutant budget, and the path has its own e2e case",
    }),
  );
  assert.deepEqual(withReason.failures, []);

  const withoutReason = await auditWith((dir) =>
    declared(dir, { "src/__tests__/two.test.ts": "because" }),
  );
  assert.deepEqual(withoutReason.failures, [
    'mutation/exclusions.json: "one" declares "src/__tests__/two.test.ts" without a reason — an omission is a decision and has to say so',
  ]);

  const staleBecauseJudged = await auditWith((dir) => {
    write(dir, TARGET, target(["one/src/one.ts"]));
    config(dir, ["src/__tests__/one.test.ts", "src/__tests__/two.test.ts"]);
    importsOne(dir);
    write(
      dir,
      "mutation/exclusions.json",
      JSON.stringify({
        targets: {
          one: {
            "src/__tests__/two.test.ts":
              "an exclusion that outlived its reason, kept here for review",
          },
        },
      }),
    );
  });
  assert.deepEqual(staleBecauseJudged.failures, [
    'mutation/exclusions.json: "one" declares "src/__tests__/two.test.ts", which is in one/vitest.config.ts anyway — a stale exclusion',
  ]);

  const staleBecauseGone = await auditWith((dir) => {
    write(dir, TARGET, target(["one/src/one.ts"]));
    config(dir, ["src/__tests__/one.test.ts"]);
    write(
      dir,
      "mutation/exclusions.json",
      JSON.stringify({
        targets: {
          one: { "src/__tests__/gone.test.ts": "a file that no longer exists" },
        },
      }),
    );
  });
  assert.deepEqual(staleBecauseGone.failures, [
    'mutation/exclusions.json: "one" declares "src/__tests__/gone.test.ts", which does not exist',
  ]);

  const staleBecauseUnrelated = await auditWith((dir) => {
    write(dir, TARGET, target(["one/src/one.ts"]));
    config(dir, ["src/__tests__/one.test.ts"]);
    // Outside the include list on purpose: the finding under test is the other one.
    write(dir, "one/src/other/three.test.ts", "export const three = 3;\n");
    write(
      dir,
      "mutation/exclusions.json",
      JSON.stringify({
        targets: {
          one: {
            "src/other/three.test.ts":
              "declared, but it reads nothing that is mutated",
          },
        },
      }),
    );
  });
  assert.deepEqual(staleBecauseUnrelated.failures, [
    'mutation/exclusions.json: "one" declares "src/other/three.test.ts", which imports no mutated module — a stale exclusion',
  ]);

  // A suite that boots a real cluster or a child process is out by directory: the
  // per-mutant budget is a unit-level budget, and the rule says so once.
  const integration = await auditWith((dir) => {
    write(dir, TARGET, target(["one/src/one.ts"]));
    config(dir, ["src/__tests__/one.test.ts"]);
    write(
      dir,
      "one/src/__tests__/integration/wired.test.ts",
      "import { one } from '../../one';\nexport const wired = one;\n",
    );
  });
  assert.deepEqual(integration.failures, []);

  // The mutated file's name is what the import is matched on, so a target that
  // mutates a directory of files is matched file by file.
  const several = await auditWith((dir) => {
    write(dir, "one/src/other.ts", "export const other = 2;\n");
    write(dir, TARGET, target(["one/src/one.ts", "one/src/other.ts"]));
    config(dir, ["src/__tests__/one.test.ts"]);
    write(
      dir,
      "one/src/__tests__/two.test.ts",
      "import { one } from '../one';\nimport { other } from '../other';\nexport const two = one + other;\n",
    );
  });
  assert.deepEqual(several.failures, [
    'mutation target "one": src/__tests__/two.test.ts imports one, other and is not in one/vitest.config.ts — its mutants are reported as NoCoverage ("no test was asked"), not as survivors; add it to the include list, or declare it in mutation/exclusions.json with a reason',
  ]);
});

test("a target whose package is missing, or whose test:mutation does not delegate", async () => {
  const ghost = await auditWith((dir) =>
    write(
      dir,
      "mutation/targets.mjs",
      "export const TARGETS = {\n" +
        "  two: {\n    mutate: ['one/src/**/*.ts'],\n" +
        "    testConfig: 'one/vitest.config.ts',\n    thresholds: { break: 70 },\n  },\n};\n" +
        "export const SHARED = { timeoutMS: 30000 };\n",
    ),
  );
  assert.ok(
    ghost.failures.includes(
      'mutation target "two" names no workspace package — the target and its package directory are the same word by convention',
    ),
  );
  assert.ok(
    ghost.failures.some((line) =>
      line.includes('nothing in .github/workflows runs "test:mutation:two"'),
    ),
  );

  const noScript = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    delete manifest.scripts["test:mutation"];
    write(dir, "one/package.json", JSON.stringify(manifest));
  });
  assert.ok(
    noScript.failures.includes(
      '@scope/one: no "test:mutation" script — the gate is not runnable from its own package',
    ),
  );

  const notDelegating = await auditWith((dir) => {
    const manifest = readOf("one/package.json");
    manifest.scripts["test:mutation"] = "stryker run";
    write(dir, "one/package.json", JSON.stringify(manifest));
  });
  assert.ok(
    notDelegating.failures.includes(
      '@scope/one: "test:mutation" does not delegate to "test:mutation:one" — a run started in the package directory gets a sandbox with no parent',
    ),
  );
  assert.ok(
    notDelegating.failures.some((line) =>
      line.includes(
        '"test:mutation" runs something other than a root target ("stryker run")',
      ),
    ),
  );
});

test("a target no workflow invokes is a claim nobody checks", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      ".github/workflows/ci.yml",
      "jobs:\n  build:\n    steps:\n      - run: pnpm run build\n      - run: pnpm lint:root\n",
    ),
  );

  assert.deepEqual(failures, [
    'nothing in .github/workflows runs "test:mutation:one" — a gate no workflow executes is a claim nobody checks',
  ]);
});

test("a root script for a target the table does not declare is a name nobody can run", async () => {
  const { failures } = await auditWith((dir) => {
    const manifest = readOf("package.json");
    manifest.scripts["test:mutation:ghost"] = "node scripts/mutation.mjs ghost";
    write(dir, "package.json", JSON.stringify(manifest));
  });

  assert.deepEqual(failures, [
    'package.json defines "test:mutation:ghost" for a target that stryker.config.mjs does not declare',
  ]);
});

test("an in-place instrument, or none at all, is a finding", async () => {
  const noConfig = await auditWith((dir) =>
    rmSync(join(dir, "stryker.config.mjs")),
  );
  assert.ok(
    noConfig.failures.includes(
      "stryker.config.mjs is missing from the root — the mutation gate has no instrument",
    ),
  );

  const inPlace = await auditWith((dir) =>
    write(dir, "stryker.config.mjs", "export default () => ({});\n"),
  );
  assert.deepEqual(inPlace.failures, [
    "stryker.config.mjs does not refuse --inPlace — an in-place run is not a sandbox, and its verdicts cannot be trusted",
  ]);

  const noRunner = await auditWith((dir) =>
    rmSync(join(dir, "scripts/mutation.mjs")),
  );
  assert.ok(
    noRunner.failures.includes(
      "scripts/mutation.mjs is missing — nothing anchors the run to the repository root",
    ),
  );

  const badTable = await auditWith((dir) =>
    write(dir, "mutation/targets.mjs", "throw new Error('no');\n"),
  );
  assert.match(
    badTable.failures[0],
    /mutation\/targets\.mjs cannot be imported: no/,
  );
});

test("the mutation output directories have to be ignored, or a run stages its own output", async () => {
  const { failures } = await auditWith((dir) =>
    write(dir, ".gitignore", "node_modules/\n"),
  );

  assert.deepEqual(failures, [
    ".gitignore does not ignore reports/mutation/ — a mutation run would stage its own output",
    ".gitignore does not ignore .stryker-tmp/ — a mutation run would stage its own output",
  ]);
});

test("a dependency patch is a gate only if it is still applied, and says why it exists", async () => {
  const patched = (patchPath, body, lock) =>
    auditWith((dir) => {
      const manifest = readOf("package.json");
      manifest.pnpm = { patchedDependencies: { "some-dep@1.0.0": patchPath } };
      write(dir, "package.json", JSON.stringify(manifest));
      if (body !== null) write(dir, patchPath, body);
      write(dir, "pnpm-lock.yaml", lock ?? "");
    });

  const missing = await patched("patches/some-dep.patch", null);
  assert.ok(
    missing.failures.includes(
      'patchedDependencies names "some-dep@1.0.0" but patches/some-dep.patch does not exist',
    ),
  );

  const noMarker = await patched(
    "patches/some-dep.patch",
    "diff\n",
    "patches/some-dep.patch\n",
  );
  assert.ok(
    noMarker.failures.includes(
      "patches/some-dep.patch carries no PATCH(db-stack) marker, so it does not say why it exists",
    ),
  );

  const notLocked = await patched(
    "patches/some-dep.patch",
    "PATCH(db-stack)\n",
    "",
  );
  assert.ok(
    notLocked.failures.includes(
      "patches/some-dep.patch is not referenced by pnpm-lock.yaml, so --frozen-lockfile would not apply it",
    ),
  );

  const good = await patched(
    "patches/some-dep.patch",
    "PATCH(db-stack)\n",
    "patches/some-dep.patch\n",
  );
  assert.deepEqual(good.failures, []);
  assert.ok(
    good.notes.includes("patch some-dep@1.0.0 -> patches/some-dep.patch"),
  );
});

test("report says what the gate found, and its exit code says whether that is a pass", async () => {
  const lines = [];
  const errors = [];
  const sink = {
    log: (line) => lines.push(line),
    error: (line) => errors.push(line),
    verbose: false,
  };

  assert.equal(
    report(
      { failures: [], notes: [], packages: [1, 2], turboTasks: new Set(["a"]) },
      sink,
    ),
    0,
  );
  assert.deepEqual(lines, [
    "check-gates: 2 packages, 1 turbo tasks — every gate is wired",
  ]);

  lines.length = 0;
  const failing = report(
    {
      failures: ["something"],
      notes: ["a note"],
      packages: [],
      turboTasks: new Set(),
    },
    { ...sink, verbose: true },
  );
  assert.equal(failing, 1);
  assert.deepEqual(lines, ["ok   a note"]);
  assert.deepEqual(errors, [
    "check-gates: 1 structural problem(s)",
    "  ✗ something",
  ]);
});

test("the entry check answers for this module, another file, and no file at all", () => {
  assert.equal(isEntryPoint(resolve(ROOT, "scripts/check-gates.mjs")), true);
  assert.equal(isEntryPoint(resolve(ROOT, "scripts/check-english.mjs")), false);
  assert.equal(isEntryPoint(undefined), false);
});

test("the command line reports this repository as wired", async () => {
  const lines = [];
  const errors = [];

  const code = await run(ROOT, {
    log: (line) => lines.push(line),
    error: (line) => errors.push(line),
    verbose: false,
  });

  assert.deepEqual(errors, []);
  assert.equal(code, 0);
  assert.match(
    lines.join("\n"),
    /check-gates: \d+ packages, \d+ turbo tasks — every gate is wired/,
  );
});

test("a workspace pattern that names nothing, and a directory that is not a package", async () => {
  // `expand` walks each segment; a wildcard over a directory that does not exist is a
  // pattern nobody can satisfy, and a directory without a manifest is not a package.
  const { failures, packages } = await withTree(
    {
      ...FILES,
      "pnpm-workspace.yaml": "packages:\n  - one\n  - gone/*\n  - loose\n",
      "loose/README.md": "no manifest here\n",
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(
    packages.map((pkg) => pkg.name),
    ["@scope/one"],
  );
  assert.deepEqual(failures, []);
});

test("a manifest without a name or scripts falls back to its directory, and to no scripts", async () => {
  const { failures, packages } = await withTree(
    {
      ...FILES,
      "pnpm-workspace.yaml": "packages:\n  - one\n  - bare\n",
      "bare/package.json": JSON.stringify({}),
    },
    (dir) => audit(dir),
  );

  // The package is named by its directory when the manifest does not name it, so the
  // finding a reader sees still points at something they can open.
  assert.deepEqual(
    packages.map((pkg) => pkg.name),
    ["@scope/one", "bare"],
  );
  assert.deepEqual(packages[1].scripts, {});
  assert.deepEqual(failures, []);
});

test("a root manifest with no name, no scripts and no patches is a small root, not a crash", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "package.json": JSON.stringify({
        name: "fixture",
        scripts: { "lint:scripts": "eslint scripts/ mutation/" },
      }),
    },
    (dir) => audit(dir),
  );

  // No scripts means the `pnpm run build` step has nothing to point at; that is the
  // finding, and it is the only one.
  assert.deepEqual(failures, [
    'ci.yml:4 runs "pnpm run build" but the root package does not define it',
  ]);

  const unnamed = await withTree(
    {
      ...FILES,
      "package.json": JSON.stringify({
        scripts: {
          build: "tsc -p tsconfig.json",
          "lint:scripts": "eslint scripts/ mutation/",
          "test:mutation:one": "node scripts/mutation.mjs one",
        },
      }),
    },
    (dir) => audit(dir),
  );
  assert.deepEqual(unnamed.failures, []);
});

test("a turbo.json with no tasks declares nothing, so every turbo call is a finding", async () => {
  const quiet = await withTree(
    { ...FILES, "turbo.json": JSON.stringify({}) },
    (dir) => audit(dir),
  );
  assert.equal(quiet.turboTasks.size, 0);
  assert.deepEqual(
    quiet.failures,
    [],
    "no script calls turbo, so there is nothing to report",
  );

  const calling = await withTree(
    {
      ...FILES,
      "turbo.json": JSON.stringify({}),
      "one/package.json": JSON.stringify({
        name: "@scope/one",
        scripts: {
          build: "turbo run build",
          "test:mutation": "pnpm -w run test:mutation:one",
        },
      }),
      // `turbo run build` in a script needs a tsconfig no longer: the script that
      // referenced one is gone, so the file becomes an orphan and that is a finding.
    },
    (dir) => audit(dir),
  );
  assert.ok(
    calling.failures.includes(
      '@scope/one: script "build" runs turbo task "build", not declared in turbo.json',
    ),
    calling.failures.join("\n"),
  );
  assert.ok(
    calling.failures.includes(
      "@scope/one: tsconfig.json exists but no script references it — an orphan configuration is not a gate",
    ),
    calling.failures.join("\n"),
  );
});

test("a script quoting a matrix expression is not a path", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "one/package.json": JSON.stringify({
        name: "@scope/one",
        scripts: {
          build: "tsc -p tsconfig.json",
          test: "vitest run ${{ matrix.shard }}.ts",
          "test:mutation": "pnpm -w run test:mutation:one",
        },
      }),
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

test("a target with no mutate list and no test config is named twice, not guessed at", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "mutation/targets.mjs":
        "export const TARGETS = { one: { thresholds: { break: 70 } } };\n" +
        "export const SHARED = { timeoutMS: 30000 };\n",
    },
    (dir) => audit(dir),
  );

  assert.ok(
    failures.includes('mutation target "one": mutates nothing'),
    failures.join("\n"),
  );
  assert.ok(
    failures.includes(
      'mutation target "one": testConfig "undefined" does not exist',
    ),
    failures.join("\n"),
  );
});

test("an include list written with double quotes is read the same way", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "one/vitest.config.ts":
        'export default {\n  test: {\n    include: ["src/**/*.test.ts"],\n' +
        "    testTimeout: 10000,\n    hookTimeout: 10000,\n  },\n};\n",
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

test("a repository with no workflows directory still checks the mutation targets", async () => {
  const files = { ...FILES };
  delete files[".github/workflows/ci.yml"];

  const { failures } = await withTree(files, (dir) => audit(dir));

  assert.deepEqual(failures, [
    'nothing in .github/workflows runs "test:mutation:one" — a gate no workflow executes is a claim nobody checks',
    'nothing in .github/workflows runs "pnpm lint:root" — a lint target no workflow executes is a claim nobody checks',
  ]);
});

test("a root lint target CI does not run is a finding", async () => {
  const workflow = FILES[".github/workflows/ci.yml"].replace(
    "      - run: pnpm lint:root\n",
    "",
  );
  const { failures } = await withTree(
    { ...FILES, ".github/workflows/ci.yml": workflow },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, [
    'nothing in .github/workflows runs "pnpm lint:root" — a lint target no workflow executes is a claim nobody checks',
  ]);
});

test("a question mark in a glob matches one character, not any run of them", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "mutation/targets.mjs":
        "export const TARGETS = {\n" +
        "  one: {\n    mutate: ['one/src/on?.ts'],\n" +
        "    testConfig: 'one/vitest.config.ts',\n    thresholds: { break: 70 },\n  },\n};\n" +
        "export const SHARED = { timeoutMS: 30000 };\n",
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

/** The root manifest with a different `lint:scripts` body, or without one. */
function withRootLint(body) {
  const json = JSON.parse(FILES["package.json"]);
  if (body === null) delete json.scripts["lint:scripts"];
  else json.scripts["lint:scripts"] = body;
  return JSON.stringify(json);
}

test("a directory holding JavaScript with no lint target is a finding", async () => {
  const { failures } = await withTree(
    { ...FILES, "package.json": withRootLint(null) },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, [
    "mutation/: 1 script file(s) but no lint script names the directory — the files in it have never been linted",
    "scripts/: 1 script file(s) but no lint script names the directory — the files in it have never been linted",
  ]);
});

test("a lint target covers only the directory it names", async () => {
  const { failures } = await withTree(
    { ...FILES, "package.json": withRootLint("eslint scripts/ *.mjs") },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, [
    "mutation/: 1 script file(s) but no lint script names the directory — the files in it have never been linted",
  ]);
});

test("a directory with only TypeScript is not a lint-coverage finding", async () => {
  const { failures } = await withTree(
    { ...FILES, "docs-tools/helper.ts": "export const helper = 1;\n" },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

test("a package's eslint . covers its own directory", async () => {
  const one = JSON.parse(FILES["one/package.json"]);
  delete one.scripts.lint;
  const { failures } = await withTree(
    {
      ...FILES,
      "one/tool.mjs": "export const tool = 1;\n",
      "one/package.json": JSON.stringify(one),
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, [
    "one/: 1 script file(s) but no lint script names the directory — the files in it have never been linted",
  ]);
});

test("a mutation break floor of zero is a report, not a gate", async () => {
  const { failures } = await auditWith((dir) =>
    write(
      dir,
      "mutation/targets.mjs",
      "export const TARGETS = {\n" +
        "  one: {\n    mutate: ['one/src/**/*.ts'],\n" +
        "    testConfig: 'one/vitest.config.ts',\n    thresholds: { break: 0 },\n  },\n};\n" +
        "export const SHARED = { timeoutMS: 30000 };\n",
    ),
  );

  assert.ok(
    failures.some((f) => f.includes('mutation target "one": thresholds.break')),
    failures.join("\n"),
  );
});

test("ci-summary must enforce every job it waits for", async () => {
  const workflow =
    "jobs:\n" +
    "  build:\n" +
    "    steps:\n" +
    "      - run: pnpm run build\n" +
    "  ci-summary:\n" +
    "    if: always()\n" +
    "    needs: [build, audit]\n" +
    "    steps:\n" +
    "      - run: |\n" +
    '          echo "| build | ${{ needs.build.result }} |"\n' +
    '          for r in "${{ needs.build.result }}"; do\n' +
    '            if [ "$r" = "failure" ]; then exit 1; fi\n' +
    "          done\n";
  const { failures } = await withTree(
    { ...FILES, ".github/workflows/ci.yml": workflow },
    (dir) => audit(dir),
  );

  assert.ok(
    failures.some((f) => f.includes("ci-summary") && f.includes("audit")),
    failures.join("\n"),
  );
});

test("an exclusions file that cannot be read is a finding, not a crash", async () => {
  // `--prune` and `--record` rewrite this file, so the gate reads it before it
  // trusts it. An unreadable file must name itself rather than throw out of the
  // audit and leave every later rule unmeasured.
  const { failures } = await withTree(
    { ...FILES, "mutation/exclusions.json": "{ this is not json" },
    (dir) => audit(dir),
  );

  assert.ok(
    failures.some((f) => f.includes("mutation/exclusions.json cannot be read")),
    failures.join("\n"),
  );
});

test("declaredJobs reads the jobs section and nothing else", () => {
  // The reading the rule stands on. A two-space key before `jobs:` is an event
  // name; a two-space key inside a job is a field of that job; and the summary is
  // never a job that has to wait for itself.
  assert.deepEqual(
    declaredJobs("jobs:\n  build:\n    steps: []\n  test:\n    steps: []\n"),
    ["build", "test"],
  );
  assert.deepEqual(
    declaredJobs("name: CI\non:\n  push:\n    branches: [master]\n"),
    [],
  );
  assert.deepEqual(declaredJobs("jobs:\n  ci-summary:\n    steps: []\n"), []);
  // A comment indented like a job must not become one: the gate strips comments
  // before it reads, because `#  something:` is prose.
  assert.deepEqual(
    declaredJobs("jobs:\n  #  retired:\n  build:\n    steps: []\n"),
    ["build"],
  );
});

test("a workflow with no jobs block is read as no jobs, not as a crash", async () => {
  // `on:` is the first key and `jobs:` never appears. The gate must answer "nothing
  // declared" rather than slicing from index -1 and reading the whole file as a job
  // list — the shape that would report every event name as an ungated job.
  const { failures } = await withTree(
    {
      ...FILES,
      ".github/workflows/ci.yml":
        "name: CI\non:\n  push:\n    branches: [master]\n",
    },
    (dir) => audit(dir),
  );

  assert.ok(
    !failures.some((f) => f.includes("ci-summary never waits")),
    failures.join("\n"),
  );
});

test("a tree with no ci.yml declares no jobs", async () => {
  // The other half of the same read: no workflow file at all. A gate that assumed
  // one would throw on every tree that keeps its workflows elsewhere.
  const withoutCi = { ...FILES };
  delete withoutCi[".github/workflows/ci.yml"];
  const { failures } = await withTree(withoutCi, (dir) => audit(dir));

  assert.ok(
    !failures.some((f) => f.includes("ci-summary never waits")),
    failures.join("\n"),
  );
});

test("ci-summary must wait for every job, or the job cannot fail it", async () => {
  // The direction that had no gate. `control-plane`, `projection-contract` and
  // `e2e-federation-control` each ran on every push and each was absent from
  // `needs` — so each could be red while the required check was green.
  const workflow =
    "jobs:\n" +
    "  build:\n" +
    "    steps:\n" +
    "      - run: pnpm run build\n" +
    "  orphan:\n" +
    "    steps:\n" +
    "      - run: pnpm run build\n" +
    "  ci-summary:\n" +
    "    if: always()\n" +
    "    needs: [build]\n" +
    "    steps:\n" +
    "      - run: |\n" +
    '          echo "| build | ${{ needs.build.result }} |"\n' +
    '          for r in "${{ needs.build.result }}"; do\n' +
    '            if [ "$r" = "failure" ]; then exit 1; fi\n' +
    "          done\n";
  const { failures } = await withTree(
    { ...FILES, ".github/workflows/ci.yml": workflow },
    (dir) => audit(dir),
  );

  assert.ok(
    failures.some((f) => f.includes("ci-summary") && f.includes("orphan")),
    failures.join("\n"),
  );
});

/**
 * Rule 10 — the declaration a sharing package makes about its own module state.
 *
 * The two packages are the whole point: a shared package that names an export, and a
 * consumer in another package that imports it. The rule is about the consumer, so the
 * owning package using its own function is the case that must stay quiet.
 */
const DECLARING_TREE = (importer) => ({
  ...FILES,
  "pnpm-workspace.yaml": "packages:\n  - one\n  - two\n",
  "two/package.json": JSON.stringify({
    name: "@scope/two",
    scripts: {
      build: "tsc -p tsconfig.json",
      lint: "eslint .",
      test: "vitest run",
    },
    novadb: { moduleScopeState: ["createLogger"], singleton: true },
  }),
  "two/tsconfig.json": "{}\n",
  "two/src/two.ts": "export function createLogger(x) {\n  return x;\n}\n",
  "one/src/one.ts": importer,
});

test("a declared module-scope export imported from another package is a finding", async () => {
  const { failures } = await withTree(
    DECLARING_TREE(
      "import { createLogger } from '@scope/two';\n\nexport const one = createLogger(1);\n",
    ),
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, [
    'one/src/one.ts imports "createLogger" from @scope/two, which declares module-scope state in ' +
      "novadb.moduleScopeState (createLogger) — a second copy of that package would give this caller a " +
      "second set of that state, and nothing would report it",
  ]);
});

test("a namespace import reaches the declared export without naming it", async () => {
  const { failures } = await withTree(
    DECLARING_TREE(
      "import * as two from '@scope/two';\n\nexport const one = two.createLogger(1);\n",
    ),
    (dir) => audit(dir),
  );

  assert.equal(failures.length, 1, failures.join("\n"));
  assert.ok(
    failures[0].includes("imports the whole of @scope/two as `two`"),
    failures[0],
  );
});

test("a namespace import is refused even when the declared export is not the one used", async () => {
  const { failures } = await withTree(
    DECLARING_TREE(
      "import * as two from '@scope/two';\n\nexport const one = two.other;\n",
    ),
    (dir) => audit(dir),
  );

  // The namespace is the import: which member a line touches today says nothing about
  // what the next line will reach, and the declaration is about the package.
  assert.equal(failures.length, 1, failures.join("\n"));
});

test("a require of a declaring package is caught in both of its shapes", async () => {
  const named = await withTree(
    DECLARING_TREE(
      "const { createLogger } = require('@scope/two');\n\nmodule.exports = createLogger(1);\n",
    ),
    (dir) => audit(dir),
  );
  assert.equal(named.failures.length, 1, named.failures.join("\n"));
  assert.ok(
    named.failures[0].includes('imports "createLogger" from @scope/two'),
    named.failures[0],
  );

  const namespace = await withTree(
    DECLARING_TREE(
      "const two = require('@scope/two');\n\nmodule.exports = two.createLogger(1);\n",
    ),
    (dir) => audit(dir),
  );
  assert.equal(namespace.failures.length, 1, namespace.failures.join("\n"));
  assert.ok(
    namespace.failures[0].includes("imports the whole of @scope/two as `two`"),
    namespace.failures[0],
  );
});

test("a require whose binding is never used imports nothing to share", async () => {
  const { failures } = await withTree(
    DECLARING_TREE("require('@scope/two');\n\nexport const one = 1;\n"),
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

test("a namespace import of a package that declares nothing is not a finding", async () => {
  const { failures } = await withTree(
    {
      ...DECLARING_TREE("export const one = 1;\n"),
      "two/package.json": JSON.stringify({
        name: "@scope/two",
        scripts: {
          build: "tsc -p tsconfig.json",
          lint: "eslint .",
          test: "vitest run",
        },
      }),
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

test("the rule reads .mjs and .js as well as .ts", async () => {
  const { failures } = await withTree(
    {
      ...DECLARING_TREE("export const one = 1;\n"),
      "one/src/companion.mjs":
        "import { createLogger } from '@scope/two';\n\nexport const one = createLogger(1);\n",
      "one/src/legacy.js":
        "const { createLogger } = require('@scope/two');\n\nmodule.exports = createLogger(1);\n",
    },
    (dir) => audit(dir),
  );

  assert.equal(failures.length, 2, failures.join("\n"));
  assert.ok(
    failures.some((failure) => failure.startsWith("one/src/companion.mjs")),
    failures.join("\n"),
  );
  assert.ok(
    failures.some((failure) => failure.startsWith("one/src/legacy.js")),
    failures.join("\n"),
  );
});

test("a re-export of a declared export is the same import", async () => {
  const { failures } = await withTree(
    DECLARING_TREE("export { createLogger } from '@scope/two';\n"),
    (dir) => audit(dir),
  );

  assert.equal(failures.length, 1, failures.join("\n"));
  assert.ok(
    failures[0].includes('imports "createLogger" from @scope/two'),
    failures[0],
  );
});

test("a subpath import of the declared export is still the same package", async () => {
  const { failures } = await withTree(
    DECLARING_TREE(
      "import type { LoggingAdapter } from '@scope/two';\nimport { createLogger } from '@scope/two/observability';\n",
    ),
    (dir) => audit(dir),
  );

  assert.equal(failures.length, 1, failures.join("\n"));
  assert.ok(
    failures[0].includes("@scope/two/observability") === false,
    failures[0],
  );
  assert.ok(failures[0].includes("createLogger"), failures[0]);
});

test("the owning package may use its own declared export, and the declaration is a note", async () => {
  const { failures, notes } = await withTree(
    {
      ...DECLARING_TREE("export const one = 1;\n"),
      "two/src/uses-own.ts":
        "import { createLogger } from '@scope/two';\n\nexport const log = createLogger('x');\n",
    },
    (dir) => audit(dir, { verbose: true }),
  );

  assert.deepEqual(failures, []);
  assert.ok(
    notes.some((note) => note.includes("@scope/two(createLogger)")),
    notes.join("\n"),
  );
});

test("a named export the package did not declare is imported freely", async () => {
  const { failures } = await withTree(
    DECLARING_TREE(
      "import { somethingElse } from '@scope/two';\n\nexport const one = somethingElse;\n",
    ),
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

/**
 * Rule 11 — a test script has to be pulled by something that runs.
 *
 * The interesting case is the matrix: this repository pulls three packages with one
 * step, so a rule that looked for the literal package name would report every suite
 * it was supposed to protect.
 */
const withTestScript = (script) => async (dir) => {
  const manifest = readOf("one/package.json");
  manifest.scripts[script] = "vitest run";
  write(dir, "one/package.json", JSON.stringify(manifest));
};

test("a test script no workflow names is a suite nobody runs", async () => {
  const { failures } = await auditWith(withTestScript("test:unit"));

  assert.deepEqual(failures, [
    '@scope/one defines "test:unit" but no workflow step runs it — a suite nobody runs is a green that proves nothing',
  ]);
});

test("a test script pulled through the matrix the workflow expands is run", async () => {
  const workflow =
    "jobs:\n" +
    "  build:\n" +
    "    steps:\n" +
    "      - run: pnpm run build\n" +
    "      - run: pnpm lint:root\n" +
    "      - run: pnpm -w run test:mutation:one\n" +
    "  unit:\n" +
    "    strategy:\n" +
    "      matrix:\n" +
    "        package: [one]\n" +
    "    steps:\n" +
    '      - run: pnpm --filter "./${{ matrix.package }}" run test:unit\n';
  const { failures } = await withTree(
    {
      ...FILES,
      "one/package.json": JSON.stringify({
        ...readOf("one/package.json"),
        scripts: {
          ...readOf("one/package.json").scripts,
          "test:unit": "vitest run",
        },
      }),
      ".github/workflows/ci.yml": workflow,
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

test("a test script pulled by the package directory is run, even without a matrix", async () => {
  const workflow =
    "jobs:\n" +
    "  build:\n" +
    "    steps:\n" +
    "      - run: pnpm run build\n" +
    "      - run: pnpm lint:root\n" +
    "      - run: pnpm -w run test:mutation:one\n" +
    "      - run: pnpm --filter ./one run test:unit\n";
  const { failures } = await withTree(
    {
      ...FILES,
      "one/package.json": JSON.stringify({
        ...readOf("one/package.json"),
        scripts: {
          ...readOf("one/package.json").scripts,
          "test:unit": "vitest run",
        },
      }),
      ".github/workflows/ci.yml": workflow,
    },
    (dir) => audit(dir),
  );

  assert.deepEqual(failures, []);
});

test("a passthrough to a root mutation target is not a suite of its own", async () => {
  const { failures } = await auditWith();

  assert.deepEqual(failures, []);
});

// ── the matrix a workflow expands over ───────────────────────────────
//
// These cases are the shapes this repository uses, one per job that needed it, plus
// the one that caught the first draft: pooling every `package:` list in the file into
// one map expands the unit step over the e2e harness, which has no `test:unit`.

/** The lines a workflow stands for, with each matrix hole filled. */
function expand(text) {
  const lines = text.split("\n");
  return lines.flatMap((line, index) =>
    expandMatrix(line, matrixFor(lines, index)),
  );
}

test("an inline list gives one value per entry", () => {
  const lines = expand(`
jobs:
  unit:
    strategy:
      matrix:
        target: [cluster, federation, node]
    steps:
      - run: pnpm run test:mutation:\${{ matrix.target }}
`);

  assert.deepEqual(
    lines.filter((line) => line.includes("test:mutation:")),
    [
      "      - run: pnpm run test:mutation:cluster",
      "      - run: pnpm run test:mutation:federation",
      "      - run: pnpm run test:mutation:node",
    ],
  );
});

test("a flow list wrapped onto the next line reads the same as an inline one", () => {
  const lines = expand(`
    strategy:
      matrix:
        criterion:
          [A1, A2, A3]
    steps:
      - run: pnpm run acceptance:\${{ matrix.criterion }}
`);

  assert.deepEqual(
    lines.filter((line) => line.includes("acceptance:")),
    [
      "      - run: pnpm run acceptance:A1",
      "      - run: pnpm run acceptance:A2",
      "      - run: pnpm run acceptance:A3",
    ],
  );
});

test("an include list gives one value per entry, comments and nested keys are not values", () => {
  const lines = expand(`
      matrix:
        include:
          - package: packages/node
          - package: packages/cluster # needs the node build
            filter: "RaftGroupManager"
      steps:
        - run: pnpm --filter "\${{ matrix.package }}" run test:unit
`);

  assert.deepEqual(
    lines.filter((line) => line.includes("--filter")),
    [
      '        - run: pnpm --filter "packages/node" run test:unit',
      '        - run: pnpm --filter "packages/cluster" run test:unit',
    ],
  );
});

test("two jobs with a key of the same name are expanded from their own matrix", () => {
  // The defect the first draft had, in the smallest form: `package` names three
  // libraries in one job and four directories in the next, and a map pooled over the
  // file reads one job's step as a claim about the other's packages.
  const lines = expand(`
jobs:
  unit:
    strategy:
      matrix:
        package: [packages/node, packages/cluster]
    steps:
      - run: pnpm --filter "./\${{ matrix.package }}" run test:unit
  typecheck:
    strategy:
      matrix:
        include:
          - package: packages/e2e
    steps:
      - run: pnpm --filter "./\${{ matrix.package }}" run typecheck
`);

  assert.deepEqual(
    lines.filter((line) => line.includes("run test:unit")),
    [
      '      - run: pnpm --filter "./packages/node" run test:unit',
      '      - run: pnpm --filter "./packages/cluster" run test:unit',
    ],
  );
  assert.deepEqual(
    lines.filter((line) => line.includes("run typecheck")),
    ['      - run: pnpm --filter "./packages/e2e" run typecheck'],
  );
});

test("a job with no matrix inherits nothing from the job above it", () => {
  const lines = expand(`
jobs:
  first:
    strategy:
      matrix:
        target: [a, b]
  second:
    steps:
      - run: pnpm run test:\${{ matrix.target }}
`);

  assert.deepEqual(
    lines.filter((line) => line.includes("run test:")),
    ["      - run: pnpm run test:${{ matrix.target }}"],
  );
});

test("a line with no hole is returned as itself", () => {
  assert.deepEqual(expandMatrix("pnpm run build", new Map()), [
    "pnpm run build",
  ]);
  assert.deepEqual(
    expandMatrix("pnpm run build", new Map([["target", ["a"]]])),
    ["pnpm run build"],
  );
});

test("this repository's mutation job expands into the three scripts it runs", () => {
  // The claim the rule depends on, read from the file the runner reads. Without it the
  // gate would be green on a workflow that runs no mutation target at all.
  const text = readFileSync(
    resolve(import.meta.dirname, "..", ".github/workflows/ci.yml"),
    "utf8",
  );
  const expanded = expandWorkflow(text);

  for (const target of ["node", "cluster", "federation"]) {
    assert.match(
      expanded,
      new RegExp(`pnpm run test:mutation:${target}\\b`),
      `ci.yml never runs test:mutation:${target}`,
    );
  }
  assert.doesNotMatch(expanded, /test:mutation:\$/);
});

/**
 * Rule 12 and rule 13.
 *
 * Both are about the same question asked at two moments: *what does this package
 * claim to implement*, and *who is allowed to decide that two claims are the same*.
 * The fixture below is the smallest workspace that can answer either, and each case
 * breaks exactly one part of the answer.
 */
const CONTRACT_BLOCK = {
  contractId: "one",
  contractVersion: "1.0.0",
  compatibilityLevel: "exact",
  scope: "process",
  ownedBy: "@scope/one",
};

/** The clean tree with `one`'s manifest replaced by a publishable one carrying `novadb`. */
const treeWith = (novadb) =>
  withTree(
    {
      ...FILES,
      "one/package.json": JSON.stringify({
        ...JSON.parse(FILES["one/package.json"]),
        version: "1.0.0",
        novadb,
      }),
    },
    (dir) => audit(dir),
  );

const contractFailures = (result) =>
  result.failures.filter(
    (failure) =>
      failure.includes("novadb.contract") ||
      failure.includes("contract identity"),
  );

test("a publishable package ships its contract declaration, or the gate says what a default would mean", async () => {
  const { failures } = await treeWith({});
  assert.equal(contractFailures({ failures }).length, 1);
  assert.match(
    failures.join("\n"),
    /@scope\/one: ships code and declares no novadb\.contract/,
  );
});

test("an id that carries a version is a second copy of the field that decides compatibility", async () => {
  const { failures } = await treeWith({
    contract: { ...CONTRACT_BLOCK, contractId: "one@1.0.0" },
  });
  assert.match(
    failures.join("\n"),
    /contractId is one@1\.0\.0 — an id is a name, and the version is contractVersion/,
  );
});

test("an id with whitespace in it is not a name a log can be grepped for", async () => {
  const { failures } = await treeWith({
    contract: { ...CONTRACT_BLOCK, contractId: "one host" },
  });
  assert.match(failures.join("\n"), /an id is a name/);
});

test("a contract version that is not semver is reported with the value it saw", async () => {
  const { failures } = await treeWith({
    contract: { ...CONTRACT_BLOCK, contractVersion: "1" },
  });
  assert.match(failures.join("\n"), /contractVersion is not semver \(1\)/);
});

test("a compatibility level outside the closed set is a finding", async () => {
  const { failures } = await treeWith({
    contract: { ...CONTRACT_BLOCK, compatibilityLevel: "compatible-ish" },
  });
  assert.match(
    failures.join("\n"),
    /compatibilityLevel must be one of exact\/backward\/forward\/none/,
  );
});

test("a contract owned by another package is a self-description nobody is held to", async () => {
  const { failures } = await treeWith({
    contract: { ...CONTRACT_BLOCK, ownedBy: "@scope/someone-else" },
  });
  assert.match(failures.join("\n"), /ownedBy is @scope\/someone-else/);
});

test("a scope outside process and shared is a claim with no meaning", async () => {
  const { failures } = await treeWith({
    contract: { ...CONTRACT_BLOCK, scope: "cluster-ish" },
  });
  assert.match(failures.join("\n"), /scope must be one of process\/shared/);
});

test("a type-only package may not declare a contract it does not implement", async () => {
  const { failures } = await treeWith({
    typeOnly: true,
    contract: CONTRACT_BLOCK,
  });
  assert.match(failures.join("\n"), /novadb\.typeOnly says it ships no code/);
});

test("a type-only package with no contract is exactly what the rule expects", async () => {
  const { failures } = await treeWith({ typeOnly: true });
  assert.deepEqual(contractFailures({ failures }), []);
});

test("a comparison of contract identity outside the adjudicator is a finding with a line", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "one/src/compare.ts":
        "const a = { contractEpoch: 1 };\nconst b = { contractEpoch: 2 };\nexport const same = a.contractEpoch === b.contractEpoch;\n",
    },
    (dir) => audit(dir),
  );
  assert.match(
    failures.join("\n"),
    /one\/src\/compare\.ts:3: compares contract identity/,
  );
});

test("the reversed operand order is the same defect written by another person", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "one/src/compare.ts":
        "export const older = 3 > 4;\nexport const stale = 7 > 4;\n",
    },
    (dir) => audit(dir),
  );
  assert.deepEqual(
    failures.filter((failure) => failure.includes("contract identity")),
    [],
  );
  const reversed = await withTree(
    {
      ...FILES,
      "one/src/compare.ts":
        "const impl = { contractVersion: '1.0.0' };\nexport const newer = '1.1.0' < impl.contractVersion;\n",
    },
    (dir) => audit(dir),
  );
  assert.match(reversed.failures.join("\n"), /compares contract identity/);
});

test("a switch over the contract epoch is a comparison with more branches", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "one/src/compare.ts":
        "export function pick(impl: { contractEpoch: number }) {\n  switch (impl.contractEpoch) {\n    case 1: return 'a';\n    default: return 'b';\n  }\n}\n",
    },
    (dir) => audit(dir),
  );
  assert.match(failures.join("\n"), /compares contract identity/);
});

test("the adjudicator is the one file allowed to compare, and the exemption is by path", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "packages/node/src/contract/adjudicator.ts":
        "export const same = (a: { contractEpoch: number }, b: { contractEpoch: number }) => a.contractEpoch === b.contractEpoch;\n",
    },
    (dir) => audit(dir),
  );
  assert.deepEqual(
    failures.filter((failure) => failure.includes("contract identity")),
    [],
  );
});

test("a negative case in a test may write the comparison it refuses", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "one/src/__tests__/compare.test.ts":
        "export const same = (a: { contractEpoch: number }) => a.contractEpoch === 1;\n",
    },
    (dir) => audit(dir),
  );
  assert.deepEqual(
    failures.filter((failure) => failure.includes("contract identity")),
    [],
  );
});

test("a script that compares contract identity is a second owner like any other", async () => {
  const { failures } = await withTree(
    {
      ...FILES,
      "scripts/compare.mjs":
        "const epoch = 2;\nexport const current = epoch === 2;\n",
    },
    (dir) => audit(dir),
  );
  assert.deepEqual(
    failures.filter((failure) => failure.includes("contract identity")),
    [],
  );
  const comparing = await withTree(
    {
      ...FILES,
      "scripts/compare.mjs":
        "export const same = (a, b) => a.contractVersion === b.contractVersion;\n",
    },
    (dir) => audit(dir),
  );
  assert.match(
    comparing.failures.join("\n"),
    /scripts\/compare\.mjs:1: compares contract identity/,
  );
});

test("unrunSuites answers the scripts no workflow names, and is not fooled by a prefix", () => {
  const scripts = {
    test: "vitest run tests/",
    "test:federation": "vitest run tests/federation.test.ts",
    "test:federation-control": "vitest run tests/federation-control.test.ts",
    "test:cluster": "vitest run tests/cluster.test.ts",
    build: "tsc",
  };

  // `test:federation` is a prefix of `test:federation-control`: a substring match
  // would report the shorter suite as run because the longer one is.
  assert.deepEqual(
    unrunSuites(
      scripts,
      "run: pnpm --filter @agentix-e/db-e2e run test:federation-control",
    ),
    ["test:federation", "test:cluster"],
  );
  // Plain `test` and non-test scripts are not this rule's business.
  assert.ok(!unrunSuites(scripts, "").includes("test"));
  assert.ok(!unrunSuites(scripts, "").includes("build"));
  assert.deepEqual(unrunSuites({}, "anything"), []);
  assert.deepEqual(unrunSuites(undefined, "anything"), []);
});

test("an E2E suite no workflow runs is a finding, not a green run", async () => {
  const withE2e = (workflow) => ({
    ...FILES,
    "pnpm-workspace.yaml": "packages:\n  - one\n  - e2e\n",
    ".github/workflows/ci.yml": workflow,
    "e2e/package.json": JSON.stringify({
      name: "@agentix-e/db-e2e",
      novadb: {
        contract: {
          contractId: "e2e",
          contractVersion: "1.0.0",
          compatibilityLevel: "exact",
          scope: "process",
          ownedBy: "@agentix-e/db-e2e",
        },
      },
      scripts: {
        test: "vitest run tests/",
        "test:federation": "vitest run tests/federation.test.ts",
      },
    }),
    "e2e/tsconfig.json": "{}\n",
    "e2e/vitest.config.ts":
      "export default { test: { include: ['tests/**/*.ts'] } };\n",
  });

  const declared = "jobs:\n  build:\n    steps:\n      - run: pnpm run build\n";

  const missing = await withTree(withE2e(declared), (dir) => audit(dir));
  assert.ok(
    missing.failures.some((failure) =>
      failure.includes('the E2E suite "test:federation" is declared'),
    ),
    "a declared suite nobody runs must fail the gate",
  );

  const named = await withTree(
    withE2e(
      `${declared}      - run: pnpm --filter @agentix-e/db-e2e run test:federation\n`,
    ),
    (dir) => audit(dir),
  );
  assert.ok(
    !named.failures.some((failure) => failure.includes("the E2E suite")),
    "the rule must pass once a workflow names the suite",
  );
});

/**
 * Rule 14 — the import guard is asked in both directions.
 *
 * The tree has no `e2e/` directory, so the clean fixture says nothing about this rule;
 * each case below adds the two files the rule reads and breaks one part of the answer.
 */
const GUARD_FIXTURES = "e2e/harness/extension-fixtures.mjs";
const GUARD_SUITE = "e2e/tests/extension-guard-reach.test.ts";

const guardTree = (fixtures, suite) =>
  withTree(FILES, async (dir) => {
    if (fixtures !== null) write(dir, GUARD_FIXTURES, fixtures);
    if (suite !== null) write(dir, GUARD_SUITE, suite);
    return audit(dir);
  });

const guardFailures = (result) =>
  result.failures.filter(
    (failure) =>
      failure.includes("guard fixture") ||
      failure.includes("extension-guard-reach.test.ts"),
  );

const BOTH_DIRECTIONS = `
export const GUARD_FIXTURES = [
  { name: 'ext-assembled', expect: 'refused', via: 'reach' },
  { name: 'ext-data', expect: 'admitted', via: null },
];
`;
const SUITE_READS_THE_LIST =
  "import { GUARD_FIXTURES } from '../harness/extension-fixtures.mjs';\n";

test("a fixture list with both directions, and a suite that reads it, is what the rule asks for", async () => {
  const result = await guardTree(BOTH_DIRECTIONS, SUITE_READS_THE_LIST);
  assert.deepEqual(guardFailures(result), []);
});

test("a list that only states refusals fails: a guard asked one way can only get stricter", async () => {
  const result = await guardTree(
    "export const GUARD_FIXTURES = [{ name: 'ext-assembled', expect: 'refused', via: 'reach' }];\n",
    SUITE_READS_THE_LIST,
  );
  assert.match(
    result.failures.join("\n"),
    /no guard fixture is declared 'admitted'/,
  );
});

test("a list that only states admissions fails for the same reason, in the other direction", async () => {
  const result = await guardTree(
    "export const GUARD_FIXTURES = [{ name: 'ext-data', expect: 'admitted', via: null }];\n",
    SUITE_READS_THE_LIST,
  );
  assert.match(
    result.failures.join("\n"),
    /no guard fixture is declared 'refused'/,
  );
});

test("a fixture file with no expectations at all is a list nothing can be asked about", async () => {
  const result = await guardTree(
    "export const GUARD_FIXTURES = [];\n",
    SUITE_READS_THE_LIST,
  );
  assert.match(
    result.failures.join("\n"),
    /declares no guard fixture with an expectation/,
  );
});

test("a declared expectation with no suite is a comment, and the gate says which file is missing", async () => {
  const result = await guardTree(BOTH_DIRECTIONS, null);
  assert.match(
    result.failures.join("\n"),
    /extension-guard-reach\.test\.ts is missing/,
  );
});

test("a suite whose fixture file was renamed is a suite asking about nothing, and the gate says so", async () => {
  // The rule used to be driven by the fixture file, so renaming it switched the rule off
  // and the guard went unasked while every gate stayed green.
  const result = await guardTree(null, SUITE_READS_THE_LIST);
  assert.match(
    result.failures.join("\n"),
    /extension-fixtures\.mjs is missing/,
  );
});

test("a suite that stopped reading the list stopped asking the question", async () => {
  const result = await guardTree(
    BOTH_DIRECTIONS,
    "test('nothing', () => {});\n",
  );
  assert.match(result.failures.join("\n"), /does not read GUARD_FIXTURES/);
});

/**
 * Rule 15 — a harness that implements an ordering or adoption port is spawned by a suite.
 *
 * The tree has no `e2e/` directory, so the clean fixture says nothing about this rule;
 * each case adds one harness and the suite that either does or does not spawn it.
 */
const PORT_HARNESS = "e2e/harness/decision-log-server.mjs";
const PORT_SUITE = "e2e/tests/extension-budget-concurrency.test.ts";

const portTree = (suite) =>
  withTree(FILES, async (dir) => {
    write(
      dir,
      PORT_HARNESS,
      "export const log = { compareAndSet: (key, expect, next) => ({ key, expect, next }) };\n",
    );
    if (suite !== null) write(dir, PORT_SUITE, suite);
    return audit(dir);
  });

const portFailures = (result) =>
  result.failures.filter((failure) =>
    failure.includes("implements an ordering or adoption port"),
  );

test("a suite that spawns the harness is what the rule asks for", async () => {
  const result = await portTree(
    "import { spawn } from 'node:child_process';\nconst harness = 'decision-log-server.mjs';\nspawn(process.execPath, [harness]);\n",
  );
  assert.deepEqual(portFailures(result), []);
});

test("a harness nobody spawns is reported, whatever it implements", async () => {
  const result = await portTree(null);
  assert.match(
    portFailures(result).join("\n"),
    /decision-log-server\.mjs implements an ordering or adoption port and no suite spawns it/,
  );
});

test("naming the harness without spawning anything is still a harness nobody runs", async () => {
  const result = await portTree("const harness = 'decision-log-server.mjs';\n");
  assert.match(portFailures(result).join("\n"), /no suite spawns it/);
});

test("a harness started through a harness helper is started, because the suite calls the helper", async () => {
  // `raft-node.mjs` is spawned by `spawnRaftNode` in `support.ts`. A rule that read only
  // the suites would call a harness unrun while a dozen suites were running it.
  const result = await withTree(FILES, async (dir) => {
    write(
      dir,
      PORT_HARNESS,
      "export const log = { compareAndSet: (key, expect, next) => ({ key, expect, next }) };\n",
    );
    write(
      dir,
      "e2e/harness/support.ts",
      [
        "export function spawnPortNode(spec: unknown): unknown {",
        "  return spawn(process.execPath, ['decision-log-server.mjs', String(spec)]);",
        "}",
        "",
      ].join("\n"),
    );
    write(dir, PORT_SUITE, "const node = spawnPortNode({ id: 1 });\n");
    return audit(dir);
  });
  assert.deepEqual(portFailures(result), []);
});

test("a suite that spawns something else does not vouch for this harness", async () => {
  const result = await portTree(
    "const other = 'extension-member.mjs';\nspawn(process.execPath, [other]);\n",
  );
  assert.match(portFailures(result).join("\n"), /no suite spawns it/);
});

/**
 * Rule 16 — a unit test does not assert that a workspace package loads.
 *
 * The unit job builds nothing, so a specifier equal to a package's name resolves through
 * that package's `exports` to a `dist` the run never produced. The rule reads a syntax
 * tree rather than a pattern, because the file that most looks like this defect (IT-268)
 * keeps an extension's own source — `const load = createRequire(...); load('@agentix-e/
 * db-node/core')` — inside a template literal, where nothing is called at all.
 */
const UNIT_TEST = "one/src/__tests__/one.test.ts";

const unitTree = (body) =>
  withTree(FILES, async (dir) => {
    write(dir, UNIT_TEST, body);
    return audit(dir);
  });

const artefactFailures = (result) =>
  result.failures.filter((failure) =>
    failure.includes("asserts that workspace package"),
  );

test("a case that asserts what the guard decided is not an assertion about a build", async () => {
  const result = await unitTree(
    [
      "const load = createRequire(import.meta.url);",
      "let thrown: unknown;",
      "try { load('@scope/one'); } catch (error) { thrown = error; }",
      "expect(thrown).not.toBeInstanceOf(CoreReachError);",
      "",
    ].join("\n"),
  );
  assert.deepEqual(artefactFailures(result), []);
});

test("a case that asserts a workspace package loads asserts a dist, and is reported with its line", async () => {
  const result = await unitTree(
    [
      "const load = createRequire(import.meta.url);",
      "expect(() => load('@scope/one')).not.toThrow();",
      "",
    ].join("\n"),
  );
  const [failure] = artefactFailures(result);
  assert.match(
    failure,
    /one\.test\.ts:2: asserts that workspace package '@scope\/one' loads/,
  );
});

test("the same call inside a fixture's own source is a string, not a call", async () => {
  const result = await unitTree(
    [
      "const source = `const load = createRequire(import.meta.url);",
      "const core = load('@scope/one');`;",
      "expect(source).toContain('load');",
      "",
    ].join("\n"),
  );
  assert.deepEqual(artefactFailures(result), []);
});

test("a loader call for a package outside the workspace is somebody else's build", async () => {
  const result = await unitTree(
    [
      "const load = createRequire(import.meta.url);",
      "expect(() => load('left-pad')).not.toThrow();",
      "",
    ].join("\n"),
  );
  assert.deepEqual(artefactFailures(result), []);
});

/**
 * Rule 17 — one target, three spellings.
 *
 * The guard issue #5 measured decided on a request string, and every case it had spelled the
 * name. A suite in that shape cannot tell a request predicate from a resolution predicate, so
 * the rule reads both halves: the fixture list has to declare the three spellings, and the
 * suite has to name each case. The cases below are the ways that goes wrong — and they use the
 * `guardTree` helper defined beside rule 14, because a rule and its test should read one tree.
 */
const THREE_SPELLINGS = `
export const GUARD_FIXTURES = [
  { name: 'ext-named', expect: 'refused', via: 'reach', spelling: 'name' },
  { name: 'ext-path', expect: 'refused', via: 'reach', spelling: 'absolute' },
  { name: 'ext-relative', expect: 'refused', via: 'reach', spelling: 'relative' },
  { name: 'ext-data', expect: 'admitted', via: null, spelling: null },
];
`;

test("a guard asked about one target in three spellings passes", async () => {
  const result = await guardTree(
    THREE_SPELLINGS,
    SUITE_READS_THE_LIST + "// ext-named, ext-path, ext-relative\n",
  );

  assert.deepEqual(
    result.failures.filter((failure) => failure.includes("spelling")),
    [],
  );
});

test("a guard asked about one spelling only is a finding", async () => {
  // Two refusals, both by name: exactly the suite the string-deciding predicate passed.
  const result = await guardTree(
    "export const GUARD_FIXTURES = [\n" +
      "  { name: 'ext-named', expect: 'refused', via: 'reach', spelling: 'name' },\n" +
      "  { name: 'ext-late', expect: 'refused', via: 'reach', spelling: 'name' },\n" +
      "];\n",
    SUITE_READS_THE_LIST + "// ext-named, ext-late\n",
  );

  assert.match(
    result.failures.join("\n"),
    /no fixture declares a reach by 'absolute'/,
  );
  assert.match(
    result.failures.join("\n"),
    /no fixture declares a reach by 'relative'/,
  );
});

test("a declared spelling no case names is a finding", async () => {
  const result = await guardTree(
    THREE_SPELLINGS,
    // The list is read (rule 14 is satisfied); the absolute case is never named.
    SUITE_READS_THE_LIST + "// ext-named, ext-relative\n",
  );

  assert.match(result.failures.join("\n"), /does not name 'ext-path'/);
});

/**
 * Rule 18 — an error class belongs to one package.
 *
 * The clean tree has one package and one error-free source file, so each case adds the
 * duplication and asserts the sentence that names both owners.
 */
const secondPackage = (name) => ({
  [`${name}/package.json`]: JSON.stringify({
    name: `@scope/${name}`,
    novadb: {
      contract: {
        contractId: name,
        contractVersion: "1.0.0",
        compatibilityLevel: "exact",
        scope: "process",
        ownedBy: `@scope/${name}`,
      },
    },
    scripts: {
      build: "tsc -p tsconfig.json",
      lint: "eslint .",
      test: "vitest run",
    },
  }),
  [`${name}/tsconfig.json`]: "{}\n",
  [`${name}/vitest.config.ts`]:
    "export default {\n  test: {\n    include: ['src/**/*.test.ts'],\n" +
    "    testTimeout: 10000,\n    hookTimeout: 10000,\n  },\n};\n",
  [`${name}/src/${name}.ts`]:
    "export class SharedRefusalError extends Error {}\n",
  [`${name}/src/__tests__/${name}.test.ts`]: "export const covered = true;\n",
});

test("an error class exported by two packages is a finding", async () => {
  const result = await withTree(
    {
      ...FILES,
      ...secondPackage("two"),
      "pnpm-workspace.yaml": "packages:\n  - one\n  - two\n",
    },
    (dir) => {
      write(
        dir,
        "one/src/one.ts",
        "export class SharedRefusalError extends Error {}\n",
      );
      return audit(dir);
    },
  );

  assert.ok(
    result.failures.some(
      (failure) =>
        failure.includes("'SharedRefusalError' is exported by") &&
        failure.includes("@scope/one") &&
        failure.includes("@scope/two"),
    ),
    result.failures.join("\n"),
  );
});

test("an error class in one package only is not a finding", async () => {
  const result = await withTree(FILES, (dir) => {
    write(
      dir,
      "one/src/one.ts",
      "export class SharedRefusalError extends Error {}\n",
    );
    return audit(dir);
  });

  assert.ok(
    !result.failures.some((failure) => failure.includes("SharedRefusalError")),
    result.failures.join("\n"),
  );
});

test("the neutral stack block is read and the legacy novadb alias keeps working", async () => {
  const neutral = await withTree(
    {
      ...FILES,
      "one/package.json": JSON.stringify({
        ...JSON.parse(FILES["one/package.json"]),
        version: "1.0.0",
        stack: { contract: CONTRACT_BLOCK },
      }),
    },
    (dir) => audit(dir),
  );
  assert.deepEqual(contractFailures(neutral), []);

  const both = await withTree(
    {
      ...FILES,
      "one/package.json": JSON.stringify({
        ...JSON.parse(FILES["one/package.json"]),
        version: "1.0.0",
        stack: { contract: CONTRACT_BLOCK },
        novadb: { contract: CONTRACT_BLOCK },
      }),
    },
    (dir) => audit(dir),
  );
  assert.deepEqual(contractFailures(both), []);

  const divergent = await withTree(
    {
      ...FILES,
      "one/package.json": JSON.stringify({
        ...JSON.parse(FILES["one/package.json"]),
        version: "1.0.0",
        stack: { contract: CONTRACT_BLOCK },
        novadb: { typeOnly: true },
      }),
    },
    (dir) => audit(dir),
  );
  assert.match(
    divergent.failures.join("\n"),
    /stack block and its legacy novadb alias differ/,
  );
});

test("declarationBlock prefers stack, falls back to novadb and tolerates malformed input", () => {
  assert.deepEqual(
    declarationBlock({
      stack: { singleton: true },
      novadb: { singleton: false },
    }),
    { singleton: true },
  );
  assert.deepEqual(declarationBlock({ novadb: { singleton: false } }), {
    singleton: false,
  });
  assert.deepEqual(
    declarationBlock({ stack: null, novadb: { singleton: true } }),
    { singleton: true },
  );
  assert.deepEqual(declarationBlock({}), {});
  assert.deepEqual(declarationBlock(null), {});
});
