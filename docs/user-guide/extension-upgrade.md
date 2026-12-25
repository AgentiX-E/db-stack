# Extension upgrade guide

This guide is for the host maintainer who ships extension packages and wants to replace a live
version without restarting the host process. It walks through the two-version lease, the
one-call upgrade orchestrator and the HTTP control endpoints, and states the operational
requirements and limits plainly.

## What is involved

| Piece                                    | Package                        | Role                                                                                                            |
| ---------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `ExtensionModule` / `ExtensionStorePort` | `@agentix-e/db-extension`      | The contract an extension is written against (types only), including optional `deactivate(context, activation)` |
| `ExtensionRegistry`                      | `@agentix-e/db-node/extension` | Two live versions per slot: one `active`, one `retiring`                                                        |
| `loadExtension`                          | `@agentix-e/db-node/extension` | Scans, refuses, activates and returns `dispose()` for the activation                                            |
| `ExtensionUpgradeOrchestrator`           | `@agentix-e/db-node/extension` | `register → load → wait for drain → retire → dispose`, and undo on failure                                      |
| `ExtensionReleaseWatcher`                | `@agentix-e/db-node/extension` | Polls a shared JSON release manifest and applies changed slots                                                  |
| `ExtensionResourceTracker`               | `@agentix-e/db-node/extension` | Per-slot/version/phase resource scopes and reverse-order release                                                |
| `NpmExtensionDownloader`                 | `@agentix-e/db-node/extension` | Default multi-registry npm downloader with auth, integrity and safe extraction                                 |
| `ExtensionRolloutCoordinator`            | `@agentix-e/db-node/extension` | Rollout confirmation ledger with `all` / `quorum` policies                                                      |
| `ExtensionLifecycleManager`              | `@agentix-e/db-node/extension` | Install, load, start, stop, unload, restart, uninstall and rolling updates                                     |
| `extensionUpgradesPort`                  | `@agentix-e/db-node/control`   | Adapts the orchestrator to `C-47` / `C-48`                                                                      |
| `extensionLifecyclePort`                 | `@agentix-e/db-node/control`   | Adapts the lifecycle manager to `C-54` … `C-66`                                                                |

The registry owns no filesystem and no transport. The host supplies the configured version
(`IExtensionConfigSource`), the live-reference check (`IReferenceGuard`) and the loader
callback. Everything below builds on those three host-owned functions.

## In-process upgrade in one call

```typescript
import {
  ExtensionRegistry,
  ExtensionUpgradeError,
  ExtensionUpgradeOrchestrator,
  loadExtension,
} from "@agentix-e/db-node/extension";
import type { ExtensionContext } from "@agentix-e/db-node/extension";

declare const context: ExtensionContext;
declare const configured: (slotId: string) => string | undefined;
declare const referenced: (slotId: string, version: string) => boolean;

const registry = new ExtensionRegistry(
  { version: configured },
  { inUse: referenced },
);
registry.register("billing", "1.0.0");

const orchestrator = new ExtensionUpgradeOrchestrator({
  registry,
  load: async (slotId, version, options) => {
    const entry =
      options?.entry ?? `/srv/extensions/${slotId}/${version}/index.js`;
    const loaded = await loadExtension(entry, context);
    // The orchestrator calls this once the version retires or is evicted.
    return { dispose: () => loaded.dispose() };
  },
  retireTimeoutMs: 10_000,
  retirePollMs: 100,
});
// For a version loaded outside `upgrade` at boot, register its release callback too:
orchestrator.registerDisposer("billing", "1.0.0", () =>
  bootExtension.dispose(),
);

try {
  const outcome = await orchestrator.upgrade(
    { slotId: "billing", version: "2.0.0" },
    { entry: "/srv/extensions/billing/2.0.0/index.js" },
  );
  // `completed`: the new version is active and the old lease was retired and disposed.
  // `retiring`: the new version is active and the old one still has references.
  if (outcome.phase === "retiring") {
    orchestrator.retire("billing"); // finalize once the guard reports not in use
  }
} catch (error) {
  if (error instanceof ExtensionUpgradeError) {
    // E_EXTENSION_LOAD_FAILED: the loader threw and the previous active lease
    // was restored. The slot keeps serving the old version.
    // E_EXTENSION_UPGRADE_IN_PROGRESS: another upgrade for this slot is in flight.
  }
}
```

What the call does, in order:

1. `registry.register(slotId, version)` promotes the target version to `active` and moves the
   previous one to `retiring` (or creates the first lease for the slot).
2. `load(slotId, version, options)` loads and activates the new module; `options.entry` carries the
   optional entry path you passed. It may return `{ dispose }` for the resources the activation
   opened. If it throws, the orchestrator calls `registry.rollback(slotId)` and throws
   `ExtensionUpgradeError` with `code: 'E_EXTENSION_LOAD_FAILED'`.
3. The orchestrator polls `registry.retire(slotId)` until the retiring version's references
   drain or `retireTimeoutMs` expires. On timeout the call returns
   `{ phase: 'retiring', pendingVersion, reason: 'E_EXTENSION_RETIRE_TIMEOUT' }` and you call
   `orchestrator.retire(slotId)` later.
4. Once the old version retires (inside the window, or through `retire()` / eviction by a third
   version), its cleanup callback runs once: the `loadExtension` `deactivate(context, activation)`
   hook runs, success emits `version_disposed`, and a release failure emits `dispose_failed` with the
   reason without rolling the handover back.

A second `upgrade` for a slot whose previous call is still loading, draining or rolling back throws
`ExtensionUpgradeError` with `code: 'E_EXTENSION_UPGRADE_IN_PROGRESS'`; `extensionUpgradesPort`
answers that as `PortConflictError` (`409 E_CONFLICT`). Different slots may upgrade concurrently.

The call is safe to replay: upgrading to the version that is already active returns
`loaded: false, reason: 'already-active'` without touching the lease. Registering the version that
is currently `retiring` again swaps the two leases (it becomes `active`, the previous active becomes
`retiring`) instead of creating a duplicate state.

## Lifecycle phases and tracked resources

`ExtensionLifecycleManager` is the host-side contract that turns the extension's optional hooks into a
deterministic sequence and keeps the resources a version holds under host control:

```typescript
import {
  ExtensionLifecycleManager,
  NpmExtensionDownloader,
} from "@agentix-e/db-node/extension";
import { createExtensionContext } from "@agentix-e/db-node/extension";

const manager = new ExtensionLifecycleManager({
  nodeId: "node-1",
  context: createExtensionContext({ host: { name: "my-host", version: "1.4.0" } }),
  rootDirectory: "/var/lib/my-host/extensions",
  downloader: new NpmExtensionDownloader({
    registries: [
      { name: "primary", url: "https://registry.example", auth: { type: "bearer", token } },
      {
        name: "company",
        url: "https://npm.corp.example",
        scope: "@corp",
        auth: { type: "basic", username: "ci", password },
      },
    ],
    defaultRegistry: "primary",
  }),
});

await manager.install("billing", { version: "2.0.0" });
await manager.load("billing", "2.0.0"); // beforeLoad → load → afterLoad (standby scope)
await manager.start("billing", "2.0.0"); // beforeStart → activate → afterStart (serving scope)
await manager.stop("billing", "2.0.0"); // beforeStop → deactivate → afterStop, serving scope released
await manager.unload("billing", "2.0.0"); // beforeUnload → unload → afterUnload, standby scope released
await manager.restart("billing"); // re-runs the hooks of the state the slot is in
await manager.uninstall("billing", "1.0.0"); // only when neither loaded nor active
```

The contract the extension author sees lives in `@agentix-e/db-extension`:

- **Phases and hooks.** `beforeLoad`/`load`/`afterLoad` prepare a version in standby; `beforeStart`/`activate`/
  `afterStart` serve it; `beforeStop`/`deactivate`/`afterStop` stop serving it; `beforeUnload`/`unload`/
  `afterUnload` release the standby state. Every hook is optional except `activate`, and a host that calls only
  `activate`/`deactivate` still works.
- **Resource scopes.** Every hook receives an `ExtensionLifecycleScope` carrying a `resources` registry bound to
  that phase's scope: `load` and `unload` share the standby scope, `start` and `stop` share the serving scope.
  Calling `scope.resources.register({ name, kind, release })` makes the host release the resource (in reverse
  registration order) when the scope ends, including on failed hooks and restarts. A failed release is reported
  as `resource_release_failed` and never hides the original error; a duplicate name or a closed scope is refused
  by `ExtensionResourceTracker` with `ExtensionResourceError`.
- **Failure cleanup.** A hook failure releases the phase scope, runs `deactivate` when activation had already
  completed, emits the phase's failure event and rethrows the hook refusal (`ExtensionLifecycleError` with
  `E_LIFECYCLE_HOOK_FAILED`, carrying `hook`, `phase` and `cause`). A load that completed before `afterLoad`
  also runs the module's `unload` hook; cleanup failures during that path are reported and swallowed so the
  original failure surfaces.
- **Observation.** `snapshot(slotId)` answers the slot's state (`absent`, `installed`, `loaded`, `active`),
  versions, installed versions, tracked resources and whether an action is busy; `events()` returns the event
  trail and `resources()` the tracked resources per slot/version.

### Downloading from multiple npm registries

`ExtensionDownloader` is the injection point; `NpmExtensionDownloader` is the default implementation:

- `registries` lists `NpmRegistryConfig` entries (`name?`, `url`, `scope?`, `auth?`); `defaultRegistry` selects
  the fallback by name or URL. Selection order is explicit `registry` on the request, then package scope, then
  the default.
- `NpmRegistryAuth` is `{ type: "bearer", token }` or `{ type: "basic", username, password }`. Credentials are
  attached to the packument and the tarball only when the tarball is on the same origin as the registry; a
  redirect to another host never receives them.
- The tarball's `dist.integrity` (`sha512` preferred, `sha256` accepted) is verified before extraction; missing
  or unsupported integrity is refused. The tarball size is bounded (64 MiB by default), extraction only admits
  paths under `package/`, and `package.json` must match the requested name and version with an entry that
  resolves inside the package.
- A custom downloader implements `ExtensionDownloader` (`download(ref, { rootDirectory })` and optional
  `remove(directory)`) so a host can use its own artifact store or signing scheme without changing the manager.
- Refusals are named by `ExtensionDownloadError` (`E_EXTENSION_PACKAGE_NOT_FOUND`,
  `E_EXTENSION_VERSION_NOT_FOUND`, `E_EXTENSION_INTEGRITY_MISMATCH`, `E_EXTENSION_TARBALL_UNSAFE`, …); the
  staging directory is removed on any failure and an existing installation is left untouched.

## Rolling a version out across nodes

`rollingUpdate(slotId, { version, nodes, policy?, ... })` loads the new version in standby on this node, records
this node's confirmation and promotes only when the policy (`all`, the default, or `quorum`) is met. While the
ledger is `collecting`, other nodes confirm with `reportRollout(slotId, version, nodeId, ok, reason?)` (or
their own `rollingUpdate` call loads locally and confirms). The ledger lives in `ExtensionRolloutCoordinator`
(`IExtensionRolloutCoordinator` is the port a host can back with a shared transport):

- `promote` starts the new version before stopping and unloading the old one; a promotion failure marks the
  ledger failed with the reason and releases what the old version still held.
- A node that enters a rollout already promoted installs and loads the version locally and promotes its own
  copy without re-opening the ledger.
- `ExtensionRolloutError` names invalid targets, duplicate ledgers, unknown ledgers or nodes, closed ledgers and
  promotion before `ready`.

### Process-level verification

`e2e/tests/extension-lifecycle-real-process.test.ts` (`pnpm --filter @agentix-e/db-e2e run test:extension-lifecycle`)
drives `C-54` … `C-66` over HTTPS against three `extension-lifecycle-node.mjs` processes. Each process owns its own
root directory and manager, the nodes share a file-backed rollout ledger (`e2e/harness/rollout-ledger.mjs`, a
same-contract `IExtensionRolloutCoordinator`), and a local HTTP npm registry serves real gzipped tarballs:

| Case  | What the processes prove                                                                                                                                                                                                                                                                                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| EXT.1 | Every write route requires a SuperAdmin principal taken from the client certificate's subject (CN). A peer node's certificate answers `403 E_SUPERADMIN_REQUIRED`; a caller with no certificate, or one signed by another CA, never completes the handshake. Reads accept any trusted node certificate.    |
| EXT.2 | `install` sends the configured bearer token on the packument and the same-origin tarball, verifies `sha512` integrity, unpacks under the slot directory and refuses an unknown registry with `400`; a registry `401` stays `500` and the answer does not echo the token; a repeated install does not download a second time. |
| EXT.3 | Install, load, start, restart (active and standby), stop, unload and uninstall run the full hook order and release exactly the standby and serving resources each version registered; state conflicts answer `409`, unknown versions `400`.                                                                    |
| EXT.4 | Unknown slots answer `404` and malformed bodies `400`.                                                                                                                                                                                                                                                      |
| EXT.5 | A three-node `policy: 'all'` rolling update opens one shared ledger across the processes, promotes only after every process confirmed, switches the previous version out inside the promoting call, and each later node re-entering `rolling-update` installs, loads and promotes its own copy.                  |
| EXT.6 | A `policy: 'quorum'` rollout advances on a majority, including confirmations reported through `C-66`; an unknown node or malformed report is `400`, an unknown slot `404`, and a report or promotion on an already promoted rollout is `409`.                                                                  |
| EXT.7 | A version whose `load` fails stops the rollout at the failure threshold, releases its standby scope and leaves the previous version serving; a version whose `activate` fails marks the rollout failed, releases its serving scope and stays in standby.                                                          |

A deployment whose nodes live on different hosts backs `IExtensionRolloutCoordinator` with its own shared transport;
the suite's ledger establishes the protocol, not a transport choice.

`e2e/tests/extension-lifecycle-harness.test.ts` (`test:extension-lifecycle-harness`) keeps the harness itself measured:
a spawned probe imports the fixture module and the rollout ledger untransformed, builds every release and drives every
ledger method and refusal, while matched spawns cover a node without a config, a listener that cannot start and a clean
exit on `SIGTERM`/`SIGINT`.

## Following a shared release manifest

When deployment writes a manifest beside the extension packages, `ExtensionReleaseWatcher` removes
the host's polling loop:

```json
{
  "slots": {
    "billing": {
      "version": "2.0.0",
      "entry": "/srv/extensions/billing/2.0.0/index.js"
    }
  }
}
```

```typescript
import { ExtensionReleaseWatcher } from "@agentix-e/db-node/extension";

const watcher = new ExtensionReleaseWatcher({
  manifest: "/srv/extensions/releases.json",
  registry,
  orchestrator,
  intervalMs: 500,
  onChange: (event) => log.info({ event }, "extension release"),
});

await watcher.start(); // first pass now; then polls until stop()
// watcher.refresh(true) forces a pass for unchanged manifest text
// watcher.stop() ends polling; rows already applied stay applied
```

`parseExtensionReleaseManifest(text, path)` validates the JSON object (`slots` must be an object;
every slot needs non-empty string `version` and `entry`) and resolves relative entries beside the
manifest. An unreadable file rejects with `ExtensionReleaseManifestError`
(`E_EXTENSION_MANIFEST_UNREADABLE`); invalid JSON or shape rejects with
`E_EXTENSION_MANIFEST_INVALID`. Either emits `manifest_rejected` and leaves every slot serving its
current version. Each changed pass emits `manifest_applied` and one `slot_upgraded`,
`slot_skipped` (`already-active`) or `slot_failed` per slot. Unchanged text is a no-op until you
call `refresh(true)`, so a failed slot is not retried on every poll and a manual rollback is not
immediately undone by the same declaration. Concurrent `refresh()` calls run in arrival order. The
manifest file is shared by every host process watching it: each process applies the same declared
version to its own in-process copy, which is the cross-process coordination; it does not itself
distribute packages or code.

## HTTP control endpoints

Mount the control server with an `extensions` port and the adapter that wraps the registry and
orchestrator:

```typescript
import {
  extensionUpgradesPort,
  rollingUpgradesPort,
} from "@agentix-e/db-node/control";

declare const registry: import("@agentix-e/db-node/extension").ExtensionRegistry;
declare const orchestrator: import("@agentix-e/db-node/extension").ExtensionUpgradeOrchestrator;

const extensions = extensionUpgradesPort({ registry, orchestrator });
void extensions;
```

| Endpoint                                              | Capability            | Body                                               | Answers                                                                                                                                                    |
| ----------------------------------------------------- | --------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /control/extensions/{slotId}/upgrade` (`C-47`)  | `extensions.upgrade`  | `{ "version": "2.0.0", "retireTimeoutMs": 10000 }` | `ExtensionUpgradeOutcome`; `404` for an unknown slot, `409 E_CONFLICT` when the slot cannot move now (including an upgrade of that slot already in flight) |
| `POST /control/extensions/{slotId}/rollback` (`C-48`) | `extensions.rollback` | none                                               | `ExtensionRollbackOutcome` with the restored `toVersion`                                                                                                   |

A failed load is an exception, reported as `500` with the problem document; the slot still
exists and the previous version remains active. An unknown slot is `404` rather than a newly
created lease, so a typo cannot create state.

### Lifecycle endpoints (SuperAdmin)

`extensionLifecyclePort({ manager })` mounts the whole lifecycle manager behind nine `superadmin`
routes and four read routes:

| Endpoint                                                              | Scope      | Body / answer                                                                                                         |
| --------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /control/extension-slots` (`C-54`)                               | read       | every slot snapshot on this node                                                                                      |
| `GET /control/extensions/{slotId}` (`C-55`)                           | read       | one slot snapshot, including tracked resources; `404` for an unknown slot                                             |
| `POST /control/extensions/{slotId}/install` (`C-56`)                  | superadmin | `{ version, packageName?, registry?, entry? }`; downloads and unpacks into the slot directory                         |
| `POST /control/extensions/{slotId}/load` (`C-57`)                     | superadmin | `{ version }`; runs the standby load hooks                                                                            |
| `POST /control/extensions/{slotId}/start` (`C-58`)                    | superadmin | `{ version }`; starts it, loading first when not in standby                                                           |
| `POST /control/extensions/{slotId}/stop` (`C-59`)                     | superadmin | `{ version }`; stops it and releases the serving scope                                                                 |
| `POST /control/extensions/{slotId}/unload` (`C-60`)                   | superadmin | `{ version }`; unloads it and releases the standby scope                                                              |
| `POST /control/extensions/{slotId}/restart` (`C-61`)                  | superadmin | `{ version? }`; re-runs the hooks of the current state with a fresh scope                                             |
| `POST /control/extensions/{slotId}/uninstall` (`C-62`)                | superadmin | `{ version }`; removes a version that is neither loaded nor active                                                    |
| `POST /control/extensions/{slotId}/rolling-update` (`C-63`)           | superadmin | `{ version, nodes, policy?, packageName?, registry?, entry? }`; answers `{ slotId, version, verdict, promoted, snapshot }` |
| `GET /control/extensions/{slotId}/rollouts` (`C-64`)                  | read       | the ledger entries for one slot                                                                                       |
| `GET /control/extensions/{slotId}/rollouts/{version}` (`C-65`)        | read       | one rollout verdict; `404` when no ledger exists                                                                      |
| `POST /control/extensions/{slotId}/rollouts/{version}/report` (`C-66`) | superadmin | `{ nodeId, ok, reason? }`; records one node confirmation and answers the verdict                                     |

The mutating routes are governed by `SuperAdminGate`, never by `authorize`: the listener must be given a
`superAdmin` gate (for example `new SuperAdminGate({ isSuperAdmin: (id) => id === subject })`) and a way to
resolve the caller's principal (`principal: (peer) => peer.subject` over mTLS). Without a gate, without a
principal, or for a principal the gate does not recognize, every one of them refuses with
`403 E_SUPERADMIN_REQUIRED`. State conflicts, in-flight slots and a failed rollout
(`E_LIFECYCLE_ROLLOUT_FAILED`) are `409 E_CONFLICT`; an unknown version, an unknown node or an invalid rollout
target (`E_ROLLOUT_NODE_UNKNOWN` / `E_ROLLOUT_INVALID_TARGET`) and caller-side download refusals are `400
E_PROTOCOL`; a hook failure or a failed download integrity check stays `500 E_HANDLER_FAILED`. Other rollout ledger
refusals — a duplicate or closed ledger, a report after promotion — are `409 E_CONFLICT`. An action on a slot the
manager has never seen is `404`, except `install` and `rolling-update`, which are how a slot comes to exist.

## Downtime and operational requirements

- **No request downtime in-process** when the host routes every call through
  `registry.resolve(slotId)` and releases references to the old module when a request finishes.
  `retire` moves the old version to `revoked` only after the guard sees no live references, and
  then runs the version's release callback (`deactivate` through `loadExtension`, or a disposer
  registered with `registerDisposer`).
- **Resources are released, code is not unloaded.** JavaScript has no module unload: a retired
  module namespace stays in Node's ESM cache for the lifetime of the process. `deactivate` and
  `dispose` close what the activation opened (pools, timers, watchers); they do not remove code.
- **Host process restart is a process-level interruption.** The registry does not survive a
  restart and does not reload modules on its own. Drain the node's faces first
  (`POST /control/faces/{faceId}/drain`, `C-08`) or route traffic to another node before
  restarting the host.
- **One writer per shared key is still the host's job.** Both versions can be live during a
  handover; `MirroredStore` stamps show which version wrote each row.
- **The manifest watcher is per process.** Every process watching the same JSON file applies the
  declared version to its own in-process module; deployment remains responsible for placing the
  entry files and writing the manifest. Each process owns its own drain and restart timing.
- **Rollback swaps leases; it does not unload code.** After `orchestrator.rollback(slotId)`
  the previous version is `active` again and the withdrawn version is `retiring` so its
  in-flight references can finish. Call `orchestrator.retire(slotId)` once they drain.

## Limits

- The registry stores lease state only. It does **not** download packages, verify signatures,
  unload ESM modules, or coordinate a distributed lease; the host calls the upgrade (directly or
  through `ExtensionReleaseWatcher`'s declared manifest) and owns deployment and process restarts.
- `ExtensionReleaseWatcher` polls one local manifest file; it is not a broker. Cross-process
  coordination is the shared declaration in that file, not task distribution: each process
  applies the same declared version independently.
- The default downloader verifies npm `dist.integrity` over the tarball; it does not
  implement a separate signature scheme or a package registry of its own. A deployment
  that signs packages injects an `ExtensionDownloader` that checks its signature before
  returning the directory.
- `ExtensionRolloutCoordinator` is in-process by default: every node that must confirm a
  rollout is called through its own control endpoint or driver, and a deployment that
  wants one shared ledger backs `IExtensionRolloutCoordinator` with its own transport.
  Promotion waits for confirmations; it does not replace drain or traffic shifting.
- The lifecycle manager keeps its slot state in memory and its packages on local disk. It
  does not survive a process restart, and two processes pointed at the same directory must
  be coordinated by the host (the rollout ledger is the per-version confirmation, not a
  file lock).
- `GET /control/extensions` (`C-38`) stays read-only and lists loaded/refused modules;
  `GET /control/extension-slots` (`C-54`) lists lifecycle snapshots.
  Reloading a data face (`C-10`) is unrelated to replacing an extension package; use
  `C-47`/`C-48` for the manifest-driven lease upgrade or `C-56` … `C-66` for the full
  lifecycle.

## Related references

- [`@agentix-e/db-node/extension`](../../packages/node/docs/extension/README.md) — the full
  module reference, context, guard and store.
- [`@agentix-e/db-extension`](../../packages/extension/README.md) — the extension-author side,
  including the lifecycle hooks and resource scope.
- [Operations guide](operations.md) §3.6 and the [control surface reference](../../packages/node/docs/control/README.md)
  for `C-47`–`C-66`, the SuperAdmin gate, the problem codes and the host ports.
