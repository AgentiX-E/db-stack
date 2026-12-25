# @agentix-e/db-node/extension

**What an extension is handed, and the one import it may not make.**

An extension is a module the host loads. It is not a second copy of the framework: the host constructs the
provider registry, the extension registry and the process store, and hands them over as one
`ExtensionContext`. Everything in this module exists to keep that true — because an extension that imports
`@agentix-e/db-node` to build its own registry gets one that shares nothing with the host's, and nothing
anywhere reports the difference.

## Exports at a glance

| Export                          | Kind     | Purpose                                                                               |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------- |
| `ExtensionContext`              | type     | The host's registries plus the process store                                          |
| `createExtensionContext`        | function | Builds the context; the host passes the instances it owns                             |
| `loadExtension`                 | function | Scans, refuses, activates and returns `dispose()` for resources                       |
| `importExtension`               | function | Scans, refuses and evaluates a module without activating it                           |
| `ExtensionResourceTracker`      | class    | Per-slot/version/phase resource scopes, released in reverse registration order        |
| `ExtensionResourceError`        | class    | `E_RESOURCE_SCOPE_CLOSED` or `E_RESOURCE_DUPLICATE`                                   |
| `NpmExtensionDownloader`        | class    | Default npm-registry downloader: multi-registry, auth, integrity, safe tar extraction |
| `ExtensionDownloadError`        | class    | Named download refusals (`E_EXTENSION_*`)                                             |
| `ExtensionRolloutCoordinator`   | class    | Rollout confirmation ledger with `all` / `quorum` policy                              |
| `ExtensionRolloutError`         | class    | Named ledger refusals (`E_ROLLOUT_*`)                                                 |
| `ExtensionLifecycleManager`     | class    | Drives install → load → start → stop → unload → uninstall and rolling updates         |
| `ExtensionLifecycleError`       | class    | Named lifecycle refusals (`E_LIFECYCLE_*`)                                            |
| `ExtensionReleaseWatcher`       | class    | Polls a shared release manifest and applies changed slots                             |
| `parseExtensionReleaseManifest` | function | Validates a manifest and resolves each entry beside it                                |
| `ExtensionReleaseManifestError` | class    | `E_EXTENSION_MANIFEST_UNREADABLE` / `E_EXTENSION_MANIFEST_INVALID`                    |
| `scanModule`                    | function | The reader behind `E_EXTENSION_IMPORTS_CORE`: specifiers and mentions                 |
| `ExtensionLoadError`            | class    | `code` plus the entry it is about                                                     |
| `CORE_PACKAGE`                  | constant | `@agentix-e/db-node`, in one place                                                    |
| `SharedStore`                   | class    | Rows shared by every copy in the process                                              |
| `sharedStore`                   | function | A process-scoped store, keyed by an identity                                          |
| `SHARED_STORE_KEY`              | constant | The `Symbol.for` key both copies compute                                              |
| `storeKeyFor`                   | function | The default key for a host: one cell per host name, no version                        |
| `ExtensionRegistry`             | class    | Two live versions per slot: one active, one retiring; `inUse`/`rollback`              |
| `ExtensionUpgradeOrchestrator`  | class    | One-call upgrade: register, load, wait for drain, retire, dispose; restore on failure |
| `ExtensionUpgradeError`         | class    | `E_EXTENSION_LOAD_FAILED` or `E_EXTENSION_UPGRADE_IN_PROGRESS`                        |
| `IExtensionStore`               | type     | The store port; `ExtensionStorePort` from `@agentix-e/db-extension`                   |
| `IStoreBackend`                 | type     | The host-supplied half of a store that crosses a process                              |
| `MirroredStore`                 | class    | Local cell plus write-through, ordered by stamp, failures kept                        |
| `MirroredStoreOptions`          | type     | `clock`, `writer`, `onConflict`, `maxConflicts`, `log`, `decisionAttempts`            |
| `RowStamp`                      | type     | When a row was written: `wall`, `logical`, `by`                                       |
| `RowClock`                      | type     | `next()` and `observe(stamp)` — what the store asks about order                       |
| `rowStamp`                      | function | Builds a stamp                                                                        |
| `compareRowStamps`              | function | Total order; `undefined` (a row from before stamps) is smallest                       |
| `stampClock`                    | function | The default clock: a hybrid logical clock over `Date.now()`                           |
| `StoreConflict`                 | type     | One write that lost, with both values and which side was kept                         |
| `StoreWriteFailure`             | type     | One write the backend refused: operation, key, error                                  |
| `StoreRow`                      | type     | One row a store believes: `key`, `value`, `stamp`, `deleted`                          |
| `IStoreSnapshot`                | type     | `snapshot()` — what a replication transport needs from a store                        |
| `IStoreAdoption`                | type     | `adopt(rows)` — the receiving half: a peer's rows, decided locally                    |
| `DecisionNotOrderedError`       | class    | `E_NOT_ORDERED`: the log refused; forwards `leaderId` and `site`                      |
| `NOT_ORDERED`                   | constant | The code an implementation uses when it cannot order                                  |
| `FileStoreBackend`              | class    | The shipped backend: one file per key in a directory                                  |
| `FileStoreBackendOptions`       | type     | `directory`, and the quiet window a burst is collected over                           |
| `StoreBackendError`             | class    | `code` (`E_STORE_UNREADABLE`, `E_STORE_UNENCODABLE`) and its subject                  |
| `StoreBackendErrorCode`         | type     | The two things a file backend can refuse                                              |
| `startExtensionHost`            | function | Diagnose the layout, build the context, load in order                                 |
| `PROCESS_LOCAL_STORE`           | constant | `W_SHARED_STORE_PROCESS_LOCAL`: a member's store cannot leave it                      |
| `ExtensionHost`                 | type     | The context, what started, the boot diagnosis, scope, warnings                        |
| `ExtensionHostError`            | class    | A boot the host's own policy refused: `E_SHARED_STORE_*`                              |
| `StorePolicy`                   | type     | `'warn'`, `'require-shared'`, `'require-decisions'` — the boot's gate                 |
| `StoreMembership`               | type     | `{ kind: 'cluster' \| 'federation', name }` — what the host belongs to                |

---

## The context

```typescript
import { createExtensionContext } from '@agentix-e/db-node/extension';

const context = createExtensionContext({ host: { name: 'my-engine-host', version: '1.4.0' } });
// context.providers  — the one ProviderRegistry
// context.extensions — the one ExtensionRegistry
// context.store      — the process-wide SharedStore
```

Omitting a registry is supported so a test can stand a host up in a few lines. A production host passes the
instances it already owns: the point of the context is that there is exactly one of each.

---

## Loading an extension

```typescript
import { loadExtension, ExtensionLoadError } from '@agentix-e/db-node/extension';

try {
  const { module, activation } = await loadExtension('/app/extensions/billing/index.js', context);
} catch (error) {
  if (error instanceof ExtensionLoadError) {
    // error.code is one of:
    //   E_EXTENSION_UNREADABLE          the entry could not be read
    //   E_EXTENSION_IMPORTS_CORE        it imports, or resolves, @agentix-e/db-node (error.reach)
    //   E_EXTENSION_GRAPH_TOO_LARGE     its own import graph is too large or too deep to check
    //   E_EXTENSION_CONTRACT_MISMATCH   its manifest declares a contract this host does not serve
    //   E_EXTENSION_NO_ACTIVATE         it exports no activate(context)
    //   E_EXTENSION_ACTIVATE_FAILED     activate threw; error.cause is the throw
  }
}
```

`scanModule(source)` is the reader, and it answers two questions from one pass. `specifiers` is what the
graph walk follows: the literals in import position — after `from`, after `import`, or as the first argument
of a call. `coreMentions` is every literal whose **whole value** is `@agentix-e/db-node` or a subpath of it,
wherever it appears.

The two lists are not two verdicts. **`coreMentions` is an observation, not a refusal.** A literal in import
position is refused before evaluation, because Node resolves it in a loader the guard cannot see. Everything
else — a renamed `require`, an aliased binding, `createRequire`, `require.resolve`, a name assembled from
parts — is refused **at the moment the module is resolved**, which is the only point where the question has an
answer:

| The extension does                                                           | How it is refused                                                       |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `import core from '@agentix-e/db-node/core'`                                 | `findCoreImport`, `via: 'specifier'`, before evaluation                 |
| `const core = load('@agentix-e/db-node/core')`                               | `guardReach`, `via: 'reach'`, when `load` resolves                      |
| `load(['@agentix-e', 'db-node'].join('/') + '/core')`                        | `guardReach`, `via: 'reach'` — no literal to scan                       |
| `load('../../@agentix-e/db-node/dist/core/index.js')`                        | `guardReach`, `via: 'reach'` — decided on the file, not on the request  |
| `return { reach: () => load('@agentix-e/db-node/core') }`, called after boot | `guardReach` — the guard is installed for the process, not for the load |
| `() => ({ peer: '@agentix-e/db-node' })` (a value)                           | admitted — a string that is never resolved is not a reach               |

The last row is the direction issue #4 measured: the name-only rule refused a compatibility report, a version
string and an error message along with the reach, which is a grep with a better message. The third row is the
other direction: four literals and a `join` are not any literal, so no scanner sees them, and the module was
admitted with a second registry the host never consults (`ownHas: true`, `hostHas: false`). The fourth and
fifth are what issue #5 measured — the same reach named by a path, and the same reach taken after the loader
had finished looking.

Two mechanisms because the reach has two halves. `findCoreImport` reads the graph — an extension whose entry
requires `./bridge.js`, where the bridge imports the core package, is refused and the message names the
bridge. `guardReach` patches Node's `Module._resolveFilename` and **leaves it installed**, because the
contract is about what an extension _can_ do and a closure it returned outlives the call that returned it.
Three questions decide each resolution, in this order:

1. **who is asking** — a module inside the package admits itself, so the host's own imports never pay for the
   guard; a module inside an extension's root is an extension, which is the only caller this refuses;
2. **what was resolved** — the file, not the request, so `'../../@agentix-e/db-node/dist/core/index.js'` is the
   reach that naming the package could not see;
3. **which package that file belongs to** — the nearest manifest's `name`, so a _second installation_ of the
   package (`app/node_modules/@agentix-e/db-node`, next to the host's own copy) is a reach too.

The root a caller is attributed to is the extension's own package — the nearest ancestor with a manifest, or
its own directory when it has none — resolved through `realpath`, because that is the path Node resolves from.

**Which half of the contract this covers.** The runtime guard covers every resolution of the core package
made from inside an extension's root: a `require`, an aliased binding, `createRequire`, `require.resolve`, a
name assembled from parts, a path, a second installation — and, on Node **22.15+**, an `import()` whose
specifier is computed at run time, because `module.registerHooks()` installs a synchronous, in-thread `resolve`
hook that fires for both `import()` and `require`.

| Node           | `require`, any spelling | computed `import()`                           |
| -------------- | ----------------------- | --------------------------------------------- |
| 20.x           | refused                 | **admitted** — `registerHooks` does not exist |
| 22.15+ / 23.5+ | refused                 | refused                                       |

`esmGuardInstalled()` answers which row a running process is in; the hook is feature-detected rather than
assumed, so Node 20 keeps the CommonJS half and the ESM half stays a documented gap there. The registration is
process-wide and cannot be removed — neither can the `_resolveFilename` patch, and neither needs to be: what
makes a permanent install safe is the caller check, and a released guard is one whose hook calls `nextResolve`
without asking.

Two earlier claims on this page were wrong, and issue #6 measured both. "The CJS half is enforced" implied an
extension written in CommonJS could not reach; a `.cjs` extension whose only reach is `await import(scope +
'/core')` was admitted, because an ESM resolution never passes through `Module._resolveFilename`. And "no
per-load ESM hook" named `module.register` (v20.6, asynchronous, process-wide) — the synchronous
`module.registerHooks` added in v22.15 is the one that sees every resolution, and it is what closed the case.
`S29`'s fixture list carries both flavours, so the answer is asserted rather than described.

The static walk still stops at two boundaries:

| Boundary                               | Why                                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| a bare specifier (`@acme/kit`)         | a dependency's imports are that dependency's business, and it cannot hand the extension a registry the extension does not import |
| a path outside the extension's package | the same rule, one level down: a `../` escape or a nested `node_modules` install is somebody else's module graph                 |

The runtime guard inherits the same boundary from the other side: a dependency the installer hoisted out of the
extension's tree resolves the package from its own files, which are outside every extension root, and is
admitted. That is the same case as a bundled extension — no predicate can tell an inlined copy from one the
extension wrote itself, because the module that reaches is not the extension.

What covers it is the layout diagnosis, and since issue #7 that control is a refusal rather than a report.
`@agentix-e/db-node` now publishes what it holds — `stack.singleton` — so a split installation of the package
the guard protects is refused at boot, which is the one layout that makes the hoisted reach produce a second
registry. Three things had to be true for that sentence to be worth writing, and each was measured as false
before:

| Requirement                                                 | Before                                                                    | Now                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| the package declares what it holds                          | contract only — `riskOf(undefined)` returned `[]`                         | `stack.singleton`, so a split copy is `at risk: process-unique identity` |
| the host's own copy is a subject                            | `process.cwd()` **was** the install root                                  | the host's own package root is a subject, and `cwd` is a second one      |
| the diagnosis can see copies after one extension has loaded | the probe asked from inside the extension, was refused, and said "absent" | the probe asks as nobody's module and passes the subject as `paths`      |

The diagnosis also runs **by default**: `startExtensionHost` resolves `@agentix-e/db-node` unless
`sharedPackages` says otherwise, because a host that loads extensions can hold two copies of it and
`copies: null` reads as "clean" to everyone who is not holding the type definition. An explicit `[]` turns it
off, `failOnAnySplit` stays the operator's escalation, and a host that declares `sharedPackages` itself keeps
its list.

The boundary itself is unchanged and is still admitted: a helper hoisted beside the extensions can resolve the
package from its own files, and no check on the caller can name it. What changed is that the deployment which
produces that reach — two installations of the package in one process — no longer boots green.

Exceeding the bound is a refusal (`E_EXTENSION_GRAPH_TOO_LARGE`), never a partial approval: "we checked what
we had time for" is not a guarantee. The walk runs **before** the module is evaluated, so a refused
extension never reaches its first side effect.

`findCoreImport(entry, readSource)` is what the loader runs on the **graph**, not on one file. An extension
whose entry requires `./bridge.js`, where the bridge reaches the core package, used to load successfully —
and build a second registry, which is the exact outcome the refusal exists to prevent. The walk follows
relative specifiers from the entry, up to 256 modules and 16 levels, and stops at two boundaries:

| Boundary                               | Why                                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| a bare specifier (`@acme/kit`)         | a dependency's imports are that dependency's business, and it cannot hand the extension a registry the extension does not import |
| a path outside the extension's package | the same rule, one level down: a `../` escape or a nested `node_modules` install is somebody else's module graph                 |

The root is the extension's own package — the nearest ancestor with a manifest — and not "whatever is outside
`node_modules`", because an installed extension lives inside it: bounding the walk that way read one file for
every real install and passed only for fixtures in a temporary directory.

Exceeding the bound is a refusal (`E_EXTENSION_GRAPH_TOO_LARGE`), never a partial approval: "we checked what
we had time for" is not a guarantee. The walk runs **before** the module is evaluated, so a refused
extension never reaches its first side effect.

`extensionRoot(entry, readSource)` is that boundary as a function, and it is exported for the second question
the load path asks it: the contract an extension implements is declared in the manifest at that root. Two
implementations of "where does this package end" would be two answers, and this repository has already paid
for one of those.

---

## The contract an extension declares

A host says what it offers when it builds the context:

```typescript
import { createExtensionContext } from '@agentix-e/db-node/extension';
import type { ContractId } from '@agentix-e/db-specs';

const context = createExtensionContext({
  host: { name: 'billing-gateway', version: '1.0.0' },
  contract: {
    contractId: 'db-node.host' as ContractId,
    contractVersion: '2.0.0',
    compatibilityLevel: 'backward',
  },
});
```

An extension says what it implements, in its own manifest:

```json
{
  "name": "@acme/billing",
  "version": "1.4.0",
  "stack": {
    "contract": {
      "contractId": "db-node.host",
      "contractVersion": "2.0.0",
      "compatibilityLevel": "exact",
      "scope": "process",
      "ownedBy": "@acme/billing"
    }
  }
}
```

`loadExtension` reads `stack` first and falls back to the legacy `novadb` alias
(`manifest.stack ?? manifest.novadb`) during the deprecation window; when both are present `stack`
is the one consulted and `scripts/check-gates.mjs` refuses any manifest where the two disagree.
The alias is removed in three steps: every published manifest declares `stack`, the gate rejects
any manifest that still carries `novadb`, and one minor release ships with the `stack`-only reader.
Refusal messages name the neutral field — a manifest with neither block is refused with
`declares no stack.contract (legacy novadb alias also absent)`, and a malformed block is reported
as `declares a stack.contract ...`.

It compares the declaration with the offer using
[`compatibilityOf`](../contract/README.md#compatibilityofoffered-declared), and refuses a mismatch with
`E_EXTENSION_CONTRACT_MISMATCH` **before** `importModule` — so a mismatched extension never registers a
provider, and there is nothing to un-register. Three things the check is deliberate about:

- **The host's level decides.** A `backward` host accepts a declaration at or below its own version; the
  extension's own level is a statement about itself, not an instruction to the host.
- **Declaring nothing is refused** (`FAIL_CLOSED.onMissingManifest: REJECTED`). A host mid-migration says
  `allowUndeclared: true` in its own offer, which is one sentence an operator can grep for — instead of a
  default that quietly treats an unreadable contract as a compatible one.
- **A host that states no contract checks nothing.** It has not said what it implements, so there is nothing
  for a declaration to disagree with; every existing host keeps working while the field is rolled out.

---

## The store two copies agree on

```typescript
import { sharedStore, SharedStore, SHARED_STORE_KEY } from '@agentix-e/db-node/extension';

const store = sharedStore();
store.set('billing:cursor', 42).markWriter('1.4.0');
store.get<number>('billing:cursor'); // 42
store.writers; // ['1.4.0']
```

Module-scope state is per-copy: `require` resolves to an absolute path and the module cache is keyed by that
path, so two copies are two module scopes. `SHARED_STORE_KEY` is created with `Symbol.for`, which registers
its key in a process-global registry — both copies compute the same symbol and therefore reach the same cell
on `globalThis`.

Three consequences worth stating:

- The store is **per process** by default, and `scope` says so: `sharedStore().scope === 'process'`. A store
  that survives a process boundary is the host's job, and `MirroredStore` below is how the host does it —
  it reports `scope: 'shared'`, so a caller can tell the two apart without knowing the class.
- The default key belongs to the **host**, not to the process: `createExtensionContext` derives it with
  `storeKeyFor(host)`, so two hosts in one process — a gateway serving two tenants — do not read each
  other's rows. Two copies of one host still share a cell, which is the point, and the version is not part
  of the key, so a hot upgrade keeps its rows. `sharedStore()` with no argument is still the one cell
  `SHARED_STORE_KEY` names; pass a key, or let the context derive one.
- `markWriter(version)` is for handovers: two live versions are normal, and the interesting question is which
  versions actually reached a row.
- `ExtensionRegistry` is the other half of the same surface: it keeps at most two live versions of a slot,
  one `active` and one `retiring`, and reports both. `inUse(slotId, version)` asks the host's reference
  guard, `rollback(slotId)` swaps the two leases back (so the withdrawn version drains like any other
  retiree), and `configuredVersion(slotId)` reports the version the host's configuration names for a slot.

---

## Upgrading a slot in one call

`ExtensionRegistry` is the lease primitive; `ExtensionUpgradeOrchestrator` is the sequence a host would
otherwise have to write by hand — register, load, wait for the old version's references to drain, retire,
and undo the handover if loading fails:

```typescript
import { ExtensionRegistry, ExtensionUpgradeError, ExtensionUpgradeOrchestrator } from '@agentix-e/db-node/extension';

declare function loadModule(slotId: string, version: string): Promise<void>;
declare function stillReferenced(slotId: string, version: string): boolean;

const registry = new ExtensionRegistry(
  { version: (slotId) => (slotId === 'billing' ? '1.0.0' : undefined) },
  { inUse: stillReferenced },
);
registry.register('billing', '1.0.0');

const orchestrator = new ExtensionUpgradeOrchestrator({
  registry,
  load: loadModule,
  retireTimeoutMs: 10_000,
  retirePollMs: 50,
});

const outcome = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
// `completed` means the old version was retired; `retiring` means it is still
// draining and can be finalized once the guard agrees.
if (outcome.phase === 'retiring') orchestrator.retire('billing');
// Swap the active lease back while the previous version is still retiring.
const reverted = orchestrator.rollback('billing');
void reverted;

try {
  await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
} catch (error) {
  // A loader that throws restores the previous active version and rethrows.
  if (error instanceof ExtensionUpgradeError) void error.slotId;
}
```

| Situation                              | What happens                                                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| The target version is already active   | `loaded: false`, `retired: false`, `reason: 'already-active'` — replaying the call is safe                                                           |
| First registration of a slot           | No old lease exists, so the result is `completed` with `loaded: true` and no `fromVersion`                                                           |
| Old references drain inside the window | The old version is retired before `upgrade` returns                                                                                                  |
| Old references outlive the window      | `phase: 'retiring'`, `pendingVersion` and `reason: 'E_EXTENSION_RETIRE_TIMEOUT'`; call `retire(slotId)` later                                        |
| `load` throws                          | `ExtensionUpgradeError` (`E_EXTENSION_LOAD_FAILED`), and `registry.rollback` restores the old version only if `load` did not change the lease itself |

The orchestrator owns no filesystem and no transport: `load` is the host's `loadExtension` (or anything
with the same shape), and `sleep` is injectable so a test does not wait out a retire window. On the
control surface the same upgrade is `POST /control/extensions/{slotId}/upgrade` (`C-47`) and
`POST /control/extensions/{slotId}/rollback` (`C-48`), wired through `extensionUpgradesPort`.
For the end-to-end host walkthrough — drain requirements, restart caveats and remaining limits —
see the [extension upgrade guide](../../../../docs/user-guide/extension-upgrade.md).

### Release lifecycle, manifest watching and same-slot protection

- **`loadExtension` returns `dispose()`.** The loader keeps the activation and the module's optional
  `deactivate(context, activation)` export; `dispose()` invokes it once (idempotent) and resolves for a
  module that exports none. A rejection propagates from `dispose()` after the activation is marked released.
- **`load` can return `{ dispose }`.** `ExtensionUpgradeOrchestrator` stores that callback for the loaded
  version and invokes it once the version retires or is evicted by a third version. For a version loaded
  outside `upgrade` (typically at boot) the host calls `registerDisposer(slotId, version, dispose)`.
  Release failures are reported as `dispose_failed` (`details.reason`) and never fail the handover;
  success emits `version_disposed`.
- **`entry` reaches the loader.** `upgrade(plan, { entry })` passes `{ entry }` as the third argument to
  `load(slotId, version, options)`; without one the argument is `undefined`.
- **Same-slot concurrency is refused.** A second `upgrade` for a slot whose previous upgrade is still in
  flight throws `ExtensionUpgradeError` with `code: 'E_EXTENSION_UPGRADE_IN_PROGRESS'`.
  `extensionUpgradesPort` translates it to `PortConflictError` (`409 E_CONFLICT`); other slots and a
  failed call do not hold the guard.
- **Re-registering a retiring version swaps the leases.** If a version that is currently `retiring` is
  registered again, `register` makes it `active` and moves the previous active version to `retiring`,
  instead of pushing the target through `revoked` and duplicating it.
- **`ExtensionReleaseWatcher` follows a shared manifest.** A JSON file
  `{ "slots": { "<slotId>": { "version": "<v>", "entry": "<path>" } } }` is read at `intervalMs`
  (default 500) until `stop()`. `parseExtensionReleaseManifest(text, path)` validates the shape and
  resolves relative entries beside the manifest; a bad or unreadable file rejects with
  `ExtensionReleaseManifestError` and emits `manifest_rejected` while every slot keeps serving. Each
  changed pass emits `manifest_applied` plus `slot_upgraded` / `slot_skipped` / `slot_failed`; unchanged
  text is a no-op until `refresh(true)` forces a retry. `start()` performs the first pass and installs
  the timer (unref'd), `refresh()` serializes concurrent passes, and `stop()` is idempotent. Multiple
  host processes watching the same file apply the same declared version to their own in-process copy;
  the file is the coordination point.

---

## Lifecycle contract, tracked resources and package downloads

The lifecycle hooks an extension may export are declared once in `@agentix-e/db-extension`
(`ExtensionLifecycleScope`, `ExtensionResourceRegistryPort`, `ExtensionLifecyclePhase`): a host that calls only
`activate`/`deactivate` remains correct, and a host that wants deterministic release drives the full sequence.

### Phases, hooks and scopes

`ExtensionLifecycleManager` owns one record per slot and drives these ordered phases:

| Phase    | Hooks in order                                    | Scope held                    | State after success |
| -------- | ------------------------------------------------- | ----------------------------- | ------------------- |
| `load`   | `beforeLoad` → `load` → `afterLoad`               | standby (shared with unload)  | `loaded`            |
| `start`  | `beforeStart` → `activate` → `afterStart`         | serving (shared with stop)    | `active`            |
| `stop`   | `beforeStop` → `deactivate` → `afterStop`         | serving scope is released     | `loaded`            |
| `unload` | `beforeUnload` → `unload` → `afterUnload`         | standby scope is released     | `installed`         |

`install(slotId, { version, packageName?, registry?, entry? })` downloads and unpacks a version into
`<rootDirectory>/<slotId>/<version>`; `uninstall(slotId, version)` removes a version that is neither loaded nor
active. `restart(slotId, version?)` re-runs the hooks of the current state with a fresh resource scope: an
active version is stopped and started again, a standby version is unloaded and loaded again. Every action runs
under a per-slot busy guard — a concurrent action on the same slot throws `ExtensionLifecycleError` with
`E_LIFECYCLE_IN_PROGRESS`.

Every hook receives `(context, scope)` (and the value the paired hook produced where there is one). `scope` names
the slot, the version, the phase and a `resources` registry bound to that phase's scope. A resource registered
through `scope.resources.register({ name, kind, release })` is released by the host when the scope ends, even on
an error path the module did not anticipate:

- load and unload share the **standby** scope: a pool registered in `load` survives `stop` and is released by
  `unload` (or by a failed `load` cleanup);
- start and stop share the **serving** scope: a timer registered in `start` is released by `stop` and by a
  `restart`;
- `ExtensionResourceTracker` keeps the scopes keyed by slot, version and phase, invokes releases in reverse
  registration order, collects every failure as `ExtensionResourceFailure` and closes a scope after release so a
  later hook gets a fresh one. Registering a duplicate name or using a closed scope throws
  `ExtensionResourceError`.

When a hook throws, the manager releases the affected scope, runs `deactivate` when activation had already
completed, emits `resource_release_failed` with the failures, emits the phase's `*_failed` event and rethrows the
original error (a hook refusal is `ExtensionLifecycleError` with `E_LIFECYCLE_HOOK_FAILED`, carrying `hook`,
`phase` and `cause`). The refusal of a load that completed before `afterLoad` also runs the module's `unload`
hook; an unload or deactivate failure during cleanup is swallowed so the original failure is the one reported.
`ExtensionLifecycleManager` also records an event trail (`events()`) with `install_started`/`installed`/
`install_failed`, the load/start/stop/unload and uninstall events, `resource_release_failed` and the rollout
events; `snapshot(slotId)` answers `{ slotId, state, version?, activeVersion?, standbyVersion?, installedVersions,
resources, busy }` and `list()` answers every slot.

### Downloading packages: `NpmExtensionDownloader`

`ExtensionDownloader` is the pluggable port: `download(ref, { rootDirectory })` returns `DownloadedExtension`
with `directory` and `entry`, and an optional `remove(directory)` lets `uninstall` use the downloader's own
removal. The default `NpmExtensionDownloader` is configured with `registries: NpmRegistryConfig[]` and an
optional `defaultRegistry` (by name or URL):

- `NpmRegistryConfig` carries `name?`, `url`, `scope?` and `auth?`; `NpmRegistryAuth` is `{ type: 'bearer',
  token }` or `{ type: 'basic', username, password }`. The registry is selected by an explicit `registry` on the
  request (name or URL), else by a package-name scope (`@scope`), else `defaultRegistry`.
- Credentials are sent to the packument request and to the tarball request only when the tarball is on the
  same origin as the registry; a tarball on another host never receives the registry token.
- The packument's `dist.integrity` (`sha512-` or `sha256-`, preferring sha512) is verified over the downloaded
  bytes before unpacking; missing or unsupported integrity is refused. The tarball is bounded by
  `maxTarballBytes` (default 64 MiB), gunzipped and parsed as tar including pax `path` records, long name/prefix
  fields and directory entries. Paths are normalised under `package/`: anything outside it, with `..`, a
  backslash or a NUL is refused. The extracted `package.json` must declare the requested name and version, and
  the entry (explicit `entry`, else `module`, else `main`) must resolve inside the package and exist.
- Failures are `ExtensionDownloadError` with one of `E_EXTENSION_REGISTRY_NOT_FOUND`,
  `E_EXTENSION_PACKAGE_NOT_FOUND`, `E_EXTENSION_VERSION_NOT_FOUND`, `E_EXTENSION_INTEGRITY_MISSING`,
  `E_EXTENSION_INTEGRITY_MISMATCH`, `E_EXTENSION_TARBALL_FETCH_FAILED`, `E_EXTENSION_TARBALL_TOO_LARGE`,
  `E_EXTENSION_TARBALL_INVALID`, `E_EXTENSION_TARBALL_UNSAFE`, `E_EXTENSION_MANIFEST_INVALID`,
  `E_EXTENSION_PACKAGE_MISMATCH`, `E_EXTENSION_ENTRY_MISSING`, `E_EXTENSION_ENTRY_OUTSIDE`,
  `E_EXTENSION_REGISTRY_FAILED` or `E_EXTENSION_PATH_UNSAFE`. Staging is done in a temporary directory inside
  `rootDirectory` and renamed into place only after every check passes; a failure removes the staging directory
  and leaves an existing installation untouched.

### Coordinating a rollout: `ExtensionRolloutCoordinator`

`rollingUpdate(slotId, { version, nodes, policy?, ...installFields })` loads the new version in standby on this
node, records this node's confirmation and promotes only when the policy is satisfied. `ExtensionRolloutPolicy`
is `'all'` (every listed node confirmed) or `'quorum'` (strict majority). The ledger is driven through
`IExtensionRolloutCoordinator` and `ExtensionRolloutCoordinator`:

- `open({ slotId, version, nodes, policy? })` starts a ledger in phase `collecting`;
- `report(slotId, version, nodeId, ok, reason?)` records a confirmation or refusal and yields `ready` when enough
  nodes confirmed or `failed` when enough refused;
- `promote(slotId, version)` is allowed only from `ready` and is idempotent; `fail` marks a ledger failed;
  `verdict` and `list` read the ledger. Refusals are `ExtensionRolloutError` with `E_ROLLOUT_INVALID_TARGET`,
  `E_ROLLOUT_DUPLICATE`, `E_ROLLOUT_UNKNOWN`, `E_ROLLOUT_NODE_UNKNOWN`, `E_ROLLOUT_CLOSED` or
  `E_ROLLOUT_NOT_READY`.

Promotion starts the new version first and then stops and unloads the previous active version; if retiring the
old version fails, the old version's remaining resources are released through `releaseAll` and the rollout is
marked failed with the reason. A node that joins a rollout already promoted installs and loads the version
locally and promotes its own copy without re-opening the ledger. `reportRollout(slotId, version, nodeId, ok,
reason?)` records another node's confirmation without driving the local lifecycle, so every host process can
confirm its own load while one process drives the promotion.

The control-plane adapter `extensionLifecyclePort({ manager })` exposes the whole manager through
`C-54` … `C-66` (see the [control reference](../control/README.md)); the SuperAdmin gate is the
only authorization for its mutating routes.

---

## A store that leaves the process

Two hosts, one row. `sharedStore()` cannot answer that — `Symbol.for` is a _process_-global registry, so it
agrees across copies of this package inside one process and across no process at all. `MirroredStore` is the
host's answer: a local cell, and a backend the host implements.

```typescript
import { MirroredStore, sharedStore } from '@agentix-e/db-node/extension';
import type { IStoreBackend } from '@agentix-e/db-node/extension';

const backend: IStoreBackend = {
  load: async () => ({ 'billing:cursor': 42 }),
  put: async () => undefined,
  remove: async () => undefined,
};

const store = new MirroredStore(sharedStore(), backend);
await store.hydrate(); // takes the shared rows; returns how many
store.set('billing:cursor', 43);
await store.flush(); // waits for every queued backend call
```

Four decisions are worth knowing before using it:

- **A synchronous setter cannot report a remote failure.** `set` writes locally and queues the backend call;
  a refusal lands in `store.failures` with its key and its error. `flush()` is how you wait and then decide.
- **Hydration does not overwrite a newer row this process wrote.** A row written before `hydrate` is a boot
  value this process is responsible for; if the backend's row is newer it wins, and otherwise the boot value
  is pushed _to_ the backend rather than being replaced by it.
- **A change that arrives from the backend is applied locally and not echoed.** `watch` gives you the value;
  the store writes it into the cell directly, so the queue cannot grow with the traffic it is carrying.
- **A row is applied because of its stamp, not because it arrived.** See the next section: without that, two
  datacenters that write one key each end up holding each other's value.

`IExtensionStore` is the port an extension sees, and it is the same shape as `ExtensionStorePort` in
`@agentix-e/db-extension` — the package an extension author installs instead of this one.

---

## Two writers, one key

A single leader and a shared log order writes for free. Two datacenters have neither, so a write on each side
is accepted by both and each then applies the other's value — the one outcome that never converges. Measured
on the build before stamps existed: `dc1="dc2" dc2="dc1"`, both `set` calls returned the store, and nothing
reported anything.

Every row now carries a stamp — `{ wall, logical, by }` — and a row is applied only when its stamp is greater
than the one held. That is a total order, so delivery order stops mattering, and the logical counter keeps
two writes in the same millisecond apart when the wall clock cannot.

```typescript
import { HLC, hlcRowClock } from '@agentix-e/db-federation';
import { MirroredStore, sharedStore } from '@agentix-e/db-node/extension';

const clock = new HLC('dc1'); // the clock the datacenter already stamps its log with
const store = new MirroredStore(sharedStore(), backend, { clock: hlcRowClock(clock), writer: 'dc1' });

store.set('row:9', 'dc1');
await store.flush();

store.conflicts; // writes that lost, with both values: [{ key, resolution, local, remote }]
store.conflictsDropped; // the ones older than the bound (64 by default)
```

Three consequences follow, and each is a case that is wrong without it:

- **The clock is told what it lost to.** The store calls `observe(stamp)` for every row it applies, so its next
  write is greater than anything it has seen. A store that skipped this would issue a lower stamp than the row
  it just accepted and lose its own write everywhere.
- **A delete is a write.** `delete` and `clear` store a _tombstone_ with a stamp of its own. A backend that
  merely dropped the row could not say when it was dropped, so a peer's older copy would come back on the next
  hydration. `prune(before)` is the other half: a tombstone can be removed once every writer is past it.
- **A conflict is reported, not silently resolved.** Losing a write is what last-writer-wins means, but the
  value that lost exists nowhere else. `conflicts` keeps the last 64 (`maxConflicts`), and `onConflict` is
  called for each one.

`set(key, undefined)` is a delete: `undefined` has no JSON form, so a backend would either drop the field or
refuse the row, and both read as a tombstone on the way back. Write `null` for an empty value.

### Replicating: send what the store believes

A replication transport has two things it can push, and they are not the same list:

| What you read                          | What it holds                                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| the shared location (`backend.load()`) | a record per write — including writes no store has decided about yet                    |
| `store.snapshot()`                     | one row per key: what this store would answer `get` with, and the stamp that decided it |

Pushing the location re-sends rows the receiver has already superseded. It refuses them, which is right, but
every divergence costs a tick and produces a conflict entry about a write that lost twice. Pushing the
snapshot sends the belief instead.

The other half of that is `adopt`: the receiver takes the rows and decides them, so a transport never writes
an envelope itself.

```typescript
const rows = store.snapshot();
// [{ key: 'row:9', value: 'dc1', stamp: { wall: 1000n, logical: 0, by: 'dc1' }, deleted: false }]

const applied = theirStore.adopt(rows); // 1 — the rows this store had not already superseded
await theirStore.flush(); // the adopted rows are now on their own backend too
```

Three properties make that safe to send:

- **A tombstone is a row.** `deleted: true` with a stamp of its own, so a peer that applies the snapshot
  removes the key rather than resurrecting an older value.
- **The stamp is the one the store accepted**, not the one it would issue now, so the peer's order agrees with
  the sender's — `compareRowStamps` answers the same question on both sides.
- **The rows are sorted by key**, so two stores that believe the same thing produce the same list. The order is
  not part of the claim; a diff nobody can read is the reason it is stable anyway.

And four properties make `adopt` safe to receive:

- **It is the same procedure `hydrate` uses.** Not a similar one — the same private step. A receiver with a
  second set of acceptance rules would eventually disagree with its own hydration, and the symptom would be a
  key that flips between two sites on every tick, which looks like a transport fault and is not.
- **The clock moves past what arrived.** An adopted stamp is observed, so this store's next write outranks a
  peer whose wall clock is ahead — a site with a slow clock is never made silently read-only.
- **The adopted row is written to this store's own backend**, because it arrived from outside the cluster.
  Without that write the other members never see it, and the next hydration would find only the older row.
- **A row with no stamp is adopted and not forwarded.** It is a value written before stamps existed; its sender
  has no order for it either, and inventing one would claim an order nobody performed.

Refusals are not failures and not an error channel: a refused row is one the peer was behind on, the receiver's
value stands, and if the row disagreed with a write this store made the displacement appears in `conflicts`
with the value that lost. `IStoreSnapshot` and `IStoreAdoption` are the two ports a transport requires — one
per direction, so a push-only sender never has to name the receiving side.

A write that reaches the backend late publishes itself, not the cell. The queue holds writes, and each one
carries the stamp and the value it was made with. If a peer's row supersedes the key before the flush, the row
that lands on the backend is the one this store wrote, under this store's stamp; the next hydration refuses it
and repairs with the winner, which is one conflict about a write that really was displaced. A queue that read
the cell when it ran would publish the peer's value under the older stamp — a row nobody wrote, whose order no
reader can undo.

The rows are the store's belief, not the location's contents: a write queued but not yet flushed is already
the belief, and a row this store refused is not. `MirroredStore` is the implementation that ships both ports.

---

## A decision is not a row

Everything above orders **values**. Two writes to one key, a total order over their stamps, one of them kept.
That is the right tool for a register and the wrong tool for a budget, and the difference is measurable: three
members of a cluster, one `MirroredStore` over one location, and a budget of 60 written as the read-modify-write
a budget is:

```javascript
const taken = Number(store.get('quota:taken') ?? 0); // each member reads 0
const granted = Math.max(0, Math.min(n, 60 - taken)); // each member computes 60
store.set('quota:taken', taken + granted); // each member writes 60
```

All three wrote the same row. The register picked one of three equal values, so the rows **converged**, the
ledger says 60, `conflicts` is empty on every member, and the deployment authorised **180**. Convergence is not
exclusion, and nothing in a last-writer-wins store can tell the two apart.

`get` is a **cell read**: it answers with the row this process last applied — from `hydrate`, from the feed, or
from a write of its own — and never asks the location what it holds now. That is correct for a read and wrong
as the input to a decision, which is why the answer is not "call `hydrate` more often":

| You want                                   | Call                               |
| ------------------------------------------ | ---------------------------------- |
| the value this process holds               | `store.get(key)`                   |
| the rows the shared location holds now     | `await store.hydrate()`            |
| one decision that the deployment agrees on | `await store.decide(key, compute)` |
| a value, written once, last writer wins    | `store.set(key, value)`            |

`decide` exists **only** when the store was constructed with a decision log. It reads through the log, computes
in this process, compares and sets — and retries the whole cycle when it loses, up to `decisionAttempts`
(8 by default).

```typescript
import { MirroredStore, sharedStore } from '@agentix-e/db-node/extension';
import type { IDecisionLog } from '@agentix-e/db-extension';

const store = new MirroredStore(sharedStore(), backend, { log });
const outcome = await store.decide<number>('quota:taken', (held) => (held ?? 0) + 4);
// { applied: true, value: 4, attempts: 1 } — `value` is what the log ordered, not what this process held
```

Four properties, and each one is a place a distributed read-modify-write usually goes wrong:

- **The comparison is atomic and it is the log's.** Not "serialised by the store's queue" and not "eventually
  consistent": two callers that overlap may not both see the same `expect` and both apply. A log that cannot
  order — a follower, a site with no route — throws with `code: 'E_NOT_ORDERED'`, which this store rethrows as
  `DecisionNotOrderedError` carrying the key, the cause, and **the two fields a caller retries on**:
  `leaderId` (the member that orders, from `@agentix-e/db-cluster`) and `site` (the datacenter that owns the
  key, from `@agentix-e/db-federation`). Both are `null` when the refusal named neither, so a retry loop reads
  a field instead of unwrapping a `cause` of the same name from another package. It never invents a local
  order, because a local order is the defect above spelled with more confidence.
- **`compute` is a function of its argument.** It runs in this process, it is called again after a lost
  comparison with the winning value, and it must not read `get`: a decision computed from the cell while it is
  compared against the log would agree with the log only until the first member wrote.
- **Losing is an outcome, not an exception.** `{ applied: false }` means the attempt budget ran out under
  contention; `value` is the value that won and `attempts` is how many comparisons it took. A caller that would
  rather refuse than queue sets `decisionAttempts: 1` — first writer wins, everyone else is told so.
- **A decision is not written back as a row.** The log is the source of truth for a decided key, and mirroring
  the value into the cell would make two members' cells agree by accident and disagree for real. Read a decided
  key through `decide` (or the log), and observe it wherever the deployment exports the log.

`IDecisionLog` is two methods — `read` and `compareAndSet` — and `expect` is a value rather than a predicate on
purpose, because a predicate cannot cross a wire. A cluster implements it over its consensus group; a single
host that takes no decisions passes nothing and loses nothing it had.

The boot path can require the capability. `storePolicy: 'require-decisions'` refuses a host whose store has no
`decide` with `E_SHARED_STORE_NOT_ORDERED`, before the first `activate` — because the budget is read there, and
a refusal after the first extension ran would be a refusal of something the host had already registered.
`'require-shared'` remains the weaker answer: it refuses a process-scoped store, which fixes the row and not
the decision.

---

## The backend we ship

`IStoreBackend` is an interface, and an interface with no implementation is not something a host can adopt.
`FileStoreBackend` is the one this package ships, for the case that needs no server: several processes on one
machine, sharing a directory.

```typescript
import { FileStoreBackend, MirroredStore, sharedStore } from '@agentix-e/db-node/extension';

const store = new MirroredStore(sharedStore(), await FileStoreBackend.open({ directory: '/var/lib/acme/shared' }));
const taken = await store.hydrate(); // rows another process left behind
store.set('billing:cursor', 43);
await store.flush();
```

**The layout is the contract**, because a second process reads it:

| Path                        | What it holds                                                    |
| --------------------------- | ---------------------------------------------------------------- |
| `<dir>/<sha256(key)>.json`  | `{"v":1,"k":<key>,"value":<json>}` — one row, written atomically |
| `<dir>/.tmp-<pid>-<id>-<n>` | a write in progress; never read, never counted as a row          |

Behind a `MirroredStore` that `value` is the row's envelope —
`{"$novadb.row":1,"wall":"…","logical":…,"by":"…","value":…}` — or the same with `"deleted":true`. A bare
`value` is a row written before stamps existed, and it is still read; it simply loses to any stamped row.

Two consequences follow from the naming, and both are decisions rather than accidents:

- **One file per key.** A single file holding every row forces a read-modify-write, and two processes that
  read before either renames will each write back a view that is missing the other's key. With one file per
  key, different keys never touch the same bytes; the same key is last-writer-wins, which is the strongest
  claim a store without a log can make.
- **The name is a digest, not the key.** Keys are arbitrary strings and file names are not: `../../escape`, a
  400-character key and a key containing a newline all store safely, and path traversal is impossible by
  construction rather than by escaping.

**A damaged record is refused, never guessed at.** `load` rejects with `StoreBackendError` and code
`E_STORE_UNREADABLE` naming the file; it does not answer `{}`, because a store that reads a damaged
directory as empty is a store that empties itself on the next write. The same refusal covers a record with an
unknown `v`, a record whose `k` is not a string, a record with no `value`, and two files that claim one key.
A value that JSON cannot carry is refused with `E_STORE_UNENCODABLE` naming the key — through `MirroredStore`
that lands in `store.failures` rather than throwing out of a synchronous setter.

**The feed is a diff against a baseline.** `watch(onChange, baseline)` compares the directory with the rows
the caller last read and reports only what differs. Pass the rows `load()` returned: a backend that reads the
directory again to seed itself would put every write that landed since that read into its baseline, where it
is never a change. `MirroredStore.hydrate()` passes them for you. A feed that cannot read the directory stops
and records why in `lastError` rather than continuing with a partial view.

What it does not do, stated so nobody assumes it: it does not coordinate machines (use a cluster or
federation backend), it does not resolve concurrent writes to one key (last writer wins), and it does not
`fsync` the directory entry after a rename — Node exposes no portable way to, so a crash can lose the last
rename even though the bytes it names are already on disk.

---

## Starting a host

Three things a host does — diagnose the install layout, build the one context, load the extensions — in the
order that makes a refusal cheap. The diagnosis runs **before** any extension is evaluated, because
`activate` is where a second pool gets opened.

```typescript
import { startExtensionHost } from '@agentix-e/db-node/extension';

const host = await startExtensionHost({
  host: { name: '@acme/db-host', version: '2.0.0' },
  extensions: [{ name: 'billing', entry: '/srv/db/ext/billing/index.mjs' }],
  sharedPackages: ['@agentix-e/db-node'],
  declarations: { '@agentix-e/db-node': { singleton: true, moduleScopeState: ['sharedStore'] } },
  memberOf: { kind: 'cluster', name: 'orders' },
});

host.copies?.ok; // false would have thrown before the first extension ran
host.started[0]?.name; // 'billing'
host.context; // the one context every extension was handed
host.storeScope; // 'process' — what the rows the extensions see are shared across
host.warnings; // ['W_SHARED_STORE_PROCESS_LOCAL: ...']
```

The subjects it resolves from are the host's **install root**, the host's **working directory**, and each
extension's own directory. Two directories name the host because they answer different questions: the
install root is where the host's own copy of a shared package lives — the directory the reach guard already
uses to decide who may name the package — and the working directory is where an operator would run `npm ls`,
which is the same directory under `npm start` in the app directory and a different one under a systemd unit,
a container entrypoint, or `node /opt/host/main.js`. Without the install root, a host started from anywhere
else reported `ok: true` for a layout with two real copies. The extension sees the copy the installer
nested for it, and the split is the difference. Pass `subjects` to resolve somewhere else, and
`failOnAnySplit` to treat a split of a package that declares nothing as fatal too.

Declarations are read from the **installed copies**, not supplied by the caller: `readCopyDeclarations`
reads each package's `stack` block first (falling back to the legacy `novadb` alias across its copies),
because the risk of a split is the union of what its copies declare. `declarations` therefore **overrides** rather than replaces — an entry for one package
leaves every other package's reading intact, and it is how a host states something the manifest cannot (a
tarball whose declaration block was stripped). A copy whose manifest cannot be read is refused rather than
counted as declaring nothing: unknown is not a reassurance. That copy is now **evidence in its own right**
rather than an absence: the probe separates "no package here" from "a package here that will not answer for
its manifest", so a truncated `package.json` left by an interrupted install refuses the boot with
`E_SHARED_DEP_MULTIPLE_COPIES` and names the file, instead of reporting one observed copy. The diagnosis
reports those copies under `unknown` — a count that could not be taken, as opposed to `duplicates`, a count
that is too high.

`contract` is the offer, and it is one object rather than two options because the two consumers have to
agree: the loader judges each manifest against it, and the registry is **bound to it before the first
extension is evaluated**, so the rows an `activate` registers carry the host's `contractVersion` and
`contractEpoch` instead of `0.0.0`/0. A host that stated one offer to the loader and another epoch to the
registry would admit an extension and then refuse the set it registered. Omitting it keeps the behaviour of
every host that has not declared one: nothing is checked, and the context carries no `contract`.

```typescript
await startExtensionHost({
  host: { name: '@acme/db-host', version: '2.0.0' },
  extensions: [{ name: 'billing', entry: '/srv/db/ext/billing/index.mjs' }],
  contract: {
    contractId: 'db-node.host',
    contractVersion: '2.0.0',
    compatibilityLevel: 'exact',
    contractEpoch: 7,
    priorityCeiling: 100,
  },
});
// An extension whose manifest declares another id — or nothing at all, unless
// `allowUndeclared` — is refused with `E_EXTENSION_CONTRACT_MISMATCH` before its
// module is evaluated. A registry that already serves a different contract refuses
// the boot instead of deciding on two.
```

`memberOf` is what makes `storeScope` worth printing. Nothing here knows about Raft or datacenters — it is
two strings in the host's own vocabulary — but a budget of 60 kept in a process-scoped store is 60 **per
member**, so a member that hands one out gets `W_SHARED_STORE_PROCESS_LOCAL` instead of a green diagnosis.
Pass a `MirroredStore` and the warning disappears, because the store now crosses the boundary it was asked
to.

A warning is all a framework can do on its own, and it arrives after three processes have each granted 60. A
deployment that will not accept that can say so, and the boot is refused instead of described:

```typescript
await startExtensionHost({
  host: { name: 'node-1', version: '1.0.0' },
  extensions: [{ name: 'budget', entry: '/srv/db/ext/budget/index.js' }],
  memberOf: { kind: 'cluster', name: 'orders' },
  storePolicy: 'require-shared', // default: 'warn'
});
// E_SHARED_STORE_PROCESS_LOCAL: node-1 is a member of cluster 'orders' and requires a
// shared store, but the one it was handed is process-scoped — every member would
// authorise its own budget; pass a MirroredStore, or boot with storePolicy 'warn' …
```

The refusal is an `ExtensionHostError`, not an `ExtensionLoadError`: no extension is at fault, and the file an
operator has to open is the host's. It happens before the first `activate` — the budget is read and registered
there — and it needs a membership: a single node on a process store has nothing to multiply, so the policy
does not apply to it.

`require-shared` is the weaker of the two gates, and it is worth being precise about what it does not buy: a
member that passes it has rows that agree and decisions that do not. The stronger gate asks for the capability
rather than the scope —

```typescript
storePolicy: 'require-decisions',
// E_SHARED_STORE_NOT_ORDERED: node-1 requires ordered decisions (storePolicy
// 'require-decisions') and the store it was handed cannot take one …
```

— and it holds for any store, cluster or not: what it reads is whether `store.decide` exists, which is exactly
"this store was constructed with an `IDecisionLog`".

---

## What an extension should do instead

| Instead of                                                  | Do                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------- |
| `new ProviderRegistry()` from an import of the core package | `context.providers.registerUnique(...)`                 |
| A module-scope `Map` for shared rows                        | `context.store.set(...)`                                |
| `instanceof` on a framework error                           | `isProviderError(error)` from `@agentix-e/db-node/core` |
| Constructing a logger with its own root                     | Take the host's logger through the context              |

An extension author writes `activate` against `@agentix-e/db-extension`, which publishes the context's
shapes and nothing else — no runtime code, no workspace dependency, no engine vocabulary. That package is
why the refusal above is reasonable: the things an extension legitimately needs are available without the
import it may not make.

A duplicate registration is not silent any more: `registerUnique` throws `E_PROVIDER_DUPLICATE` naming the
token, the holder and the newcomer, and `getSummary()` marks every row that `get()` cannot reach as
`shadowed`.
