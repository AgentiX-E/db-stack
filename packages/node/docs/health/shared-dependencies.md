# Shared dependencies — one object graph, not one install layout

**Why a second copy of a package is legal, silent, and expensive — and what this module does about it.**

An extension declares a dependency range. Another extension declares a different one. The ranges do not
intersect, which is the _definition_ of two releases being needed, so the installer nests a second copy
under the first consumer. Nothing fails. Nothing warns. The deployment now has two pools, two loggers, two
maps, and one number that is wrong.

`@agentix-e/db-node` cannot merge the copies — that decision belongs to whoever runs the deployment, and
`overrides` changes which version an extension actually runs. What the package can do is make the layout
visible, at the moment the process starts, with the paths and the ranges in the message.

## Exports at a glance

| Export                        | Kind     | Purpose                                                                 |
| ----------------------------- | -------- | ----------------------------------------------------------------------- |
| `CopyEvidence`                | type     | One declaration→resolved-copy row, as the host observed it              |
| `InstalledCopy`               | type     | One copy, with every dependency that resolved to it                     |
| `DuplicatePackage`            | type     | A package installed more than once, with the risk its declaration names |
| `CopyDiagnosis`               | type     | `ok`, the code, the message, the duplicates and the unknown             |
| `SharedDeclaration`           | type     | The `stack` block a package publishes (legacy `novadb` alias fallback)  |
| `DiagnoseCopiesOptions`       | type     | `failOnAnySplit` and whatever the next caller needs                     |
| `diagnoseCopies`              | function | Report, never perform                                                   |
| `assertSingleCopies`          | function | The same check, failing the boot                                        |
| `SharedDependencyCopiesError` | class    | Carries `code` and the whole `diagnosis`                                |
| `MULTIPLE_COPIES`             | constant | `E_SHARED_DEP_MULTIPLE_COPIES`, for alert rules                         |
| `UnknownCopy`                 | type     | A package whose copy would not answer for its manifest                  |
| `ICopyProbe`                  | type     | The two questions a diagnosis needs answered, as ports                  |
| `CopySubject`                 | type     | Who is depending, and from which directory                              |
| `ResolvedCopy`                | type     | One copy as Node resolves it: path and version                          |
| `UnreadableCopy`              | type     | A copy that is on disk and refused to answer for its manifest           |
| `CopyAnswer`                  | type     | A copy, no copy, or a refusal — the probe's three answers               |
| `isUnreadableCopy`            | function | Narrows an answer to the refusal                                        |
| `nodeCopyProbe`               | constant | Node's own resolver, asked from a directory                             |
| `collectCopyEvidence`         | function | Turns subjects and package names into evidence                          |
| `diagnoseInstalledCopies`     | function | Collect, then report — one call on the boot path                        |
| `assertInstalledCopies`       | function | Collect, then refuse to start                                           |

---

## The three pieces

| Export                                             | What it is                                                                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `CopyEvidence`                                     | One resolved copy as the host observed it: package name, version, absolute path, the dependency that declares it, and the range it declares |
| `diagnoseCopies(evidence, declarations, options?)` | Groups the evidence by resolved path and reports the packages installed more than once                                                      |
| `assertSingleCopies(...)`                          | The same check, throwing `SharedDependencyCopiesError` — for a host that would rather not serve from a split layout                         |

`MULTIPLE_COPIES` is the code (`E_SHARED_DEP_MULTIPLE_COPIES`), so a deployment's alert rule can match the
string instead of the prose around it.

---

## Collecting the evidence

`diagnoseCopies` compares evidence it is handed, and for a long time nothing produced any. Answering "which
copy does this dependency see" means resolving from the depending directory with the algorithm Node uses, and
"with which range did it ask" means reading the manifest above that directory. Both are mechanical, so both
are here:

```typescript
import { collectCopyEvidence, diagnoseInstalledCopies } from '@agentix-e/db-node/health';

const evidence = await collectCopyEvidence({
  subjects: [
    { declaredBy: '@acme/host', dir: '/srv/db' },
    { declaredBy: '@acme/ext-writer', dir: '/srv/db/ext/writer' },
  ],
  packages: ['@acme/kit'],
});

const diagnosis = await diagnoseInstalledCopies({
  subjects: [{ declaredBy: '@acme/host', dir: '/srv/db' }],
  packages: ['@acme/kit'],
  declarations: { '@acme/kit': { singleton: true } },
});
```

`nodeCopyProbe` is the default probe, and it is Node's own resolver: the answer it gives is the answer the
process will get. It tries `<name>/package.json` first; for a package that blocks that subpath it resolves the
entry point and walks up to the manifest whose `name` matches — the only way to answer for a package that
hides its manifest and still be correct. The range is read from the nearest manifest above the directory, so
an extension loaded from `dist/` reports the range its own `package.json` declared.

Every decision is behind `ICopyProbe`: a test substitutes a probe, a host substitutes nothing.

---

## The copy that will not answer

A probe answers three things, not two. `null` means the package is not installed; a `ResolvedCopy` means it
is; and `UnreadableCopy` means **it is installed and its `package.json` cannot be read** — the state an
interrupted `npm`/`pnpm`, a full disk, or a killed container leaves behind.

The distinction is not cosmetic. Node reads a package's manifest to interpret _any_ request for it, so a
truncated manifest makes `@acme/kit/package.json` and `@acme/kit` fail alike. Reported as absence, that copy
disappears from the evidence, and a layout with two copies on disk is pronounced clean:

```
no shared dependency is installed twice (1 package(s) observed)      ← before
```

`nodeCopyProbe` separates the two by the resolver's own codes: `MODULE_NOT_FOUND` and
`ERR_PACKAGE_PATH_NOT_EXPORTED` are absence (the second is a package that hides its manifest, which falls
back to its entry point), and everything else — `ERR_INVALID_PACKAGE_CONFIG`, `ERR_INVALID_PACKAGE_TARGET`,
`EACCES`, `EISDIR` — is a copy that exists. The copy's directory is found by walking `node_modules` upward
from the subject, because the error's `path` property is empty and a diagnosis that parses a message breaks
on the next wording change.

The evidence row carries `manifestError`, and the diagnosis reports it under `unknown` — a count that could
not be taken, as opposed to `duplicates`, a count that is too high. It is a count of **copies**: one broken
directory resolved by two subjects (the working directory and an extension under it) is one entry and one
paragraph, because the evidence is per subject and this number is per copy. The same rule covers a walk that
found no directory at all — `path: ''` means nothing to look at, so two subjects that could not find a copy
are one unknown count, not two.

```
E_SHARED_DEP_MULTIPLE_COPIES: 1 could not be read, so how many are installed is unknown
  @acme/kit — the copy at /app/node_modules/@acme/ext-writer/node_modules/@acme/kit did not answer for its manifest
    ERR_INVALID_PACKAGE_CONFIG: Invalid package config /app/node_modules/@acme/ext-writer/node_modules/@acme/kit/package.json
```

`isUnreadableCopy(answer)` is the narrowing, so a caller that only reports on layouts does not have to
inspect fields. An unknown count refuses the boot just as a split does: a count that could not be taken is
not a count of one.

---

## Reading the answer

```typescript
import { diagnoseCopies } from '@agentix-e/db-node/health';

const diagnosis = diagnoseCopies(evidence, {
  '@acme/kit': { singleton: true, moduleScopeState: ['createLogger', 'traceContext'] },
});

if (!diagnosis.ok) console.error(diagnosis.message);
```

```
E_SHARED_DEP_MULTIPLE_COPIES: 1 shared package(s) are installed more than once
  @acme/kit — 2 copies
    @acme/kit 1.0.0  /app/node_modules/@acme/ext-writer/node_modules/@acme/kit
      declared by @acme/ext-reader ^1.0.0
    @acme/kit 2.0.0  /app/node_modules/@acme/kit
      declared by @acme/ext-writer ^2.0.0
    at risk: process-unique identity, shared state (createLogger, traceContext)
```

Three details in that message are the product:

- **Both paths.** The version alone does not say which copy an extension loads; the path does.
- **Both ranges.** "2.0.0 and 1.0.0 are installed" is a fact. "`@acme/ext-reader` declares `^1.0.0`" is the
  sentence that tells you which dependency to change.
- **What is at risk.** Derived from the package's own declaration, not guessed: a `singleton` means
  process-unique identity is at stake, and each `moduleScopeState` export is state that is now duplicated.

---

## What counts as a copy

Copies are counted by **resolved path**, not by version and not by declaration row. Two dependencies that
resolve to the same copy are one copy with two declarants — which is exactly what the `overrides` remedy
produces, and reporting it as a split would make the cure indistinguishable from the disease.

A split of a package that declares nothing is reported but does not fail: two copies of a pure function
agree. Pass `{ failOnAnySplit: true }` if your deployment would rather know about every split regardless.

---

## Declaring the risk

A package says what it holds in module scope, in its own manifest:

```json
{
  "name": "@agentix-e/db-cluster",
  "stack": {
    "moduleScopeState": ["LoggingAdapter", "createLogger", "traceContext"],
    "singleton": true
  }
}
```

`readCopyDeclarations` reads `stack` first and falls back to the legacy `novadb` alias
(`manifest.stack ?? manifest.novadb`) for manifests published before the rename; when both
blocks are present `stack` is the one read and the manifest gate refuses a disagreement.

`moduleScopeState` names exports whose behaviour depends on state in the module's own scope.
`singleton` is the stronger claim: exactly one of this object must exist in the process. The repository
gate (`scripts/check-gates.mjs`, rule 10) refuses an import of a declared export from another workspace
package, so the dangerous import fails before the artifact is built rather than at boot.

---

## Failing instead of reporting

```typescript
import { assertSingleCopies } from '@agentix-e/db-node/health';

assertSingleCopies(evidence, declarations); // throws SharedDependencyCopiesError
```

The error carries `code` and the whole `diagnosis`, so a supervisor can log the message and the structured
duplicate list without parsing the report.

## What this module does not do

- **Merge copies.** Reported, never performed.
- **Pick a provider.** `get()` still returns the highest priority; the registry is a lookup table.
- **Detect the layout from inside a package.** The evidence comes from the host, which is the only place
  that knows what it installed.
- **Repair a copy.** A manifest it cannot read is named, located and refused — the file is the installer's
  to restore, and a process that rewrote it would be guessing at what the install meant.
