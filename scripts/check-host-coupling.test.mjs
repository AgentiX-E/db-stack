/**
 * Tests for the host-coupling gate.
 *
 * Every rule R1-R7 has a fixture tree that passes and one that injects the
 * violation the rule exists to catch; the CLI is spawned at least once clean
 * and once red so the exit code and root flag are pinned as well.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  PRIMITIVE_FILES,
  REMOVED_COMPATIBILITY_FILES,
  checkCompatibilityRemoval,
  checkExplicitVocabularyExports,
  checkGateRegistration,
  checkGateWiring,
  checkHostFreePrimitives,
  checkManifestNeutralityClosure,
  checkNeutralImports,
  checkTree,
  packageSourceFiles,
  report,
  run,
} from "./check-host-coupling.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "check-host-coupling.mjs");

const VOCABULARY_SOURCE = `import { evaluateConditionTree } from './ConditionLanguage.js';

function helper(value: string): string {
  return value;
}

export function validateResourceAttributesWith(
  vocabulary: TenancyVocabulary,
  type: string,
  attributes: Readonly<Record<string, unknown>> = {},
): void {
  helper(String(attributes));
}

export function validateRoleOperationsWith(vocabulary: TenancyVocabulary, operations: readonly string[]): void {
  helper(String(operations));
}

export function validateConditionWith(vocabulary: TenancyVocabulary, condition: string, resourceType: string): void {
  helper(condition + resourceType);
}

export function validateBindingWith(vocabulary: TenancyVocabulary, binding: string): void {
  helper(binding);
}

export function checkTenancyAccessWith(vocabulary: TenancyVocabulary, input: string): void {
  helper(input);
}
`;

function write(root, file, content) {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function fixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "host-coupling-"));
  const files = {
    "package.json": JSON.stringify(
      {
        scripts: {
          "check:host-coupling": "node scripts/check-host-coupling.mjs",
          verify:
            "pnpm lint && pnpm check:host-coupling && pnpm check:dependency-closure",
        },
      },
      null,
      2,
    ),
    "scripts/preflight.mjs":
      'export const STEPS = [\n  { script: "check:host-coupling", why: "tenancy stays neutral" },\n];\n',
    ".github/workflows/ci.yml":
      "jobs:\n  quality:\n    steps:\n      - run: pnpm check:host-coupling\n",
    "packages/node/package.json": JSON.stringify(
      {
        exports: {
          "./auth": {
            types: "./dist/auth/index.d.ts",
            import: "./dist/auth/index.js",
            default: "./dist/auth/index.js",
          },
        },
      },
      null,
      2,
    ),
    "packages/node/src/auth/index.ts":
      "export * from './identity/TenancyVocabulary.js';\n",
    [PRIMITIVE_FILES[0]]: VOCABULARY_SOURCE,
    [PRIMITIVE_FILES[1]]:
      "export function evaluateConditionTree(): boolean {\n  return true;\n}\n",
    [PRIMITIVE_FILES[2]]:
      "export function judgeOperationSet(): string {\n  return 'OK';\n}\n",
    [PRIMITIVE_FILES[3]]:
      "export function AccessContextVerdict(): string {\n  return 'ok';\n}\n",
    ...overrides,
  };
  for (const [file, content] of Object.entries(files)) {
    if (content === null) continue;
    write(root, file, content);
  }
  return root;
}

function withFixture(t, overrides, body) {
  const root = fixture(overrides);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  body(root);
}

test("a clean fixture passes every rule and the real tree passes too", () => {
  const root = fixture();
  try {
    assert.deepEqual(checkTree(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(checkTree(ROOT), []);
});

test("R1 reports a host literal, a host table marker and a missing primitive", (t) => {
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[1]]:
        "// a novadb.table comment\nexport const STANDARD_RESOURCE_TYPES = {};\nexport const ok = true;\n",
    },
    (root) => {
      const findings = checkHostFreePrimitives(root);
      assert.deepEqual(
        findings.map((item) => [item.rule, item.file, item.line]),
        [
          ["R1", PRIMITIVE_FILES[1], 1],
          ["R1", PRIMITIVE_FILES[1], 2],
        ],
      );
      assert.match(findings[0].message, /host resource literal/);
    },
  );
  withFixture(t, { [PRIMITIVE_FILES[2]]: null }, (root) => {
    const findings = checkHostFreePrimitives(root);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, "R1");
    assert.match(findings[0].message, /missing/);
  });
});

test("R2 rejects a default host vocabulary, a non-first vocabulary and a missing export", (t) => {
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[0]]: VOCABULARY_SOURCE.replace(
        "vocabulary: TenancyVocabulary,\n  type: string,",
        "vocabulary: TenancyVocabulary = HOST_VOCABULARY,\n  type: string,",
      ),
    },
    (root) => {
      const findings = checkExplicitVocabularyExports(root);
      assert.equal(
        findings.some((item) => /default host vocabulary/.test(item.message)),
        true,
      );
    },
  );
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[0]]: VOCABULARY_SOURCE.replace(
        "export function validateRoleOperationsWith(vocabulary: TenancyVocabulary, operations: readonly string[]): void {",
        "export function validateRoleOperationsWith(operations: readonly string[], vocabulary: TenancyVocabulary): void {",
      ),
    },
    (root) => {
      const findings = checkExplicitVocabularyExports(root);
      assert.equal(
        findings.some((item) =>
          /must declare vocabulary as its first parameter/.test(item.message),
        ),
        true,
      );
    },
  );
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[0]]: VOCABULARY_SOURCE.replace(
        "export function validateRoleOperationsWith(vocabulary: TenancyVocabulary, operations: readonly string[]): void {",
        "export function validateRoleOperationsWith(vocabulary: string, operations: readonly string[]): void {",
      ),
    },
    (root) => {
      const findings = checkExplicitVocabularyExports(root);
      assert.equal(
        findings.some((item) =>
          /must be typed TenancyVocabulary/.test(item.message),
        ),
        true,
      );
    },
  );
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[0]]: VOCABULARY_SOURCE.replace(
        /export function checkTenancyAccessWith[\s\S]*?\n}\n/,
        "",
      ).replace(
        "export function validateBindingWith(vocabulary: TenancyVocabulary, binding: string): void {",
        "export const validateBindingWith = function (vocabulary: TenancyVocabulary, binding: string): void {\n  helper(binding);\n};\nexport function unused(vocabulary: TenancyVocabulary): void {",
      ),
    },
    (root) => {
      const findings = checkExplicitVocabularyExports(root);
      assert.equal(
        findings.some((item) =>
          /checkTenancyAccessWith is missing/.test(item.message),
        ),
        true,
      );
    },
  );
});

test("R2 accepts a non-host default and traverses arrow exports", (t) => {
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[0]]: VOCABULARY_SOURCE.replace(
        "export function validateBindingWith(vocabulary: TenancyVocabulary, binding: string): void {",
        "export const validateBindingWith = (\n  vocabulary: TenancyVocabulary,\n  binding: string,\n): void => {\n  helper(binding);\n};\nexport function plain(value: number = 1): number {\n  return value;\n}\nexport function validateBindingWithOld(vocabulary: TenancyVocabulary, binding: string): void {",
      ).replace(
        "export function validateRoleOperationsWith(vocabulary: TenancyVocabulary, operations: readonly string[]): void {",
        "export function validateRoleOperationsWith(vocabulary: TenancyVocabulary, operations: readonly string[] = []): void {",
      ),
    },
    (root) => {
      assert.deepEqual(checkExplicitVocabularyExports(root), []);
    },
  );
});

test("R3 allows only the neutral condition-language import", (t) => {
  withFixture(t, {}, (root) => {
    assert.deepEqual(checkNeutralImports(root), []);
  });
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[0]]:
        "import { LegacyHostVocabulary } from './LegacyHostVocabulary.js';\nexport const x = 1;\n",
    },
    (root) => {
      const findings = checkNeutralImports(root);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].rule, "R3");
      assert.match(findings[0].message, /host compatibility module/);
    },
  );
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[2]]:
        "import { something } from './Somewhere.js';\nexport const x = 1;\n",
    },
    (root) => {
      const findings = checkNeutralImports(root);
      assert.equal(findings.length, 1);
      assert.doesNotMatch(findings[0].message, /compatibility module/);
    },
  );
  withFixture(
    t,
    {
      [PRIMITIVE_FILES[1]]:
        "export { CONDITION_OPERATORS } from './Other.js';\nexport const y = 1;\n",
    },
    (root) => {
      assert.equal(checkNeutralImports(root).length, 1);
    },
  );
});

test("R4 reports a present module and an import that reaches it", (t) => {
  withFixture(
    t,
    {
      [REMOVED_COMPATIBILITY_FILES[0]]: "export const old = true;\n",
      "packages/node/src/somewhere.ts":
        "import { old } from './auth/identity/LegacyHostVocabulary.js';\n",
    },
    (root) => {
      const findings = checkCompatibilityRemoval(root);
      assert.equal(findings.length, 2);
      assert.equal(
        findings.every((item) => item.rule === "R4"),
        true,
      );
    },
  );
  withFixture(t, {}, (root) => {
    assert.deepEqual(checkCompatibilityRemoval(root), []);
    assert.equal(
      packageSourceFiles(root).some((file) =>
        file.endsWith("TenancyVocabulary.ts"),
      ),
      true,
    );
    assert.deepEqual(packageSourceFiles(join(root, "missing")), []);
  });
});

test("R4 ignores names in prose, skipped directories and non-TS files", (t) => {
  withFixture(
    t,
    {
      "packages/node/src/auth/__tests__/a.test.ts":
        "// LegacyHostVocabulary is named only in prose\nconst files = ['StandardTenancy.ts'];\n",
      "packages/node/src/node_modules/skip.ts":
        "import { x } from './LegacyHostVocabulary.js';\n",
      "packages/node/src/notes.md":
        "import { x } from './StandardTenancy.js';\n",
    },
    (root) => {
      assert.deepEqual(checkCompatibilityRemoval(root), []);
    },
  );
  withFixture(
    t,
    {
      "packages/node/src/direct.ts":
        "export { x } from './Auth/StandardTenancy';\n",
    },
    (root) => {
      assert.equal(checkCompatibilityRemoval(root).length, 1);
    },
  );
});

test("R5 checks the manifest export, the barrel, and neutrality scan closure", (t) => {
  withFixture(t, {}, (root) => {
    assert.deepEqual(checkManifestNeutralityClosure(root), []);
  });
  withFixture(
    t,
    {
      "packages/node/package.json": JSON.stringify({
        exports: { "./auth": { default: "./dist/other.js" } },
      }),
    },
    (root) => {
      const findings = checkManifestNeutralityClosure(root);
      assert.equal(
        findings.some((item) => /auth export must target/.test(item.message)),
        true,
      );
    },
  );
  withFixture(t, { "packages/node/package.json": null }, (root) => {
    const findings = checkManifestNeutralityClosure(root);
    assert.equal(
      findings.some((item) => /manifest is missing/.test(item.message)),
      true,
    );
  });
  withFixture(t, { "packages/node/package.json": "{ not json" }, (root) => {
    const findings = checkManifestNeutralityClosure(root);
    assert.equal(
      findings.some((item) => /auth export must target/.test(item.message)),
      true,
    );
  });
  withFixture(
    t,
    {
      "packages/node/package.json": JSON.stringify({
        exports: { "./auth": "./dist/auth/index.js" },
        extra: "LegacyHostVocabulary",
      }),
      "packages/node/src/auth/index.ts":
        "export * from './identity/StandardTenancy.js';\n",
    },
    (root) => {
      const findings = checkManifestNeutralityClosure(root);
      assert.equal(
        findings.some((item) =>
          /removed compatibility module LegacyHostVocabulary/.test(
            item.message,
          ),
        ),
        true,
      );
      assert.equal(
        findings.some((item) =>
          /must export .\/identity\/TenancyVocabulary\.js/.test(item.message),
        ),
        true,
      );
      assert.equal(
        findings.some((item) =>
          /names a removed compatibility module/.test(item.message),
        ),
        true,
      );
    },
  );
  withFixture(t, { "packages/node/src/auth/index.ts": null }, (root) => {
    const findings = checkManifestNeutralityClosure(root);
    assert.equal(
      findings.some((item) => /auth barrel is missing/.test(item.message)),
      true,
    );
  });
  withFixture(t, {}, (root) => {
    const findings = checkManifestNeutralityClosure(root, {
      isScannedPath: () => false,
    });
    assert.equal(
      findings.some((item) =>
        /does not scan the neutral primitive/.test(item.message),
      ),
      true,
    );
  });
});

test("R6 requires a named script running this gate", (t) => {
  withFixture(t, {}, (root) => {
    assert.deepEqual(checkGateRegistration(root), []);
  });
  withFixture(
    t,
    {
      "package.json": JSON.stringify({
        scripts: { "check:host-coupling": "node other.mjs" },
      }),
    },
    (root) => {
      assert.equal(checkGateRegistration(root).length, 1);
    },
  );
  withFixture(t, { "package.json": null }, (root) => {
    assert.equal(checkGateRegistration(root).length, 1);
  });
  withFixture(t, { "package.json": "{oops" }, (root) => {
    assert.equal(checkGateRegistration(root).length, 1);
  });
});

test("R7 requires verify, preflight and CI wiring", (t) => {
  withFixture(t, {}, (root) => {
    assert.deepEqual(checkGateWiring(root), []);
  });
  withFixture(
    t,
    {
      "package.json": JSON.stringify({ scripts: { verify: "pnpm lint" } }),
    },
    (root) => {
      const findings = checkGateWiring(root);
      assert.equal(
        findings.some((item) => /verify must run/.test(item.message)),
        true,
      );
      assert.equal(findings.length, 1);
    },
  );
  withFixture(t, { "scripts/preflight.mjs": null }, (root) => {
    const findings = checkGateWiring(root);
    assert.equal(
      findings.some((item) => /preflight STEPS/.test(item.message)),
      true,
    );
  });
  withFixture(
    t,
    { "scripts/preflight.mjs": "export const STEPS = [];\n" },
    (root) => {
      const findings = checkGateWiring(root);
      assert.equal(
        findings.some((item) => /preflight STEPS/.test(item.message)),
        true,
      );
    },
  );
  withFixture(t, { ".github/workflows/ci.yml": "jobs: {}\n" }, (root) => {
    const findings = checkGateWiring(root);
    assert.equal(
      findings.some((item) => /CI must run/.test(item.message)),
      true,
    );
  });
  withFixture(
    t,
    {
      "package.json": JSON.stringify({
        scripts: {
          "check:host-coupling": "node scripts/check-host-coupling.mjs",
          verify: "pnpm check:host-coupling",
        },
      }),
    },
    (root) => {
      assert.deepEqual(checkGateWiring(root), []);
    },
  );
});

test("report prints clean verbose output and finding details", () => {
  const logs = [];
  const errors = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (line) => logs.push(line);
  console.error = (line) => errors.push(line);
  try {
    assert.equal(report([], { verbose: true }), 0);
    assert.match(logs[0], /R1-R7 hold/);
    assert.equal(report([], { verbose: false }), 0);
    const code = report([
      { rule: "R1", file: "x.ts", line: 3, message: "host literal" },
    ]);
    assert.equal(code, 1);
    assert.equal(errors[0], "x.ts:3: R1: host literal");
    assert.match(errors[1], /1 finding/);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test("run judges the real tree and an injected fixture root", (t) => {
  const quiet = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (line) => quiet.push(line);
  console.error = (line) => quiet.push(line);
  try {
    assert.equal(run(["--verbose"]), 0);
    assert.equal(run(["--root"]), 0);
    withFixture(t, {}, (root) => {
      assert.equal(run(["--root", root, "--verbose"]), 0);
    });
    withFixture(
      t,
      { [PRIMITIVE_FILES[0]]: "// novadb.table\n" + VOCABULARY_SOURCE },
      (root) => {
        assert.equal(run(["--root", root]), 1);
      },
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test("the CLI exits 0 on the real tree and 1 on an injected host literal", (t) => {
  const clean = spawnSync(process.execPath, [SCRIPT, "--verbose"], {
    encoding: "utf8",
  });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /R1-R7 hold/);

  withFixture(t, {}, (root) => {
    const ok = spawnSync(process.execPath, [SCRIPT, "--root", root], {
      encoding: "utf8",
    });
    assert.equal(ok.status, 0, ok.stderr);
  });
  withFixture(
    t,
    { [PRIMITIVE_FILES[0]]: "// novadb.table\n" + VOCABULARY_SOURCE },
    (root) => {
      const bad = spawnSync(process.execPath, [SCRIPT, "--root", root], {
        encoding: "utf8",
      });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /R1: host resource literal/);
      assert.match(bad.stderr, /finding\(s\)/);
    },
  );
});
