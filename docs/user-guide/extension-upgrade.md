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
| `extensionUpgradesPort`                  | `@agentix-e/db-node/control`   | Adapts the orchestrator to `C-47` / `C-48`                                                                      |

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
- There is no package download, signature check or distribution endpoint. `load` is the
  host's own loader (typically `loadExtension`); the host verifies and places the package.
- `GET /control/extensions` (`C-38`) stays read-only and lists loaded/refused modules.
  Reloading a data face (`C-10`) is unrelated to replacing an extension package; use `C-47`
  and `C-48` for extension leases.

## Related references

- [`@agentix-e/db-node/extension`](../../packages/node/docs/extension/README.md) — the full
  module reference, context, guard and store.
- [`@agentix-e/db-extension`](../../packages/extension/README.md) — the extension-author side.
- [Operations guide](operations.md) §3.6 and the [control surface reference](../../packages/node/docs/control/README.md)
  for `C-47`–`C-53`, the problem codes and the host ports.
