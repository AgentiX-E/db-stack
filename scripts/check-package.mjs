#!/usr/bin/env node
/**
 * check-package — verify the *published* artefacts are actually consumable.
 *
 * Compiling successfully is not the same as being importable: declaration
 * entry points can point at files that are never emitted, and extensionless
 * ESM specifiers fail at runtime in Node. This check loads every published
 * entry point from `dist/` in a plain Node process (no bundler, no tsx) and
 * asserts the documented exports exist.
 *
 * Existing is not the same as working, either — and that half of the job has moved.
 * Three published features once passed the compiler and the whole test suite while
 * throwing `ReferenceError: require is not defined in ES module scope`, losing a
 * trace id across an async boundary, or delivering a change to no sink at all. The
 * `behaviour` closures that called them lived in this file's data table, and the
 * Quality job — where this gate's own tests run — has no `dist/`, so they were the
 * one part of a gate that no test could reach. They now run in the E2E job, in
 * `e2e/harness/published-artefact.ts`, where there is something to call and a
 * ruler that can measure it; the debt entry that recorded them is gone.
 *
 * What is left here is the part a *build* can answer: does every declared entry
 * point exist, does it import in a plain process, and does it export what the docs
 * promise.
 *
 * It was the one gate no test loaded, and the reason was circular: importing the
 * module ran the check, and the check needed a build, so the Quality job — which
 * deliberately does not build — could not measure it. The driver is now a
 * function, the process it starts is a parameter, and `check-package.test.mjs`
 * builds throwaway packages with a real `dist/` and judges them. The rule that
 * matters most, "a package ships its docs or the check fails", had never been
 * shown to fail; a rule nobody has seen fire is a rule nobody knows still works.
 *
 * Usage: node scripts/check-package.mjs
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { workspacePackages } from "./check-docs-api.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * The targets this gate judges, and the exports each one promises.
 *
 * This used to be a module of its own, because three of the entries carried a
 * `behaviour` closure that could not be measured where this gate runs. Those
 * closures moved to `e2e/harness/published-artefact.ts`, so the split outlived its
 * reason and the table came home: a one-caller module boundary is a boundary nobody
 * crosses.
 */
export const TARGETS = [
  {
    dir: "packages/cluster",
    entry: ".",
    expect: [
      "RaftAdapter",
      "RaftTcpTransport",
      "SqliteStorage",
      "RaftGroupManager",
      "HAFailoverDetector",
      "FencingManager",
      "RaftJointConsensusEngine",
      "MessageCompressor",
      "EventBus",
      "SessionManager",
      "MerkleTree",
      "traceContext",
    ],
  },
  {
    dir: "packages/cluster",
    entry: "./testing",
    expect: ["TestCluster", "generateClusterCerts", "LinearizabilityChecker"],
  },
  { dir: "packages/cluster", entry: "./raft", expect: ["RaftAdapter"] },
  {
    dir: "packages/cluster",
    entry: "./transport",
    expect: ["RaftTcpTransport"],
  },
  { dir: "packages/cluster", entry: "./storage", expect: ["SqliteStorage"] },
  {
    dir: "packages/federation",
    entry: ".",
    expect: [
      "FederationManager",
      "MultiLeaderReplication",
      "OutboxStore",
      "TcpSecureTransport",
      "ExactlyOnceCDCPipeline",
      "AntiEntropy",
      "ConflictResolver",
      "DedupRing",
      "HLC",
      "CDCSubscriptionPump",
      "CDCPublicationRegistry",
      "CDCEngine",
      "InMemoryCDCSink",
      "CDCSinkResolver",
      "projectChangeEvent",
    ],
  },
  {
    dir: "packages/federation",
    entry: "./transport",
    expect: ["TcpSecureTransport"],
  },
  {
    dir: "packages/federation",
    entry: "./testing",
    expect: ["CDCFailureInjector"],
  },
  {
    dir: "packages/node",
    entry: ".",
    expect: [
      "core",
      "health",
      "metrics",
      "backup",
      "audit",
      "security",
      "observability",
      "chaosengine",
      "slacollector",
    ],
  },
  {
    dir: "packages/node",
    entry: "./security",
    expect: ["KeyManager", "RBACEngine"],
  },
  {
    // `verifyTrail`/`sealEntry` are here because tamper-evidence is only a claim
    // a deployment can check for itself if the link rule is published; a store
    // that could verify but never explain the rule would be asking to be trusted.
    dir: "packages/node",
    entry: "./audit",
    expect: [
      "FileAuditStore",
      "InMemoryAuditStore",
      "JsonAuditExporter",
      "sealEntry",
      "verifyTrail",
      "describeVerification",
      "CHAIN_DOMAIN",
      "GENESIS_DIGEST",
    ],
  },
  {
    // The names this entry used to assert — `InMemoryBackupManager`,
    // `InMemoryPITRManager` — are gone: neither moved a byte. What replaced them
    // is asserted here, so the day `BackupManager` stops being exported is the
    // day this gate fails rather than the day a deployment discovers it.
    //
    // `FileSystemStorageBackend` and the record format are here for the same
    // reason the audit chain's helpers are: a backup an operator cannot read out of
    // the bucket by hand is a backup whose recovery depends on this package working.
    dir: "packages/node",
    entry: "./backup",
    expect: [
      "BackupManager",
      "DirectoryBackupSource",
      "FileSystemStorageBackend",
      "InMemoryStorageBackend",
      "RetentionPolicyEvaluator",
      "BackupVerifier",
      "compareLsn",
      "readDirectoryArtifact",
      "writeDirectoryArtifact",
      "hashFile",
      "inventoryKey",
      "inventoryPrefix",
      "serializeRecord",
      "parseRecord",
      "InventoryRecordError",
      "INVENTORY_FORMAT",
    ],
  },
  {
    dir: "packages/cluster",
    entry: "./assemblers",
    expect: ["ClusterScalingExecutor", "ClusterRolloutPlanner"],
  },
  {
    dir: "packages/federation",
    entry: "./query",
    expect: ["FederatedQueryRouter"],
  },
  {
    dir: "packages/federation",
    entry: "./schema",
    expect: ["SchemaFederator"],
  },
];

/** `cluster`, `cluster/testing` — how a reader names the entry that failed. */
export function labelOf(target) {
  return `${target.dir}${target.entry === "." ? "" : `/${target.entry.slice(2)}`}`;
}

/**
 * What a target promises to publish, or the reason it cannot be checked.
 *
 * A returned finding rather than an exception: "the manifest names a file that
 * was never emitted" is one of the defects this gate exists to report, and a
 * check that dies on it reports nothing.
 */
export function resolveTarget(target, root) {
  const pkgDir = resolve(root, target.dir);
  const label = labelOf(target);

  const manifestPath = join(pkgDir, "package.json");
  if (!existsSync(manifestPath))
    return { label, pkgDir, problem: "package.json missing" };

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const subpath = manifest.exports?.[target.entry];
  if (!subpath)
    return {
      label,
      pkgDir,
      problem: `no "exports" entry for "${target.entry}"`,
    };

  // Resolve the file the package *publishes* for this subpath. Importing the
  // package name would additionally require a node_modules link that only
  // exists in a consumer install, so the check is anchored to the declared
  // target instead: it still fails when the path is not emitted, when an ESM
  // specifier lost its extension, or when an export is missing.
  const declared = subpath.import ?? subpath.default ?? subpath;
  const entryFile = resolve(pkgDir, declared);
  if (!existsSync(entryFile))
    return {
      label,
      pkgDir,
      problem: `declared entry not emitted (${declared})`,
    };

  return { label, pkgDir, entryFile };
}

/**
 * The module a consumer's plain Node process is asked to run.
 *
 * The program travels as source, because the child cannot see the parent's
 * closures. That is the point: it exists to run the artefact in a process the test
 * transform has not touched, and sharing a module graph with the gate would undo
 * exactly what it measures.
 */
export function probeModule(target, entryFile) {
  return `
    const expected = ${JSON.stringify(target.expect)};
    const url = ${JSON.stringify(pathToFileURL(entryFile).href)};
    const loaded = await import(url);
    const missing = expected.filter((name) => !(name in loaded));
    if (missing.length > 0) {
      console.error('missing exports: ' + missing.join(', '));
      process.exit(1);
    }
    console.log('ok (' + Object.keys(loaded).length + ' exports)');
  `;
}

/** What a failing child says when it says something worth reading. */
const DIAGNOSIS = /\b\w*Error\b|missing exports:/;

/**
 * The head of a failing child's output, with the diagnosis first.
 *
 * "AssertionError: MerkleTree.build() must not double the leaf set" is the whole
 * diagnosis, and the first four lines of a crashed Node process are four frames
 * of `node:internal/…` — so the line that names the failure is moved to the
 * front rather than hoped for inside a fixed window.
 */
export function summarise(result) {
  const lines = (result.stderr || result.stdout)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const diagnosis = lines.findIndex((line) => DIAGNOSIS.test(line));
  if (diagnosis > 0) lines.unshift(...lines.splice(diagnosis, 1));
  return lines.slice(0, 4).join(" | ");
}

/**
 * Output files in `dist/` that no source file could have produced.
 *
 * `tsc` emits; it does not delete. A module removed from `src/` keeps its `.js`, its
 * `.d.ts` and both maps in `dist/` across every later build, so a package that deleted
 * a class still publishes it — and this gate loads the artefact rather than the source,
 * so it would happily import the ghost and report the export as present.
 *
 * Measured on this repository before the build scripts were fixed:
 * `node/dist/backup/impl/InMemoryBackupManager.d.ts` survived two builds after its
 * source was deleted in iteration 63, and `InMemoryBackupManager` is the simulator that
 * same iteration removed *because it never moved a byte*. A published package that
 * still offers it is the defect the deletion was supposed to end.
 *
 * A package with no `dist/` is not a finding: the Quality job deliberately does not
 * build, and a gate that fails there would be a gate that has to be switched off.
 */
export function orphanOutputs(pkgDir, srcDir = "src") {
  const dist = join(pkgDir, "dist");
  if (!existsSync(dist)) return [];
  // A vendored package ships its build output without the TypeScript sources;
  // there is no `src/` to compare against, so every emitted file is expected.
  if (!existsSync(join(pkgDir, srcDir))) return [];

  const orphans = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      // Every emitted extension names the same source file: `a.js`, `a.d.ts`,
      // `a.js.map` and `a.d.ts.map` all come from `a.ts`.
      const emitted = path.slice(dist.length + 1);
      const source = emitted
        .replace(/\.d\.ts\.map$/, ".ts")
        .replace(/\.d\.ts$/, ".ts")
        .replace(/\.js\.map$/, ".ts")
        .replace(/\.js$/, ".ts");
      // A prebuilt tree copied verbatim into `dist/` (the embedded Raft core,
      // which ships as .js/.d.ts rather than compiled .ts) keeps its own
      // extension, so the same relative path under `src/` is its source.
      const produced =
        existsSync(join(pkgDir, srcDir, source)) ||
        existsSync(join(pkgDir, srcDir, emitted));
      if (!produced) orphans.push(emitted);
    }
  };
  walk(dist);
  return orphans.sort();
}

/**
 * The file paths out of `npm pack --json`, in either shape npm prints it.
 *
 * npm 10 and 11 print a one-element array; npm 12 prints an object keyed by package
 * name. Both are "the pack manifest", and a reader that assumes one shape does not
 * disagree with the other — it throws, and the caller reports the throw as a pack
 * manifest it could not read, which counts as a missing `docs/` tree. That is how
 * this was found: a machine with npm 12 turned the rule into a finding against every
 * package on a tree where every package ships its docs, and the gate that exists to
 * catch a missing tarball entry was the thing failing.
 *
 * Neither shape is deprecated as far as the registry is concerned, so this accepts
 * both rather than pinning to whichever npm the release happens to be cut with.
 */
export function packedPaths(stdout) {
  const manifest = JSON.parse(stdout);
  const entries = Array.isArray(manifest)
    ? manifest
    : Object.values(manifest ?? {});
  const entry = entries[0];
  if (!entry || !Array.isArray(entry.files)) {
    throw new TypeError("the pack manifest carries no file list");
  }
  return entry.files.map((file) => file.path);
}

/**
 * The documentation has to be in the tarball as well as in the repository.
 *
 * Every package here ships `dist`, `README.md` and `CHANGELOG.md`, and every one
 * of the fourteen with a `docs/` tree left it out — so the reference pages this
 * repository gates so carefully (`api-reference.md`, the harness pages, the
 * engine-adapter guide) were readable on GitHub and absent from
 * `node_modules`, which is the first place a consumer looks.
 *
 * The assertion reads `npm pack`, not the manifest: `files` can name a directory
 * that a `.npmignore` then empties, and only the tarball knows what a consumer
 * receives.
 */
export function checkPublishedDocs(root, options = {}) {
  const error = options.error ?? console.error;
  const pack =
    options.pack ??
    ((dir) =>
      spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
        cwd: dir,
        encoding: "utf8",
      }));

  let missing = 0;

  for (const pkg of workspacePackages(root)) {
    if (!existsSync(join(pkg.abs, "docs"))) continue;

    const packed = pack(pkg.abs);
    if (packed.status !== 0) {
      error(`\u2717 ${pkg.dir}: npm pack failed`);
      missing += 1;
      continue;
    }

    let paths;
    try {
      paths = packedPaths(packed.stdout);
    } catch {
      error(`\u2717 ${pkg.dir}: could not read the pack manifest`);
      missing += 1;
      continue;
    }

    const pages = paths.filter((path) => path.startsWith("docs/"));
    if (pages.length === 0) {
      error(
        `\u2717 ${pkg.dir}: docs/ exists in the repository but not in the tarball`,
      );
      missing += 1;
    }
  }

  return missing;
}

/**
 * Every directory whose manifest describes a published package: the workspace
 * packages that document a source entry point, plus the vendored packages under
 * `vendor/` whose build output is published directly.
 */
function publishedManifestPackages(root) {
  const packages = workspacePackages(root);
  const vendor = join(root, "vendor");
  if (existsSync(vendor)) {
    for (const entry of readdirSync(vendor, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const abs = join(vendor, entry.name);
      if (!existsSync(join(abs, "package.json"))) continue;
      packages.push({ dir: `vendor/${entry.name}`, abs });
    }
  }
  return packages;
}

/**
 * Whether a package can be *published at all*, read from its manifest and its directory.
 *
 * The gate above answers "does the emitted entry point import"; this answers the
 * question a registry asks before it will accept the tarball. The two are different
 * failures with the same symptom — a consumer who cannot use the package — and only
 * one of them is visible from inside this repository: the workspace link resolves a
 * package the installer would refuse.
 *
 * Measured on this repository when the rule was written, all four findings real:
 *
 * | Package | What the tarball was missing |
 * | --- | --- |
 * | `@agentix-e/db-node` | `LICENSE` — the text was at the repository root, and npm packs only the package's own directory |
 * | `@agentix-e/db-extension` | `LICENSE`, `README.md`, `license`, `engines` — six files, `package.json` alone at the root |
 *
 * A `README.md` is not decoration here: it is the package page on the registry and
 * the first file a consumer opens in `node_modules`. A missing `license` field is
 * worse than a missing file — the registry marks the package unlicensed, and a
 * downstream audit reports it as such.
 *
 * Every rule is one line, and each one names what a consumer loses. Nothing is
 * checked that a *published* package would not notice: a `private` package is
 * skipped rather than held to a contract it never signed.
 */
export function checkPublishedManifests(root, options = {}) {
  const error = options.error ?? console.error;
  const exists = options.exists ?? existsSync;
  const readManifest =
    options.readManifest ??
    ((dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")));
  const packages = options.packages ?? publishedManifestPackages(root);

  // A workspace with no root manifest is a fixture, not a repository; reading it as
  // an empty manifest makes every package's licence a mismatch, which is the finding
  // a real workspace in that state deserves, and it is a finding rather than a crash.
  const rootManifest = (() => {
    try {
      return readManifest(root);
    } catch {
      return {};
    }
  })();

  let findings = 0;
  const report = (dir, message) => {
    error(`\u2717 ${dir}: ${message}`);
    findings += 1;
  };

  for (const pkg of packages) {
    const manifest = readManifest(pkg.abs);
    if (manifest.private === true) continue;

    if (manifest.license !== rootManifest.license) {
      report(
        pkg.dir,
        `"license" is ${JSON.stringify(manifest.license)}, and the repository is ${JSON.stringify(rootManifest.license)}; the registry records the field, not the file`,
      );
    }

    // Both travel in the tarball only if they sit in the package's own directory:
    // npm includes `README` and `LICENSE` from the package root, never from above it.
    for (const file of ["LICENSE", "README.md"]) {
      if (!exists(join(pkg.abs, file))) {
        report(
          pkg.dir,
          `${file} is not in the package directory, so it is not in the tarball`,
        );
      }
    }

    if (manifest.engines?.node === undefined) {
      report(
        pkg.dir,
        'no "engines.node"; the install succeeds on a runtime that will fail at the first call',
      );
    }

    // A scoped name publishes restricted unless it says otherwise, and a restricted
    // publish is a package nobody outside the organisation can install.
    if (manifest.publishConfig?.access !== "public") {
      report(
        pkg.dir,
        'publishConfig.access is not "public"; a scoped name defaults to restricted',
      );
    }

    // `workspace:` is rewritten by the publishing tool; `file:` and `link:` are not,
    // and a consumer's installer has no directory to point them at.
    for (const field of [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      for (const [name, range] of Object.entries(manifest[field] ?? {})) {
        if (typeof range === "string" && /^(file|link):/.test(range)) {
          report(
            pkg.dir,
            `${field}.${name} is "${range}", which no consumer can resolve`,
          );
        }
      }
    }

    // TypeScript reads conditions in order and stops at the first match, so a
    // `types` condition after `import` is a condition an older resolver never reaches.
    const dot = manifest.exports?.["."];
    if (dot !== undefined && typeof dot === "object") {
      const [first] = Object.keys(dot);
      if (first !== "types") {
        report(
          pkg.dir,
          `"${first}" is the first condition of exports["."]; "types" has to be first or a resolver stops before it`,
        );
      }
    }

    if (!(manifest.files ?? []).includes("dist")) {
      report(
        pkg.dir,
        '"files" does not name "dist", so the entry points are not in the tarball',
      );
    }
  }

  return findings;
}

/**
 * Judge every target and say so.
 *
 * The two sinks and the process the artefacts run in are parameters. A gate
 * whose only reachable path is the command line is a gate no test can start,
 * and this one spent several iterations in exactly that state.
 */
export function run(root = ROOT, options = {}) {
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const spawn = options.spawn ?? spawnSync;
  const targets = options.targets ?? TARGETS;

  let failures = 0;

  for (const target of targets) {
    const resolved = resolveTarget(target, root);
    if (resolved.problem) {
      error(`\u2717 ${resolved.label}: ${resolved.problem}`);
      failures += 1;
      continue;
    }

    const result = spawn(
      process.execPath,
      ["--input-type=module", "-e", probeModule(target, resolved.entryFile)],
      { cwd: resolved.pkgDir, encoding: "utf8" },
    );

    if (result.status !== 0) {
      error(`\u2717 ${resolved.label}: ${summarise(result)}`);
      failures += 1;
    } else {
      log(`\u2713 ${resolved.label} ${result.stdout.trim()}`);
    }
  }

  // One per package rather than one per target: three entry points of the same
  // package would otherwise report the same ghost three times.
  for (const dir of [...new Set(targets.map((target) => target.dir))]) {
    for (const orphan of orphanOutputs(resolve(root, dir))) {
      error(
        `\u2717 ${dir}/dist/${orphan}: no source file produces it (\`tsc\` does not delete)`,
      );
      failures += 1;
    }
  }

  failures += checkPublishedManifests(root, {
    error,
    packages: options.packages,
    exists: options.exists,
  });
  failures += checkPublishedDocs(root, { error, pack: options.pack });

  if (failures > 0) {
    error(`\nPackage check FAILED (${failures} finding(s))`);
    return 1;
  }
  log(
    "\nPackage check passed: every published entry point is importable, every documented export is there, " +
      "every manifest a registry would accept, and every package ships its documentation.",
  );
  return 0;
}

/**
 * Whether this module was started as the program.
 *
 * Spelled out rather than inlined, so a test can ask the runtime's question.
 */
export function isEntryPoint(entry, moduleUrl = import.meta.url) {
  return entry ? moduleUrl === pathToFileURL(entry).href : false;
}

if (isEntryPoint(process.argv[1])) {
  process.exit(run(ROOT, { log: console.log, error: console.error }));
}
