# Shared dependencies — one object graph, not one install layout

**Why a second copy of a package is legal, silent, and expensive — and what this module does about it.**

An extension declares a dependency range. Another extension declares a different one. The ranges do not
intersect, which is the *definition* of two releases being needed, so the installer nests a second copy
under the first consumer. Nothing fails. Nothing warns. The deployment now has two pools, two loggers, two
maps, and one number that is wrong.

`@agentix-e/db-node` cannot merge the copies — that decision belongs to whoever runs the deployment, and
`overrides` changes which version an extension actually runs. What the package can do is make the layout
visible, at the moment the process starts, with the paths and the ranges in the message.


## Exports at a glance

| Export | Kind | Purpose |
| --- | --- | --- |
| `CopyEvidence` | type | One declaration→resolved-copy row, as the host observed it |
| `InstalledCopy` | type | One copy, with every dependency that resolved to it |
| `DuplicatePackage` | type | A package installed more than once, with the risk its declaration names |
| `CopyDiagnosis` | type | `ok`, the code, the operator-facing message, and the duplicates |
| `SharedDeclaration` | type | The `novadb` block a package publishes in its manifest |
| `DiagnoseCopiesOptions` | type | `failOnAnySplit` and whatever the next caller needs |
| `diagnoseCopies` | function | Report, never perform |
| `assertSingleCopies` | function | The same check, failing the boot |
| `SharedDependencyCopiesError` | class | Carries `code` and the whole `diagnosis` |
| `MULTIPLE_COPIES` | constant | `E_SHARED_DEP_MULTIPLE_COPIES`, for alert rules |

---

## The three pieces

| Export | What it is |
| --- | --- |
| `CopyEvidence` | One resolved copy as the host observed it: package name, version, absolute path, the dependency that declares it, and the range it declares |
| `diagnoseCopies(evidence, declarations, options?)` | Groups the evidence by resolved path and reports the packages installed more than once |
| `assertSingleCopies(...)` | The same check, throwing `SharedDependencyCopiesError` — for a host that would rather not serve from a split layout |

`MULTIPLE_COPIES` is the code (`E_SHARED_DEP_MULTIPLE_COPIES`), so a deployment's alert rule can match the
string instead of the prose around it.

---

## Collecting the evidence

The framework cannot know how many copies exist; the process can, because each copy has a distinct
resolved path. Two ways to collect it, both honest:

```typescript
import { createRequire } from 'node:module';

// Per declarant: what this extension actually gets.
const require = createRequire('/app/node_modules/@acme/ext-reader/index.js');
const resolved = require.resolve('@acme/kit/package.json');
```

```typescript
// Per layout: every `node_modules/@acme/kit` under the app directory.
// Enough to count copies; the per-declarant walk above is what tells you which
// range produced which copy.
```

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
  "novadb": {
    "moduleScopeState": ["LoggingAdapter", "createLogger", "traceContext"],
    "singleton": true
  }
}
```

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
